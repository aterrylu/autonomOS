/**
 * Antigravity CLI inbound, the spawn side (ADR-168): per-agent state, the
 * per-spawn CSRF token and log file, and the check that this agy still
 * accepts the hidden `--csrf_token` flag. Delivery lives in
 * gateway/agyControl.ts; this module imports nothing from the gateway or the
 * hook route, so the provider can use it without an import cycle.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigDir } from "../configDir.js";
import {
  AGY_CSRF_CHECK_ARGS,
  AGY_CSRF_FLAG,
  agyCheckEnv,
  csrfFlagVerdict,
} from "./agyFlags.js";

export type AgyDeliveryResult =
  | { readonly delivered: true; readonly via: "rpc" | "paste" }
  | { readonly delivered: false; readonly reason: string };

const flagCache = new Map<string, boolean>();

/** One agy binary version: path + mtime (an upgrade replaces the file). */
function flagCacheKey(binary: string): string {
  try {
    return `${binary}:${statSync(binary).mtimeMs}`;
  } catch {
    // unstat-able (a bare name on PATH): key on the name
    return binary;
  }
}

/**
 * Does this agy binary accept `--csrf_token`? Checked once per binary version,
 * synchronously, because passing an unknown flag makes agy refuse to start at
 * all. "Can't tell" isn't cached.
 */
