/**
 * Antigravity CLI inbound (ADR-168): deliver a message into a running agy
 * agent the way Codex's turn/start does, with a truthful accept.
 *
 * Primary path: the agy process's own language server. agy serves a Connect
 * HTTP+JSON API on a random loopback port, authorised by a CSRF token we set
 * per spawn with the hidden flag `--csrf_token=<token>`. Its
 * `SendUserCascadeMessage` puts the message into the conversation as a normal
 * user turn: it starts a turn when idle, joins a running turn at its next
 * model call, and does not answer an open approval dialog (all measured on agy
 * 1.5.23). A `200` is the accept. The port is learned from agy's own log line
 * ("Language server listening on random port at N for HTTP"), read from a
 * per-agent `--log-file` we choose; there is no flag to pin it.
 *
 * Every failure (no port yet, conversation not bound yet, 404, 401, a timeout,
 * a refused connection) is "not delivered": the message stays buffered and is
 * retried, exactly like Codex's transport-retry buffer (ADR-064). The sender's
 * promise settles only on a terminal outcome, so the router's bounded wait
 * answers "not yet delivered, don't re-send" while it is still trying.
 *
 * Fallback: if this agy doesn't accept the flag (a self-update removed it) or
 * never reports its port, messages are TYPED into its terminal instead
 * (bracketed paste + Enter), held while agy says an approval dialog is open
 * (its OSC 9, tracked per tool step in agyInbound.ts, or status needs_input),
 * because a typed Enter would answer the dialog.
 * The operator is told loudly when that happens. A paste has no receipt: it
 * counts as accepted once the Enter is written, the same "written to an open
 * channel" meaning ADR-064 gives Claude Code's channel socket.
 *
 * The token rides argv (visible to the same OS user, the trust boundary every
 * agent already shares, ADR-055); it is never logged (`redactArgForLog`).
 */

import { readFileSync } from "node:fs";
import { getAgent } from "../agents/store.js";
import { sanitizeForPaste } from "../pasteSafety.js";
import {
  type AgyDeliveryResult,
  type AgySession,
  agyDialogOpen,
  agySessions as sessions,
} from "../providers/agyInbound.js";
import { withPtyInputSource } from "../ptyInputLog.js";
import { getAgentState, pushSystemNotification } from "../routes/hooks.js";

export type { AgyDeliveryResult };
export const AGY_SEND_PATH =
  "exa.language_server_pb.LanguageServerService/SendUserCascadeMessage";
const PORT_LINE = /random port at (\d+) for HTTP/g;

/** How long agy gets to report its port before we fall back to typing. */
let PORT_WAIT_MS = 60_000;
/** One RPC attempt. Measured accepts take ~2ms; this bounds a hung server. */
let RPC_TIMEOUT_MS = 5_000;
/** Retry pacing: transport failures back off to the cap; a held paste polls. */
let RETRY_MIN_MS = 500;
let RETRY_MAX_MS = 5_000;
let HOLD_POLL_MS = 500;
let ENTER_DELAY_MS = 150;
/** Failing this long without a success tells the operator (once per streak). */
let STUCK_NOTICE_MS = 30_000;

// ── Lifecycle ─────────────────────────────────────────────────────────────

function nameOf(agentId: string): string {
  return getAgent(agentId)?.name ?? agentId.slice(0, 8);
}

/** The runtime hands over the PTY once it exists (paste fallback target). */
export function attachAgyPty(
  agentId: string,
  pty: { write(data: string): void },
): void {
  const s = sessions.get(agentId);
  if (!s) return;
  s.pty = pty;
  kick(agentId, 0);
}

/** A restart is stopping the process: keep the queue, dial nothing. */
export function suspendAgyInbound(agentId: string): void {
  const s = sessions.get(agentId);
  if (!s) return;
  s.suspended = true;
  s.pty = undefined;
  if (s.timer) clearTimeout(s.timer);
  s.timer = undefined;
}