export function agyAcceptsCsrfFlag(binary: string): boolean | null {
  const key = flagCacheKey(binary);
  const hit = flagCache.get(key);
  if (hit !== undefined) return hit;
  const home = mkdtempSync(join(tmpdir(), "aos-agy-flag-"));
  let verdict: boolean | null;
  try {
    execFileSync(binary, AGY_CSRF_CHECK_ARGS, {
      env: agyCheckEnv(home),
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    verdict = true;
  } catch (err) {
    const e = err as { status?: unknown; stdout?: unknown; stderr?: unknown };
    verdict = csrfFlagVerdict(
      typeof e.status === "number" ? e.status : -1,
      `${e.stdout ?? ""}${e.stderr ?? ""}`,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  if (verdict !== null) flagCache.set(key, verdict);
  return verdict;
}

// ── Per-agent state ───────────────────────────────────────────────────────

export interface AgyPending {
  text: string;
  resolve: (r: AgyDeliveryResult) => void;
}

export interface AgySession {
  mode: "rpc" | "paste";
  token?: string;
  logFile: string;
  port?: number;
  preparedAt: number;
  pty?: { write(data: string): void };
  queue: AgyPending[];
  timer?: ReturnType<typeof setTimeout>;
  pumping: boolean;
  suspended: boolean;
  /** A pasted message whose Enter is still held (a dialog opened). */
  enterPending: boolean;
  failingSince?: number;
  stuckNoticeSent: boolean;
  /** agy's approval dialog, tracked from agy's own signals rather than the
   *  derived status (a late hook could overwrite that while it's open). */
  dialog: {
    open: boolean;
    /** The tool step it asks about (`stepIdx`), when known. */
    step?: number;
    /** The last PreToolUse step seen: the one a dialog opening is for. */
    lastPreStep?: number;
  };
}

export const agySessions = new Map<string, AgySession>();

export function agyLogFile(agentId: string): string {
  return join(getConfigDir(), "agy", `${agentId}.log`);
}

/**
 * Called for each spawn (the provider's prepareIntegration, before buildArgs
 * reads `agyInboundFlags`): mint this process's token, start a fresh log file,
 * and return the operator notices for this spawn (none when the flag is
 * accepted). A queue held across a restart is kept and drained into the new
 * process.
 */
export function prepareAgyInbound(agentId: string, binary: string): string[] {
  const logFile = agyLogFile(agentId);
  mkdirSync(join(getConfigDir(), "agy"), { recursive: true, mode: 0o700 });
  try {
    // A previous process's port line must never be read as this one's.
    unlinkSync(logFile);
  } catch {
    // absent: fine
  }
  const accepts = agyAcceptsCsrfFlag(binary);
  const prior = agySessions.get(agentId);
  if (prior?.timer) clearTimeout(prior.timer);
  const s: AgySession = {
    mode: accepts === true ? "rpc" : "paste",
    token: accepts === true ? randomBytes(24).toString("hex") : undefined,
    logFile,
    preparedAt: Date.now(),
    queue: prior?.queue ?? [],
    pumping: false,
    suspended: false,
    enterPending: false,
    dialog: { open: false },
    stuckNoticeSent: false,
  };
  agySessions.set(agentId, s);
  if (accepts === true) return [];
  console.warn(
    `[agy-inbound] ${agentId.slice(0, 8)}: ${AGY_CSRF_FLAG} ${accepts === false ? "refused" : "unchecked"} by ${binary}; paste fallback`,
  );
  return [
    accepts === false
      ? `This Antigravity CLI (${binary}) no longer accepts ${AGY_CSRF_FLAG}, so autonomOS can't deliver messages through its local API. Messages to this agent will be typed into its terminal instead, held while an approval dialog is open; anything you type there at the same moment can mix with them.`
      : `autonomOS couldn't check whether this Antigravity CLI (${binary}) accepts ${AGY_CSRF_FLAG}, so messages to this agent will be typed into its terminal instead of going through agy's local API. It checks again on the next spawn.`,
  ];
}

/** The flags this agent's next process must get (none if never prepared). */
export function agyInboundFlags(agentId: string): string[] {
  const s = agySessions.get(agentId);
  if (!s) return [];
  return [
    ...(s.token ? [`${AGY_CSRF_FLAG}=${s.token}`] : []),
    "--log-file",
    s.logFile,
  ];
}

export function _primeAgyFlagForTesting(binary: string, ok: boolean): void {
  flagCache.set(flagCacheKey(binary), ok);
}

// ── agy's approval dialog ─────────────────────────────────────────────────

/** agy 1.5.23's OSC 9 texts (raw PTY, `notifications: true`). */
export const AGY_OSC9_DIALOG = "Antigravity CLI needs tool confirmation";
export const AGY_OSC9_READY = "Antigravity CLI is ready for input";

/** An OSC 9 from this agent's agy (the runtime's PTY tap). */
export function noteAgyOsc9(agentId: string, text: string): void {
  const s = agySessions.get(agentId);
  if (!s) return;
  if (text === AGY_OSC9_DIALOG) {
    s.dialog.open = true;
    s.dialog.step = s.dialog.lastPreStep;
  } else if (text === AGY_OSC9_READY) {
    s.dialog.open = false;
  }
}

/**
 * A hook event of this agent (already in Claude Code's vocabulary). The
 * dialog closes only on proof it's gone: the PostToolUse (or failure) of the
 * step it asked about, the turn ending, or a new prompt. A late PostToolUse
 * of an EARLIER step (the relay's curl gives up after 2s, so the server can
 * see it after the next dialog opened) leaves it open.
 */
export function noteAgyHookEvent(
  agentId: string,
  event: { hook_event_name?: string; stepIdx?: unknown },
): void {
  const s = agySessions.get(agentId);
  if (!s) return;
  const step = typeof event.stepIdx === "number" ? event.stepIdx : undefined;
  switch (event.hook_event_name) {
    case "PreToolUse":
      if (step !== undefined) s.dialog.lastPreStep = step;
      return;
    case "PostToolUse":
    case "PostToolUseFailure":
      if (
        s.dialog.step === undefined ||
        step === undefined ||
        step >= s.dialog.step
      )
        s.dialog.open = false;
      return;
    case "Stop":
    case "UserPromptSubmit":
    case "SessionStart":
    case "SessionEnd":
      s.dialog.open = false;
      return;
  }
}

export function agyDialogOpen(agentId: string): boolean {
  return agySessions.get(agentId)?.dialog.open === true;
}