/** The agent is gone for good: settle what's queued as not delivered. */
export function disposeAgyInbound(
  agentId: string,
  reason = "agent stopped",
): void {
  const s = sessions.get(agentId);
  if (!s) return;
  sessions.delete(agentId);
  if (s.timer) clearTimeout(s.timer);
  if (s.queue.length) {
    pushSystemNotification(
      agentId,
      `${s.queue.length} message(s) to ${nameOf(agentId)} were dropped undelivered: ${reason}.`,
    );
  }
  for (const p of s.queue.splice(0))
    p.resolve({ delivered: false, reason: `dropped: ${reason}` });
}

export function isAgyInboundAgent(agentId: string): boolean {
  return sessions.has(agentId);
}

/**
 * Deliver `text`. Settles only on a terminal outcome (accepted, or dropped at
 * teardown); the caller must bound its own wait.
 */
export function deliverToAgy(
  agentId: string,
  text: string,
): Promise<AgyDeliveryResult> {
  const s = sessions.get(agentId);
  if (!s) {
    return Promise.resolve({
      delivered: false,
      reason: "its Antigravity CLI process isn't running",
    });
  }
  return new Promise((resolve) => {
    s.queue.push({ text, resolve });
    kick(agentId, 0);
  });
}

// ── Delivery loop ─────────────────────────────────────────────────────────

function kick(agentId: string, delay: number): void {
  const s = sessions.get(agentId);
  if (!s || s.suspended || s.pumping) return;
  if (s.timer) clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    s.timer = undefined;
    void pump(agentId);
  }, delay);
  s.timer.unref?.();
}

type Attempt = { ok: true } | { ok: false; reason: string; held?: boolean };

async function pump(agentId: string): Promise<void> {
  const s = sessions.get(agentId);
  if (!s || s.suspended || s.pumping) return;
  s.pumping = true;
  let retryIn: number | undefined;
  try {
    while (s.queue.length && sessions.get(agentId) === s && !s.suspended) {
      const head = s.queue[0];
      const r =
        s.mode === "rpc"
          ? await attemptRpc(agentId, s, head.text)
          : attemptPaste(agentId, s, head.text);
      if (sessions.get(agentId) !== s) return; // disposed/re-prepared meanwhile
      if (r.ok) {
        s.queue.shift();
        s.failingSince = undefined;
        s.stuckNoticeSent = false;
        head.resolve({ delivered: true, via: s.mode });
        continue;
      }
      if (r.held) {
        retryIn = r.reason === "enter" ? ENTER_DELAY_MS : HOLD_POLL_MS;
        break;
      }
      s.failingSince ??= Date.now();
      const failingFor = Date.now() - s.failingSince;
      if (failingFor >= STUCK_NOTICE_MS && !s.stuckNoticeSent) {
        s.stuckNoticeSent = true;
        pushSystemNotification(
          agentId,
          `Messages to ${nameOf(agentId)} (Antigravity CLI) aren't landing: ${r.reason}. autonomOS keeps retrying.`,
        );
      }
      console.warn(
        `[agy-inbound] ${agentId.slice(0, 8)} not delivered (${s.queue.length} queued): ${r.reason}`,
      );
      retryIn = Math.min(
        RETRY_MAX_MS,
        RETRY_MIN_MS * 2 ** Math.floor(failingFor / 2_000),
      );
      break;
    }
  } finally {
    s.pumping = false;
  }
  if (retryIn !== undefined) kick(agentId, retryIn);
}

function readPort(logFile: string): number | undefined {
  let text: string;
  try {
    text = readFileSync(logFile, "utf-8");
  } catch {
    return undefined;
  }
  let port: number | undefined;
  for (const m of text.matchAll(PORT_LINE)) port = Number(m[1]);
  return port;
}

async function attemptRpc(
  agentId: string,
  s: AgySession,
  text: string,
): Promise<Attempt> {
  const conversationId = getAgent(agentId)?.providerThreadId;
  if (!conversationId) {
    // agy creates a conversation lazily (on the first prompt) and reports it
    // only through our hooks. An agent spawned without a prompt, or whose
    // hooks never reach us (a foreign/disabled plugin), never links one, so
    // waiting would hold its messages forever. Typing starts the conversation.
    if (Date.now() - s.preparedAt >= PORT_WAIT_MS) {
      switchToPaste(
        agentId,
        s,
        "agy hasn't reported which conversation is this agent's (no hook events yet)",
      );
      return attemptPaste(agentId, s, text);
    }
    return { ok: false, reason: "its conversation hasn't started yet" };
  }
  s.port ??= readPort(s.logFile);
  if (s.port === undefined) {
    if (Date.now() - s.preparedAt >= PORT_WAIT_MS) {
      switchToPaste(agentId, s, "agy never reported its local API port");
      return attemptPaste(agentId, s, text);
    }
    return { ok: false, reason: "agy hasn't reported its local API port yet" };
  }
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${s.port}/${AGY_SEND_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": s.token ?? "",
      },
      body: JSON.stringify({ cascadeId: conversationId, items: [{ text }] }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    await res.text().catch(() => "");
  } catch (err) {
    // A refused connection may mean a new process: read the port again.
    s.port = undefined;
    return {
      ok: false,
      reason: `agy's local API didn't answer (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  if (res.status === 200) return { ok: true };
  return {
    ok: false,
    reason: `${rpcRefusal(res.status, conversationId)} (HTTP ${res.status})`,
  };
}

function rpcRefusal(status: number, conversationId: string): string {
  switch (status) {
    case 404:
      return `agy doesn't know conversation ${conversationId}`;
    case 401:
      return "agy refused autonomOS's token";
    default:
      return `agy's local API answered ${status}`;
  }
}

function switchToPaste(agentId: string, s: AgySession, why: string): void {
  s.mode = "paste";
  console.warn(`[agy-inbound] ${agentId.slice(0, 8)}: paste fallback (${why})`);
  pushSystemNotification(
    agentId,
    `${nameOf(agentId)}: ${why}, so messages to it will be typed into its terminal instead, held while an approval dialog is open. Anything you type in that terminal at the same moment can mix with them.`,
  );
}

/** Hold the paste if EITHER signal says a dialog is open: agy's own (OSC 9,
 *  tracked per step) or the derived status. */
function needsInput(agentId: string): boolean {
  return (
    agyDialogOpen(agentId) || getAgentState(agentId).status === "needs_input"
  );
}

function attemptPaste(agentId: string, s: AgySession, text: string): Attempt {
  if (!s.pty) return { ok: false, reason: "its terminal isn't attached yet" };
  // An open approval dialog would take our Enter as its answer.
  if (needsInput(agentId))
    return { ok: false, held: true, reason: "an approval dialog is open" };
  try {
    if (!s.enterPending) {
      withPtyInputSource("agy-inbound", () =>
        s.pty?.write(`\x1b[200~${sanitizeForPaste(text)}\x1b[201~`),
      );
      s.enterPending = true;
      // The TUI finishes the bracketed block first; the Enter follows, and is
      // held again if a dialog opened in between.
      return { ok: false, held: true, reason: "enter" };
    }
    withPtyInputSource("agy-inbound", () => s.pty?.write("\r"));
    s.enterPending = false;
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: `writing to its terminal failed (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────

export function _setAgyTimingsForTesting(t: {
  portWaitMs?: number;
  rpcTimeoutMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
  holdPollMs?: number;
  enterDelayMs?: number;
  stuckNoticeMs?: number;
}): void {
  PORT_WAIT_MS = t.portWaitMs ?? PORT_WAIT_MS;
  RPC_TIMEOUT_MS = t.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  RETRY_MIN_MS = t.retryMinMs ?? RETRY_MIN_MS;
  RETRY_MAX_MS = t.retryMaxMs ?? RETRY_MAX_MS;
  HOLD_POLL_MS = t.holdPollMs ?? HOLD_POLL_MS;
  ENTER_DELAY_MS = t.enterDelayMs ?? ENTER_DELAY_MS;
  STUCK_NOTICE_MS = t.stuckNoticeMs ?? STUCK_NOTICE_MS;
}
