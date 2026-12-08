/**
 * Agents runtime — PTY lifecycle for autonomOS agents.
 *
 * Replaces the old packages/server/src/sessions.ts. Owns spawning, killing,
 * resuming, and shutting down PTY processes. The durable Agent record lives
 * in agents/store.ts; this module owns the in-memory PTY map keyed by agent.id.
 *
 * Every state-changing operation emits the appropriate AgentDelta so the
 * WebSocket broadcaster can fan it out to connected dashboards.
 */

import { statSync } from "node:fs";
import { basename } from "node:path";
import {
  type Agent,
  type AgentProvider,
  defaultRuntimePermission,
  describePermissionSource,
  type ExitReason,
  formatPermission,
  legacyModeWasClamped,
  type PermissionMode,
  type PermissionSource,
  type Provider,
  parseRuntimePermission,
  permissionFromLegacyMode,
  type ResolvedSpawnOptions,
  type RuntimePermission,
  resolvePermission,
  type SidecarSpec,
  type SpawnOptions,
  samePermission,
  type UUID,
} from "@autonomos/core";
import type { IPty } from "node-pty";
import { spawn } from "node-pty";
import { writeAgentTokenFile } from "../agentCredentials.js";
import { runAsServer } from "../callerContext.js";
import { applyPresetToEnv } from "../envPresets.js";
import { emitAgentDelta } from "../events/agents.js";
import {
  attachAgyPty,
  disposeAgyInbound,
  suspendAgyInbound,
} from "../gateway/agyControl.js";
import {
  disposeCodexControl,
  startCodexStatusWatch,
  suspendCodexControl,
} from "../gateway/codexControl.js";
import { noteAgyOsc9 } from "../providers/agyInbound.js";
import { getProvider } from "../providers/index.js";
import { instrumentPtyInput, withPtyInputSource } from "../ptyInputLog.js";
import {
  clearAgentState,
  clearNotifications,
  type HookEvent,
  ingestHookEvent,
  pushServerNotification,
  pushSystemNotification,
  retractSystemNotification,
} from "../routes/hooks.js";
import { noteRuntimeDefaults } from "../runtimeDefaultsWatch.js";
import { CHANNEL_SERVER_SCRIPT } from "../scriptPaths.js";
import {
  assertControlPlaneReady,
  getInternalSocketPath,
  getServerPort,
} from "../serverState.js";
import { getSettings, operatorDefaultPermission } from "../settings.js";
import { getTemplate } from "../templates.js";
import { batchGetTitles } from "../titleCache.js";
import {
  detectSupervisor,
  expectedServiceNames,
  type Supervisor,
} from "../upgradeJob.js";
import { observeExitCode, observeStart } from "./analytics.js";
import {
  cancelAllChannelServerChecks,
  cancelChannelServerCheck,
  trackChannelServerRegistration,
} from "./channelServerCheck.js";
import {
  chooseCodexEndpoint,
  codexReadyProbe,
  refusedSpawnNotice,
  tcpAfterFailedUnixStart,
  tcpFallbackNotice,
  UnsafeCodexSocketError,
} from "./codexSocket.js";
import { enrichAgent } from "./enrich.js";
import { noteFreshStart } from "./freshStarts.js";
import { notePtyPid, ptyPidOf } from "./hookAncestry.js";
import { type OomGuard, type OomVerdict, oomGuard } from "./oomGuard.js";
import { createOsc9Scanner } from "./oscNotifications.js";
import { refuseIfAboveCeiling } from "./permissionCeiling.js";
import {
  cancelAllPromptTracking,
  cancelPromptTracking,
  noteStartupNotice,
  noteStartupSettled,
  supportsPromptDeliveryReceipt,
  trackPromptDelivery,
} from "./promptDelivery.js";
import { awaitPtyExits, terminatePty } from "./ptyTerminate.js";
import {
  awaitSidecarExits,
  pickFreePort,
  runningSidecarPids,
  type Sidecar,
  startSidecarDaemon,
} from "./sidecar.js";
import {
  forgetSidecar,
  readSidecarRecord,
  reapOrphanSidecar,
  recordSidecar,
} from "./sidecarRecords.js";
import {
  createStartupNoticeScanner,
  STARTUP_NOTICE_WINDOW_MS,
} from "./startupNotices.js";
import {
  buildAgent,
  deleteAgentRaw,
  getAgent,
  getAgentByProviderSessionId,
  insertAgent,
  listAgents,
  markExited,
  markRunning,
  resolveAgent as resolveAgentFromStore,
} from "./store.js";
import { DecModeTracker } from "./terminalModes.js";

const OUTPUT_BUFFER_LIMIT = 1024 * 1024; // 1MB scrollback per attachment

/**
 * Drop an agent's inbound controllers (Codex daemon client, Antigravity CLI
 * local-API / paste queue): what they still hold is dropped. No-op for agents
 * that have neither.
 */
function disposeInboundControl(agentId: string): void {
  disposeCodexControl(agentId);
  disposeAgyInbound(agentId);
}

/**
 * Redact secrets before spawn args reach the server log.
 *
 * Two shapes carry credentials into argv: Claude's `{"mcpServers":...}` /
 * `{"hooks":...}` JSON blobs (whole-arg redaction), and Codex's per-`-c` flags
 * `mcp_servers.autonomos.env.AUTONOMOS_[AGENT_]TOKEN="<hex>"` (the token is a
 * substring of the arg). The latter is why a blanket startsWith() check leaked:
 * the global token has ridden Codex argv all along, and PR B's per-agent token
 * joins it. On Linux `/proc/<pid>/cmdline` is world-readable, so this only
 * scrubs the LOG — argv exposure itself is documented in ADR-055's honest scope.
 */
export function redactArgForLog(a: string): string {
  if (a.startsWith('{"hooks"')) return '{"hooks":...}';
  // Antigravity CLI's per-spawn inbound token (ADR-170).
  if (a.startsWith("--csrf_token=")) return "--csrf_token=…";
  if (a.startsWith('{"mcpServers"')) return '{"mcpServers":...}';
  return a.replace(/(AUTONOMOS_(?:AGENT_)?TOKEN=)("?)[^"\s]+("?)/g, "$1$2…$3");
}

/**
 * Append a PTY chunk to an attachment's scrollback buffer, evicting the oldest
 * chunks (FIFO) once total size exceeds OUTPUT_BUFFER_LIMIT. Always retains at
 * least the most recent chunk. Shared by `spawnAgent` and the test-only
 * `_registerSyntheticAttachment` so both exercise identical replay behavior.
 */
function appendToOutputBuffer(
  managed: Pick<
    ManagedAttachment,
    "outputBuffer" | "outputSize" | "lastOutputAt" | "modes"
  >,
  data: string,
): void {
  managed.lastOutputAt = Date.now();
  managed.modes ??= {
    head: new DecModeTracker(),
    live: new DecModeTracker(),
    trimmed: false,
  };
  managed.modes.live.feed(data);
  managed.outputBuffer.push(data);
  managed.outputSize += data.length;
  if (managed.outputSize <= OUTPUT_BUFFER_LIMIT) return;
  let drop = 0;
  let freed = 0;
  while (
    drop < managed.outputBuffer.length - 1 &&
    managed.outputSize - freed > OUTPUT_BUFFER_LIMIT
  ) {
    freed += managed.outputBuffer[drop].length;
    drop++;
  }
  if (drop > 0) {
    for (let k = 0; k < drop; k++) {
      managed.modes.head.feed(managed.outputBuffer[k]);
    }
    managed.modes.trimmed = true;
    managed.outputBuffer.splice(0, drop);
    managed.outputSize -= freed;
  }
}

/**
 * Probe (wired to the gateway's session-client registry at startup): has THIS
 * agent's channel-server MCP subprocess connected + registered? Lets the runtime
 * detect a Codex agent whose daemon-launched channel server never came up.
 * Injected (not imported) because router.ts already imports this module — a
 * direct import would close a cycle. Null until initGateway() wires it.
 */
let channelServerProbe: ((agentId: string) => boolean) | null = null;
export function setChannelServerProbe(fn: (agentId: string) => boolean): void {
  channelServerProbe = fn;
}

/** Arm the channel-server registration check for a spawn. Logic lives in the
 *  channelServerCheck leaf module (escalating probes, warn on final miss only,
 *  retract on late registration — see its header for the why); this wires in
 *  the runtime-owned pieces: the gateway probe, the live-attachment guard, and
 *  the notification store. */
function scheduleChannelServerCheck(
  agentId: UUID,
  name: string,
  pty: IPty,
): void {
  trackChannelServerRegistration(agentId, name, {
    // Gated on the `pty` still being the live attachment so a kill/respawn
    // within the grace window doesn't warn on a corpse (mirrors the
    // prompt-delivery write guard).
    isLive: () => live.get(agentId)?.pty === pty,
    probe: () => channelServerProbe?.(agentId),
    notify: (message) => pushSystemNotification(agentId, message),
    retract: (notificationId) =>
      retractSystemNotification(agentId, notificationId),
  });
}

/** Resolve claude binary — delegates to the claude-code provider. */
export function resolveClaudePath(): string {
  return getProvider("claude-code").resolveBinary();
}

export interface ManagedAttachment {
  agentId: UUID;
  pty: IPty;
  outputBuffer: string[];
  outputSize: number;
  /** Epoch ms of the PTY's last output chunk / the last terminal-socket
   *  keystroke written to it. Read by `GET /api/agents/:id/io`, which the
   *  dashboard's per-pane input watchdog uses to tell "my socket is dead"
   *  (the server never saw my keys, or produced output I never got) from
   *  "the agent is silent" (it got my keys and printed nothing). */
  lastOutputAt?: number;
  lastInputAt?: number;
  /** Sticky terminal modes (terminalModes.ts): `live` follows every chunk;
   *  `head` is the state at the start of the retained buffer (fed each chunk
   *  the 1MB trim drops). A reconnect replays `head.preamble()` before the
   *  buffer, so a trim can't lose modes a TUI set once at startup. `trimmed`
   *  records that the buffer has lost its start. Created on first output. */
  modes?: { head: DecModeTracker; live: DecModeTracker; trimmed: boolean };
  /**
   * Provider sidecar daemon (Codex's `app-server`), if any. Lifecycle is bound
   * 1:1 to this PTY — disposed wherever the PTY is killed/exits. `endpoint` is
   * the ws:// the gateway uses to inject inbound turns + read status.
   *
   * Narrowed to the two members anything here actually uses. `Sidecar.proc` is
   * never read through the interface ANYWHERE — `sidecar.ts` closes over its
   * own local `proc` — so widening this to the full `Sidecar` would buy nothing
   * and would force test-only synthetic attachments through a double cast that
   * silently disables checking in both directions: if `Sidecar` later grew a
   * member the runtime DOES read, the cast would keep compiling while the fake
   * lacked it. Stating the real coupling lets the compiler enforce it instead.
   */
  sidecar?: Pick<Sidecar, "endpoint" | "dispose"> & {
    /** The daemon's pid — it, not the TUI, runs Codex's commands. Read only by
     *  the update pre-flight's background-process check. */
    pid?: number;
  };
}

/** The processes an agent's work runs under: its CLI (the PTY child) and,
 *  for Codex, the app-server daemon. Empty when the agent isn't live. */
export function getAgentProcessRoots(agentId: UUID): number[] {
  const m = live.get(agentId);
  if (!m) return [];
  return [m.pty.pid, m.sidecar?.pid].filter(
    (p): p is number => typeof p === "number" && p > 0,
  );
}

/** ws:// endpoint of an agent's provider daemon (Codex), or undefined. */
export function getAgentSidecarEndpoint(agentId: UUID): string | undefined {
  return live.get(agentId)?.sidecar?.endpoint;
}

const live = new Map<UUID, ManagedAttachment>();
let shuttingDown = false;
/** Set once the SERVER begins shutting down, and never cleared. While it's
 *  set nothing may start an agent: the shutdown waits (bounded) for sidecar
 *  daemons to exit, and a spawn racing that window would start a daemon the
 *  process then exits under — the orphan the wait exists to prevent. */
let serverStopping = false;
/** Did this agent ever do genuine work? `lastActivityAt` is set only by real
 *  activity (a prompt, a tool call, a turn end; for Codex, the daemon's
 *  "working"), never by lifecycle events, and a turn end flushes it to disk. So
 *  absent means the agent never had a conversation that a resume could lose.
 *  (A first turn killed before the debounced write can leave it unset, but that turn's transcript exists — CC/Codex write it on the first turn — so the resume succeeds and this branch is never reached.)
 *  Also the post-update check's rule (agents/freshStarts.ts, ADR-105). */
export function hadActivity(agent: { lastActivityAt?: number }): boolean {
  return agent.lastActivityAt !== undefined;
}

/** Terminate an agent's PTY process group (see ptyTerminate), labelled for the log. */
function stopAgentPty(agentId: UUID, pty: IPty): Promise<void> {
  const agent = getAgent(agentId);
  return terminatePty(pty, {
    label: `${agent?.name ?? "agent"} [${agent?.provider ?? "?"}] (${agentId.slice(0, 8)})`,
  });
}

/** A restart-all is between its kill pass and its last respawn. */
let restartInFlight = false;
/** When the in-flight restart-all began — named in its 409. */
let restartStartedAt: number | undefined;

function serverStoppingError(): SpawnError {
  return new SpawnError(
    "SERVER_STOPPING",
    503,
    "The server is shutting down — try again once it is back.",
  );
}

/** PERF/TEST ONLY — append to an attachment's REPLAY buffer as if its PTY had
 *  produced `data`, without sending anything to live viewers. Goes through the
 *  real buffer path (1MB trim + sticky-mode tracking), so a rig can put a REAL
 *  agent in the long-session state (its own startup bytes trimmed away) in
 *  seconds instead of an hour. Only the perf router calls it. */
export function _appendToReplayBufferForTesting(
  managed: ManagedAttachment,
  data: string,
): void {
  appendToOutputBuffer(managed, data);
}

export function getAttachment(agentId: UUID): ManagedAttachment | undefined {
  return live.get(agentId);
}

export function getLiveAgentIds(): UUID[] {
  return Array.from(live.keys());
}

/** True iff `agentId` has a live PTY attachment right now. The read-only form
 *  of `spawnAgent`'s namesake `live.has(a.id)` guard, exported so other guards
 *  (the rename route) can mirror it exactly instead of trusting a persisted
 *  `status === "running"` that a crash-recovered/died-without-markExited record
 *  can carry with no live PTY behind it. */
export function isAgentLive(agentId: UUID): boolean {
  return live.has(agentId);
}

/**
 * Mark an agent crashed after a failed RESPAWN — unless it is live.
 *
 * The respawn paths (boot resume sweep, the crash-net fresh respawn,
 * restart-all) all catch a spawn failure and mark the record crashed so it
 * doesn't zombie as `status: "running"` with no PTY. But one of their failure
 * modes is `spawnAgent` refusing because the agent is ALREADY live (the
 * "already attached" / live-namesake guards) — something else attached it in
 * the meantime. Marking THAT crashed is not a cleanup, it's a kill without the
 * kill: `markExited` revokes the per-agent token (ADR-055), so the still-running
 * process has every hook rejected and its status freezes, while the dashboard
 * reports it crashed. That was the agent-spawn-prompt CI flake (a spawn landing
 * inside the boot window before the resume sweep). The rule: a catch never
 * exits a live agent. Returns the updated record, or undefined when skipped
 * (or when the record is gone).
 */
export function markCrashedUnlessLive(
  agentId: UUID,
  context: string,
): Agent | undefined {
  if (live.has(agentId)) {
    console.warn(
      `[runtime] ${context}: ${agentId.slice(0, 8)} is live (attached elsewhere) — leaving it running, not marking it crashed`,
    );
    return undefined;
  }
  return markExited(agentId, "crashed");
}

/**
 * The agents the boot sweep should resume: every record persisted as running.
 * Boot MUST take this snapshot synchronously right after the control socket
 * binds (see run.ts armRuntimeInits) — from the bind on, POST /api/agents can
 * create fresh live agents, and a sweep that lists the store later would pick
 * those up as "records from before the restart".
 */
export function snapshotResumableAgents(): Agent[] {
  return listAgents().filter((a) => a.status === "running");
}

/**
 * PERF/TEST ONLY — register a synthetic attachment backed by a caller-supplied
 * PTY (typically a FakePty from `perf/fake-pty.ts`) so the real terminal WS
 * transport can be benchmarked without spawning `claude`. Mirrors the
 * output-buffer wiring that `spawnAgent` installs, so reconnect-replay
 * scenarios are exercised faithfully too. Not reachable from any product code
 * path (no caller in `src/` outside tests/perf).
 *
 * `sidecarEndpoint` makes the agent look, to `getAgentSidecarEndpoint`, like a
 * Codex agent whose app-server daemon is up. `live` is module-private and only
 * `spawnAgent` writes it, so without this the entire inbound delivery path
 * (router → endpoint lookup → codexControl → socket) was reachable only by
 * spawning a real `codex` binary — which is why that composition went untested
 * while each of its parts was covered. The lookup itself stays real.
 */
export function _registerSyntheticAttachment(
  agentId: UUID,
  pty: IPty,
  opts?: { sidecarEndpoint?: string },
): ManagedAttachment {
  const managed: ManagedAttachment = {
    agentId,
    pty,
    outputBuffer: [],
    outputSize: 0,
    ...(opts?.sidecarEndpoint
      ? {
          sidecar: {
            endpoint: opts.sidecarEndpoint,
            dispose: () => Promise.resolve(),
          },
        }
      : {}),
  };
  // Mirror spawnAgent's output-buffer onData so replay works.
  pty.onData((data: string) => appendToOutputBuffer(managed, data));
  live.set(agentId, managed);
  return managed;
}

/** PERF/TEST ONLY — drop a synthetic attachment, so a suite that registers
 *  several does not leak them into each other through the module-private map.
 *  Deliberately does NOT touch the PTY or sidecar: neither is real here. */
export function _unregisterSyntheticAttachment(agentId: UUID): void {
  live.delete(agentId);
}

export function expandPath(path: string): string {
  if (path.startsWith("~") && !process.env.HOME) {
    throw new Error("HOME environment variable is not set");
  }
  return path.replace(/^~/, process.env.HOME || "");
}

/**
 * Whether a spawn attempted a resume that should ARM the onExit DESTRUCTIVE
 * safety net (reset providerSessionId + clear providerThreadId, respawn fresh on
 * an immediate crash). The invariant (ADR-100, extending ADR-049): the net arms
 * ONLY behind a pre-flight that PROVES the resume target is the culprit —
 * `resumeSessionId && hasResumeHook`.
 *
 *  - Claude Code resumes via `resumeSessionId`, gated by the
 *    `hasResumableSession` pre-flight (`hasResumeHook`), which CLEARS
 *    `resumeSessionId` before spawn when nothing is resumable on disk. So by the
 *    time CC can arm, a session provably existed but resume still crashed →
 *    force-fresh loses little (the never-conversed/corrupt case) AND the cleared
 *    field breaks the respawn loop.
 *  - Codex resumes via `providerThreadId` but declares NO pre-flight hook — it
 *    cannot prove on disk whether a thread is bad. A bare `providerThreadId`
 *    therefore does NOT arm the net: a codex process exits 1 for many reasons
 *    unrelated to the thread, and force-freshing would clear a perfectly
 *    resumable providerThreadId, severing the only link to the (still-on-disk)
 *    rollout — losing the conversation (the release-gating bug this fixes). A
 *    Codex resume-crash instead falls through to markExited("crashed") with the
 *    thread INTACT = retained crash-but-resumable. No loop: retain is terminal,
 *    no respawn. (Auto-recovery of a provably-bad Codex thread is possible future
 *    work — a rollout-read pre-flight analog to hasResumableSession; see ADR-100.)
 *
 * The hook guard is load-bearing: `resumeSessionId` is set on EVERY respawn
 * (provider-agnostic) and only ever cleared by the pre-flight. A provider with
 * a bare `resumeSessionId` and no pre-flight (e.g. a future provider) must NOT
 * arm the net, or a persistent non-resume crash would re-fire it forever
 * (regenerating the id each time, never reaching a terminal `crashed` state).
 *
 * `isAdopt` is an absolute veto and lives INSIDE this function rather than at
 * the callsite so it is covered by the same tests as the rest of the arming
 * logic. The net's remedy — reset providerSessionId to a fresh UUID and respawn
 * — is right for a managed record (a working agent beats one that vanishes from
 * the dashboard) but wrong for an adopted external session: that record exists
 * SOLELY to carry the user's prior conversation, and the reset overwrites
 * `providerSessionId`, the field `--resume` is actually issued against. The
 * record's `id` still holds the external CC session id (adopt sets both), so a
 * later resume does reattach THIS record rather than adopting a duplicate — but
 * it now resumes the fresh random id, finds no transcript for it, and quietly
 * starts empty. The user is left with a healthy, named, EMPTY agent after the
 * API already returned 201.
 *
 * Callers must pass `isAdopt` for any spawn of a record with
 * `adoptedExternal: true`, NOT merely the spawn that adopted it. The flag is
 * persisted precisely because a later resume takes the reattach path, where a
 * spawn-local `resolution` would read "reattach" and re-arm the net.
 */
export function resumeSafetyNetArmed(opts: {
  resumeSessionId?: string;
  providerThreadId?: string;
  hasResumeHook: boolean;
  isAdopt?: boolean;
}): boolean {
  if (opts.isAdopt) return false;
  // Arm ONLY behind a pre-flight-gated resume (ADR-100); a bare `providerThreadId`
  // does NOT arm the destructive net. Full rationale in the doc comment above.
  return !!opts.resumeSessionId && opts.hasResumeHook;
}

/**
 * The ACTIVE notification for a crashed agent whose conversation is RETAINED and
 * resumable (ADR-100). The Codex crash-net now retains the thread instead of
 * force-freshing it (see resumeSafetyNetArmed), but the normal exit path emits
 * only a passive `agent.exited` status delta — so a corrupt-thread re-crash
 * reached the notification feed with NO actionable signal. This restores parity
 * with the sibling exit paths (the adopt-failure notice + the old force-fresh
 * notice). Returns null when no notice applies: a self-exit (`reason` not
 * "crashed"), or an agent with no retained provider thread (e.g. Claude Code,
 * whose crash behavior is unchanged). Pure + exported so the decision is
 * unit-tested without driving a real PTY onExit.
 */
// ── OOM kills (oomGuard.ts, ADR-156) ────────────────────────────────────

/** At most one automatic resume per agent in this window: a box that keeps
 *  running out of memory must not loop an agent through kill → resume. */
export const OOM_RESUME_WINDOW_MS = 10 * 60_000;
let oomResumeDelayMs = 5_000;
const lastOomResume = new Map<string, number>();
const oomResumeTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** @internal tests: shorten the wait before the automatic resume. */
export function _setOomResumeDelayForTesting(ms: number): void {
  oomResumeDelayMs = ms;
}

export function oomAutoResumeAllowed(
  agentId: string,
  now: number = Date.now(),
): boolean {
  const last = lastOomResume.get(agentId);
  return last === undefined || now - last >= OOM_RESUME_WINDOW_MS;
}

/** The bell text for our service unit when it predates OOM isolation. The
 *  remedy is a drop-in, not a re-render: `install-service --force` rewrites
 *  the unit from the caller's shell and drops what it can't see (a hand-set
 *  AUTONOMOS_HOST widens the bind, a custom config dir loses the token and
 *  agents), while a drop-in adds three lines and leaves the unit as it is. */
export function unitPredatesIsolationNotice(unit: string): string {
  const risk =
    "An agent that runs out of memory can stop this server and every agent: this install's service unit predates per-agent memory isolation (an update from v0.7.0 keeps the old unit).";
  if (!/^[A-Za-z0-9@._:-]+$/.test(unit)) {
    return `${risk} Add OOMPolicy=continue, Delegate=yes and Environment=AUTONOMOS_CGROUP_DELEGATED=1 to its [Service] section in a drop-in, then restart it.`;
  }
  const dir = `~/.config/systemd/user/${unit}.d`;
  return `${risk} To turn it on without changing anything else in the unit, run this while the agents are idle (it restarts autonomOS; the agents resume): mkdir -p ${dir} && printf '[Service]\\nOOMPolicy=continue\\nDelegate=yes\\nEnvironment=AUTONOMOS_CGROUP_DELEGATED=1\\n' > ${dir}/oom-isolation.conf && systemctl --user daemon-reload && systemctl --user restart ${unit}`;
}

/** What to tell the operator at boot about OOM isolation being off: our unit
 *  predates it, or it asked for it and setup failed. "Our unit" is the
 *  upgrader's own test (INVOCATION_ID + the exact unit name, label-aware),
 *  and never a server an agent started: under an old undelegated unit every
 *  agent process sits in the unit's cgroup too. */
export function oomBootNotices(
  guard: Pick<
    OomGuard,
    | "unitPredatesIsolation"
    | "delegationRequested"
    | "isolated"
    | "degradedReason"
  >,
  env: NodeJS.ProcessEnv = process.env,
  supervisor: () => Supervisor = () => detectSupervisor(env),
): string[] {
  const notices: string[] = [];
  if (
    guard.unitPredatesIsolation &&
    !env.AUTONOMOS_SESSION_ID &&
    supervisor().kind === "systemd"
  ) {
    notices.push(
      unitPredatesIsolationNotice(expectedServiceNames(env).systemdUnit),
    );
  }
  if (guard.delegationRequested && !guard.isolated) {
    notices.push(
      `Per-agent memory isolation is off (${guard.degradedReason ?? "not available"}). An agent that runs out of memory still can't stop the server, but systemd-oomd may take all agents together, and kills can't be attributed to an agent.`,
    );
  }
  return notices;
}

/** The bell text for an agent memory (or an outside SIGKILL) took down. */
export function oomExitNotice(
  name: string,
  verdict: OomVerdict,
  willResume: boolean,
  platform: NodeJS.Platform = process.platform,
): string {
  if (verdict === "oom-then-exited") {
    return `A process ${name} started was killed: out of memory, and ${name} then exited. Other agents and the server weren't affected.`;
  }
  const what =
    verdict === "oom"
      ? `${name} was killed: out of memory (the kernel's OOM killer stopped one of its processes). Other agents and the server weren't affected.`
      : verdict === "oom-likely"
        ? `${name} was killed (SIGKILL) while the system was out of memory, most likely by the OOM killer. Other agents and the server weren't affected.`
        : platform === "darwin"
          ? `${name} was killed (SIGKILL) by something outside autonomOS. On macOS that's usually the system reclaiming memory under pressure.`
          : `${name} was killed (SIGKILL) by something outside autonomOS. On Linux that's usually systemd-oomd under memory pressure.`;
  const next = willResume
    ? " Resuming it in the same conversation."
    : " Not resuming it automatically: it was already killed and resumed in the last 10 minutes. Resume it from the sidebar when there's memory to spare.";
  return what + next;
}

/** A pending automatic resume is moot: anyone else starting, stopping or
 *  deleting the agent wins over it. */
function cancelOomResume(agentId: string): void {
  const t = oomResumeTimers.get(agentId);
  if (t) {
    clearTimeout(t);
    oomResumeTimers.delete(agentId);
  }
}

/** Resume an agent memory took down, once per window, in the same
 *  conversation. Through restartAgent: its lock is taken synchronously, so
 *  an operator's Resume or Restart then gets a 409 and a Kill wins
 *  (killedDuringRestart) — never two processes on one conversation. */
function scheduleOomResume(agentId: string): void {
  if (!oomAutoResumeAllowed(agentId)) return;
  lastOomResume.set(agentId, Date.now());
  cancelOomResume(agentId);
  const t = setTimeout(() => {
    oomResumeTimers.delete(agentId);
    const a = getAgent(agentId);
    // Deleted, killed by the operator, or someone already started it.
    if (!a || a.exitReason !== "crashed") return;
    if (live.has(agentId) || restartingAgents.has(agentId)) return;
    if (serverStopping || restartInFlight) return;
    restartAgent(agentId).catch((err) => {
      // A 409 means someone else got there first: not a failure.
      if (err instanceof SpawnError && err.status === 409) return;
      if (!getAgent(agentId)) return;
      pushSystemNotification(
        agentId,
        `Couldn't resume ${a.name} after it was killed for memory: ${err instanceof Error ? err.message : String(err)}. Resume it from the sidebar.`,
      );
    });
  }, oomResumeDelayMs);
  t.unref?.();
  oomResumeTimers.set(agentId, t);
}

let oomPoll: ReturnType<typeof setInterval> | null = null;

/** Boot: set up OOM containment before any agent can spawn (the server moves
 *  into its leaf cgroup first), then watch for kills nobody else reports: a
 *  process an agent started (a build) while the agent survived, and kills no
 *  live agent can claim. Synchronous; safe to call more than once. */
export function startOomGuard(pollMs = 5_000): void {
  oomGuard.init();
  if (oomPoll || oomGuard.platform !== "linux") return;
  // Said where the operator looks, not only in the log. Once per boot: the
  // poll guard above makes a second call a no-op.
  try {
    for (const notice of oomBootNotices(oomGuard)) {
      console.warn(`[oom] ${notice}`);
      pushServerNotification(notice);
    }
  } catch (err) {
    // A notice must never be the reason the server doesn't come up.
    console.warn(`[oom] boot notice failed: ${(err as Error).message}`);
  }
  oomPoll = setInterval(() => {
    const { perAgent, unattributed } = oomGuard.pollKills(
      (id) => live.has(id),
      Date.now(),
      pollMs,
    );
    for (const { agentId } of perAgent) {
      const a = getAgent(agentId);
      if (!a) continue;
      pushSystemNotification(
        agentId,
        `A process ${a.name} started was killed: out of memory. ${a.name} is still running; other agents and the server weren't affected.`,
      );
    }
    if (unattributed > 0) {
      pushServerNotification(
        oomGuard.isolated
          ? "A process of the autonomOS server (not of an agent) was killed: out of memory. The server and its agents kept running."
          : "A process under autonomOS was killed: out of memory. The server and its agents kept running. Per-agent attribution needs the updated service unit (it's re-rendered on the next update).",
      );
    }
  }, pollMs);
  oomPoll.unref?.();
}

export function retainedThreadCrashNotice(opts: {
  reason: ExitReason;
  hasProviderThread: boolean;
  agentName: string;
  providerDisplayName: string;
}): string | null {
  if (opts.reason !== "crashed" || !opts.hasProviderThread) return null;
  return (
    `${opts.agentName}'s ${opts.providerDisplayName} session crashed — its ` +
    "conversation is retained and can be resumed. If resuming keeps crashing, " +
    "the thread may be corrupt; start a fresh session."
  );
}

/**
 * The provider a spawn runs. A reattach runs the RECORD's provider: an omitted
 * `provider` means "the one it already is", and one that contradicts the record
 * is refused (a Codex thread can't be resumed by Claude Code — silently
 * switching orphans the conversation). A new spawn uses the request, else the
 * default. Pure + exported for tests.
 */
export function resolveSpawnProvider(
  requested: Provider | undefined,
  reattachRecord: Pick<Agent, "provider" | "name"> | undefined,
): Provider {
  if (reattachRecord) {
    if (requested && requested !== reattachRecord.provider) {
      throw new SpawnError(
        "PROVIDER_MISMATCH",
        409,
        `"${reattachRecord.name}" is a ${reattachRecord.provider} agent — it can't be resumed as ${requested}. Omit provider to resume it, or spawn a new ${requested} agent.`,
      );
    }
    return reattachRecord.provider;
  }
  return requested ?? "claude-code";
}

/**
 * The last few non-empty lines a process printed before it exited, ANSI
 * stripped and length-capped — for the "died immediately" log, so it names
 * the process's own reason (e.g. CC's "Session ID … is already in use")
 * instead of guessing "likely a bad flag". Pure; exported for tests.
 */
export function exitOutputTail(
  buffer: readonly string[],
  maxLines = 3,
  maxChars = 300,
): string {
  const text = buffer
    .join("")
    // CSI / OSC / other escape sequences, then stray control chars.
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  const lines = text
    .split(/\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const tail = lines.slice(-maxLines).join(" | ");
  return tail.length > maxChars ? `…${tail.slice(-maxChars)}` : tail;
}

/**
 * Thread-resume pre-flight decision (Codex; ADR-100 "Option B"). False only when
 * the provider positively reports nothing was saved for the thread — then the
 * runtime starts a fresh thread instead of a doomed resume. Fail-OPEN: a
 * provider without the hook, or a probe that throws, means "resume as before"
 * (the retain-on-crash net is the backstop). A throw is reported through
 * `onCantTell`, so the operator learns why a resume may come up empty.
 * Pure + exported for tests.
 */
export function threadIsResumable(
  provider: Pick<AgentProvider, "hasResumableThread" | "displayName">,
  resolved: ResolvedSpawnOptions,
  env: Record<string, string | undefined> = {},
  onCantTell?: (why: string) => void,
): boolean {
  if (!resolved.providerThreadId || !provider.hasResumableThread) return true;
  try {
    return provider.hasResumableThread(resolved, env);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    console.warn(
      `[runtime] ${provider.displayName} thread probe threw — assuming resumable: ${why}`,
    );
    onCantTell?.(why);
    return true;
  }
}

/**
 * Whether a requested permission change must be REFUSED on this resume because
 * the provider can't apply it to a resumed conversation (Codex keeps a
 * thread's creation-time approval/sandbox/reviewer and rejects overrides on
 * remote resume). When locked, the effective permission stays the current one
 * — the record must never claim a setting the process isn't running. Pure +
 * exported for tests.
 */
export function resumePermissionLock(opts: {
  isReattach: boolean;
  resumingThread: boolean;
  current: RuntimePermission;
  requested: RuntimePermission;
  cannotApply?: (from: RuntimePermission, to: RuntimePermission) => boolean;
}): { locked: boolean; effective: RuntimePermission } {
  const locked =
    opts.isReattach &&
    opts.resumingThread &&
    !samePermission(opts.requested, opts.current) &&
    !!opts.cannotApply?.(opts.current, opts.requested);
  return { locked, effective: locked ? opts.current : opts.requested };
}

/**
 * The permission a caller asked for, in `runtime`'s canonical values: an
 * explicit canonical `permission` (must be for this runtime), else a legacy
 * shared-vocabulary mode mapped to exactly what it always ran, else undefined
 * ("the caller said nothing" — ADR-061; never collapse it to a default here).
 */
export function requestedPermission(
  runtime: Provider,
  permission: RuntimePermission | undefined,
  legacyMode: PermissionMode | undefined,
): RuntimePermission | undefined {
  if (permission) {
    if (permission.runtime !== runtime) {
      throw new SpawnError(
        "INVALID_PERMISSION",
        400,
        `permission is in ${permission.runtime}'s values, but this agent runs ${runtime}`,
      );
    }
    return permission;
  }
  return legacyMode === undefined
    ? undefined
    : permissionFromLegacyMode(runtime, legacyMode);
}

/**
 * A template's permission for `runtime`: its canonical per-runtime pin
 * (ADR-115), else nothing. A template's deprecated shared-vocabulary
 * `permissionMode` is NOT a pin (ADR-168, Q1) — the spawn says so instead. A
 * stored pin that no longer parses is ignored LOUDLY; the spawn then uses the
 * operator's default, never a guess.
 */
export function templatePermissionFor(
  runtime: Provider,
  permissions: Partial<Record<Provider, Record<string, string>>> | undefined,
): RuntimePermission | undefined {
  const values = permissions?.[runtime];
  if (!values) return undefined;
  const parsed = parseRuntimePermission(runtime, values);
  if (parsed.ok) return parsed.permission;
  console.warn(
    `[runtime] ignoring the template's ${runtime} permission ${JSON.stringify(values)}: ${parsed.error}`,
  );
  return undefined;
}

/**
 * The source half of a spawn's permission log line. A resume that kept its
 * record names the record's ORIGINAL source when the record has one, so the
 * log reads "its own record (from your default)" rather than a bare "record".
 */
export function permissionSourceLine(
  decided: PermissionSource,
  recorded: PermissionSource | undefined,
  locked: boolean,
): string {
  const origin =
    recorded === undefined
      ? ""
      : ` (from ${describePermissionSource(recorded)})`;
  if (locked)
    return `kept: the resumed conversation can't change it, source=record${origin}`;
  if (decided === "record")
    return `from ${describePermissionSource("record")}${origin}, source=record`;
  return `from ${describePermissionSource(decided)}, source=${decided}`;
}

/**
 * A spawn failure that already knows its own HTTP status.
 *
 * Every throw site this PR ADDED uses this, so the route no longer has to infer
 * intent by substring-matching prose authored in this file — a coupling held
 * together by a string literal and a test. Follows the `CachePoisonedError`
 * precedent (store.ts) plus the router's `onError`.
 *
 * Messages are deliberately unchanged from the pre-typed versions, so
 * `spawnErrorStatus`'s substring chain still classifies them identically for
 * any caller that only sees the message. That chain remains the fallback for
 * the pre-existing untyped throws — converting those is a follow-up.
 */
export class SpawnError extends Error {
  readonly code:
    | "INVALID_SESSION_ID"
    | "NOT_ADOPTABLE"
    | "NOTHING_TO_RESUME"
    | "INVALID_WORKING_DIRECTORY"
    | "INVALID_PERMISSION"
    | "PROVIDER_MISMATCH"
    | "SERVER_STOPPING"
    | "RESTART_IN_PROGRESS"
    | "AGENT_NOT_FOUND"
    | "ABOVE_OPERATOR_DEFAULT";
  readonly status: 400 | 403 | 404 | 409 | 422 | 503;
  constructor(
    code: SpawnError["code"],
    status: SpawnError["status"],
    message: string,
  ) {
    super(message);
    this.name = "SpawnError";
    this.code = code;
    this.status = status;
  }
}

/** Canonical UUID shape. Session ids double as the agent-record id AND its
 *  on-disk filename, and `UUID` is a bare string alias, so the shape has to be
 *  checked at runtime — the type system offers nothing here. */
const SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Guard for ADOPTING an external provider session (one with no autonomOS
 * record) into a new managed agent. Throws when adoption would be unsafe.
 *
 * Two distinct hazards, both caught here rather than downstream:
 *
 *  1. **Provider capability.** Adoption needs a provider that declares it
 *     (`adoptsExternalSession`) AND can prove a resumable session exists on disk
 *     (`hasResumableSession`). Gemini has the pre-flight since ADR-118 but not
 *     the adopt path yet; Codex has neither and its `buildArgs` ignore
 *     `resumeSessionId`
 *     (Codex resumes via `providerThreadId`), so adopting there would spawn a
 *     FRESH session, persist a managed record, and report success — precisely the
 *     silent failure the adopt path exists to prevent. ADR-056 scopes adoption to
 *     Claude Code; this is where that scope is ENFORCED, not merely documented.
 *
 *  2. **Id shape.** The adopted id becomes the agent id and therefore its
 *     filename (`<agentsDir>/<id>.json`), so a `../`-bearing value would write
 *     outside the agents dir. Reachable post-auth by any spawned agent via MCP
 *     `create_agent`, the same semi-trusted surface ADR-054 hardened.
 */
export function assertAdoptable(
  provider: Pick<
    AgentProvider,
    "hasResumableSession" | "adoptsExternalSession" | "displayName"
  >,
  sessionId: string,
): void {
  // Both, explicitly: a resume pre-flight (Gemini has one since ADR-118) is not
  // by itself a working adopt path — adoption is its own capability.
  if (!provider.hasResumableSession || !provider.adoptsExternalSession) {
    throw new SpawnError(
      "NOT_ADOPTABLE",
      422,
      `${provider.displayName} cannot adopt an external session — nothing to resume`,
    );
  }
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new SpawnError(
      "INVALID_SESSION_ID",
      400,
      `invalid session id ${JSON.stringify(sessionId)} — expected a UUID`,
    );
  }
}

// ── Spawn ──────────────────────────────────────────────────────────

/** A reattach can't race a single-agent restart: while restartAgent waits for
 *  the old process to exit, anything else respawning the agent would run over
 *  it (two processes on one conversation). restartAgent's own respawn passes
 *  `fromRestart`. */
function assertNotRestarting(existing: Agent, params: SpawnParams): void {
  if (restartingAgents.has(existing.id) && !params.fromRestart) {
    throw new SpawnError(
      "RESTART_IN_PROGRESS",
      409,
      `${existing.name} is restarting — try again in a moment.`,
    );
  }
}

export interface SpawnParams extends SpawnOptions {
  /** DEPRECATED caller input: the shared ask|auto|plan|bypass vocabulary,
   *  still accepted on the wire and honored as `explicit-legacy` (ADR-168
   *  Q4). Never a record's own value: a resume that forwards one re-levels
   *  the agent (ADR-167). */
  permissionMode?: PermissionMode;
  /** @internal Set only by restartAgent's own respawn (see assertNotRestarting). */
  fromRestart?: boolean;
  /** Internal autonomOS agent id to resume an existing record (was:
   *  resumeSessionId at the PTY layer). When provided, the Agent must already
   *  exist in the store — this is the managed-agent restart/attach path. */
  resumeAgentId?: UUID;
  /**
   * Raw provider (CC/Codex) session id to resume — a DIFFERENT id-space from
   * `resumeAgentId`. Inherited from SpawnOptions; documented here because
   * spawnAgent gives it first-class meaning:
   *   - if it matches an existing record's providerSessionId, OR an existing
   *     record's agent id (ANY record — the id-space overlap is the point:
   *     unified-id agents, migrated pre-#165 agents, and split-id agents whose
   *     caller happens to hold the agent id all land here) → reattach that
   *     managed record. `create_agent`'s public description promises exactly
   *     this ("an autonomOS agent id OR a raw Claude Code session id"), so the
   *     agent-id lookup is contract, not migration residue — do not prune it.
   *   - otherwise → ADOPT: an external session (e.g. one started via terminal
   *     `claude`, discovered via listSessions) with no autonomOS record yet.
   *     A new persistent managed record is synthesized adopting this CC id, then
   *     resumed. Kept as its own name (not folded into resumeAgentId) precisely
   *     because #165 conflating the two id-spaces is the bug this restores.
   */
  resumeSessionId?: string;
  /** Agent id to fork from. The forked agent inherits parent context. */
  forkFromAgentId?: UUID;
  /** Manager agent id for the org chart. */
  managerId?: UUID | null;
  /**
   * The resolved template's DEPRECATED shared-vocabulary `permissionMode`, if
   * any. It no longer decides anything (ADR-168, Terry's Q1): only a
   * template's canonical per-runtime pin outranks the operator's default. It
   * is passed only so a spawn it would have changed can SAY it was ignored.
   */
  templateLegacyMode?: PermissionMode;
  /**
   * The template's per-runtime permission map (ADR-115): ranks below an
   * explicit request and above the operator's default, and never re-levels a
   * resumed agent.
   */
  templatePermissions?: Partial<Record<Provider, Record<string, string>>>;
  /**
   * The caller's EXPLICIT permission in the runtime's own canonical values
   * (ADR-115). Wins over the legacy `permissionMode`; same "undefined = the
   * caller said nothing" rule. Must be for the agent's runtime (400 otherwise).
   */
  permission?: RuntimePermission;
  /**
   * Name of an env preset to apply (model override, ADR-067). Resolved once
   * after the agent record is known, with the same "explicit param wins, else
   * the record's value stands on a body-less resume" rule as permissionMode —
   * so `restart-all` / `/attach` (which send no body) keep an agent's override.
   * Callers forward `undefined` rather than a default. The resolved preset's
   * env is injected into ONLY this agent's process; only the NAME persists.
   */
  envPreset?: string;
}

export interface SpawnResult {
  agent: Agent;
  managed: ManagedAttachment;
}

/**
 * Spawn a new PTY for an agent.
 *
 * Modes:
 *   - Fresh: no resume/fork id → new Agent + new PTY
 *   - Resume (by record): resumeAgentId present → existing Agent (must be
 *     exited) + new PTY reusing its providerSessionId (CC --resume flow)
 *   - Resume/adopt (by CC session id): resumeSessionId present → reattach the
 *     matching managed record, OR adopt an external CC session (no record yet)
 *     into a NEW persistent record, then --resume it. Restores resuming
 *     terminal-started `claude` sessions discovered in the Projects panel.
 *   - Fork: forkFromAgentId present → new Agent (new id) + new PTY that --resume's
 *     the forked agent's providerSessionId then --fork-session's
 */
export async function spawnAgent(params: SpawnParams): Promise<SpawnResult> {
  if (serverStopping) throw serverStoppingError();
  // Someone else is starting this agent: a pending automatic OOM resume is
  // moot (its own respawn goes through restartAgent, i.e. fromRestart).
  if (params.resumeAgentId && !params.fromRestart) {
    cancelOomResume(params.resumeAgentId);
  }
  if (
    params.forkFromAgentId &&
    (params.resumeAgentId || params.resumeSessionId)
  ) {
    throw new Error(
      "Cannot use both forkFromAgentId and a resume id — fork creates a new agent from a parent's context, resume reattaches/adopts an existing session.",
    );
  }

  // A present-but-EMPTY resume/fork id means the caller intended to resume but
  // lost the id somewhere. Every dispatch below is truthiness-based, so ""
  // silently falls through to a fresh spawn and reports success — a resume
  // request answered with a brand-new empty agent, no error anywhere.
  //
  // Enforced HERE, at the shared boundary, rather than only at the REST route:
  // the HTTP MCP handler (mcp.ts) calls spawnAgent DIRECTLY and never passes
  // through /api/agents, so a route-only guard leaves that entry point — and any
  // future direct caller — silently uncovered. (Caught in review on #283.)
  // Rejects "present but not a non-empty string", not merely "present and
  // empty": the REST route coerces any non-string to undefined without an error
  // (unlike workingDirectory/template/manager, which 400), so `resumeSessionId:
  // 3421` or `: null` would ALSO be dropped and answered with a fresh agent.
  // Same blast radius as "", so the same guard covers both.
  for (const [field, value] of [
    ["resumeSessionId", params.resumeSessionId],
    ["resumeAgentId", params.resumeAgentId],
    ["forkFromAgentId", params.forkFromAgentId],
  ] as const) {
    if (value === undefined) continue;
    if (typeof value !== "string" || value.trim() === "") {
      // Message keeps the "invalid session id" prefix so the legacy substring
      // chain classifies it identically for any caller that sees only text.
      throw new SpawnError(
        "INVALID_SESSION_ID",
        400,
        `invalid session id: ${field} was provided but empty or not a string`,
      );
    }
  }

  // Reject if a live agent with the same name is already running.
  // INVARIANT: synchronous between check and live.set — no TOCTOU.
  if (params.name) {
    const needle = params.name.toLowerCase();
    for (const a of listAgents()) {
      if (
        a.status === "running" &&
        live.has(a.id) &&
        a.name.toLowerCase() === needle
      ) {
        throw new Error(
          `An active agent named "${params.name}" is already running (id: ${a.id}). ` +
            `Kill it first, or choose a different name.`,
        );
      }
    }
  }

  // Caller-supplied for a fresh spawn/fork/adopt. On REATTACH this is replaced by
  // the record's own workingDirectory (see the resolution block) — the record is
  // authoritative about where it lives, and a caller's guess would send the
  // resume probe hunting in the wrong project directory.
  let cwd = expandPath(params.workingDirectory);
  try {
    const stat = statSync(cwd);
    if (!stat.isDirectory()) throw new Error("not a directory");
  } catch {
    throw new Error(`Invalid working directory: ${cwd}`);
  }

  // On a REATTACH the provider is the RECORD's — never a default. Falling back
  // to "claude-code" here (when a caller omitted `provider`, e.g. a REST
  // `resumeAgentId` or an agent's `create_agent(resumeSessionId)`) respawned a
  // Codex agent as Claude Code and overwrote the record's provider, orphaning
  // its conversation — the ADR-061 "collapse undefined too early" class again.
  // Same two lookups as the resolution block below (which still does the
  // not-found / already-attached validation).
  const reattachRecord = params.resumeAgentId
    ? getAgent(params.resumeAgentId)
    : params.resumeSessionId
      ? (getAgentByProviderSessionId(params.resumeSessionId) ??
        getAgent(params.resumeSessionId as UUID))
      : undefined;
  const providerName = resolveSpawnProvider(
    params.provider as Provider | undefined,
    reattachRecord,
  );
  const provider = getProvider(providerName);
  const binary = provider.resolveBinary();

  // Mode for a record that does not exist yet (fresh / fork / adopt). There is
  // no prior autonomy to preserve in those cases, so the template's declared
  // mode applies and the fail-closed default backs it.
  //
  // The EFFECTIVE mode — the one the argv and the write-back use — is resolved
  // below, after `agent` is known, because a reattach must be able to fall back
  // to the record. Deliberately not merged into one expression up here: doing
  // that is what made a body-less resume overwrite a `bypass` record with the
  // fallback. See the effective-mode comment for the full story.
  //
  // ADR-115: the permission is the runtime's own canonical values. A legacy
  // shared-vocabulary mode (from an older caller or template) maps to exactly
  // what it always ran. The fallback is the OPERATOR's per-runtime default
  // (server-side setting), so agent-initiated spawns honor it too.
  const explicitPermission = requestedPermission(
    providerName,
    params.permission,
    params.permissionMode,
  );
  const explicitFromLegacy =
    params.permission === undefined && params.permissionMode !== undefined;
  const templatePermission = templatePermissionFor(
    providerName,
    params.templatePermissions,
  );
  // Falling back to the operator's default is where a changed default takes
  // effect — report an out-of-band change before any agent runs on it.
  if (explicitPermission === undefined && templatePermission === undefined)
    noteRuntimeDefaults();
  // ADR-168: ONE resolver. These inputs are fixed for the whole spawn; the
  // `record` input joins below, once a reattach knows its record.
  const resolutionInput = {
    runtime: providerName,
    requested: explicitPermission && {
      permission: explicitPermission,
      legacy: explicitFromLegacy,
    },
    template: templatePermission,
    operatorDefault: operatorDefaultPermission(providerName),
  };
  // The setting a record that doesn't exist yet (fresh / fork / adopt) starts
  // with. A fork is a NEW record: it never inherits its parent's permission.
  const newRecord = resolvePermission(resolutionInput);

  /**
   * Build a NEW managed record for `id`. Shared by the adopt and fresh/fork
   * branches — they differ only in where the id comes from (an external CC
   * session id vs. a minted UUID), not in how the record is shaped. Encodes the
   * id == providerSessionId invariant in one place.
   */
  function buildNewAgent(
    id: UUID,
    { adoptedExternal = false }: { adoptedExternal?: boolean } = {},
  ): Agent {
    const dirName = basename(cwd) || cwd;
    return buildAgent({
      id,
      name: params.name || `${dirName} · ${id.slice(0, 4)}`,
      workingDirectory: cwd,
      provider: providerName,
      providerSessionId: id,
      permission: newRecord.permission,
      permissionSource: newRecord.source,
      template: params.template,
      managerId: params.managerId ?? null,
      project: params.project,
      envPreset: params.envPreset,
      adoptedExternal,
    });
  }

  /**
   * The cwd to reattach an existing record in. The RECORD is authoritative about
   * where it lives — `params.workingDirectory` is supplied independently of the
   * session id (the MCP schema requires it), so a wrong guess would send the
   * resume probe hunting in the wrong project directory, get a false "not
   * resumable", and take the fresh fallback — starting an empty session over a
   * real conversation. `respawnAgent` already resumes from the record's own
   * directory; this makes the resume-by-id paths agree.
   */
  function reattachCwd(existing: Agent): string {
    const own = expandPath(existing.workingDirectory);
    // Re-validate: the caller's workingDirectory was stat'd above, but THIS
    // path never was, and it can have disappeared since the record was written
    // — a first-class case here, since `wt-sync` deletes merged worktrees out
    // from under agents that ran in them. Unchecked, a missing dir either makes
    // node-pty throw (a 500 for a 400-class problem) or spawns a child that
    // dies instantly, arming the safety net and regenerating providerSessionId
    // for a reason that has nothing to do with the session's resumability.
    if (own !== cwd) {
      try {
        if (!statSync(own).isDirectory()) throw new Error("not a directory");
      } catch {
        throw new SpawnError(
          "INVALID_WORKING_DIRECTORY",
          400,
          `Invalid working directory: ${own} — the agent's directory no longer exists, so its session cannot be resumed there`,
        );
      }
      console.warn(
        `[runtime] ${existing.id.slice(0, 8)} resume requested with workingDirectory ${cwd}, but the record lives in ${own} — using the record's`,
      );
    }
    return own;
  }

  // Resolve the agent we'll attach to (resume), or create a new one.
  let agent: Agent;
  let providerSessionId: string;
  /**
   * How `agent` was resolved. The three values are mutually exclusive and each
   * drives a distinct decision further down:
   *   - "reattach" — an existing record → markRunning (not insertAgent), --resume
   *   - "adopt"    — external CC session, new record → insertAgent, --resume, AND
   *                  the resume pre-flight throws instead of falling back to a
   *                  fresh session (an adopt with nothing on disk is an honest
   *                  error, not a silent empty start)
   *   - "new"      — fresh spawn or fork → insertAgent, no --resume
   */
  let resolution: "reattach" | "adopt" | "new" = "new";

  if (params.resumeAgentId) {
    const existing = getAgent(params.resumeAgentId);
    if (!existing) {
      throw new Error(`resumeAgentId "${params.resumeAgentId}" not found`);
    }
    if (live.has(existing.id)) {
      throw new Error(
        `Agent "${existing.name}" (${existing.id}) is already attached`,
      );
    }
    assertNotRestarting(existing, params);
    providerSessionId = existing.providerSessionId;
    agent = existing;
    resolution = "reattach";
    cwd = reattachCwd(existing);
  } else if (params.resumeSessionId) {
    // Resume by RAW provider (CC) session id — a different id-space from
    // resumeAgentId. Either it belongs to a managed record (reattach) or it's
    // an external session we adopt into a NEW persistent record.
    const existing =
      getAgentByProviderSessionId(params.resumeSessionId) ??
      // Also accepts an agent id directly: migrated (pre-#165) records have
      // id == CC id, and split-id records resolve here when the caller holds
      // the agent id. This is the contract create_agent advertises ("an
      // autonomOS agent id OR a raw Claude Code session id"), not dead code.
      getAgent(params.resumeSessionId as UUID);
    if (existing) {
      if (live.has(existing.id)) {
        throw new Error(
          `Agent "${existing.name}" (${existing.id}) is already attached`,
        );
      }
      assertNotRestarting(existing, params);
      providerSessionId = existing.providerSessionId;
      agent = existing;
      resolution = "reattach";
      cwd = reattachCwd(existing);
    } else {
      // ADOPT: no record for this CC session id. Synthesize a persistent
      // managed record adopting the CC session id as its providerSessionId,
      // then resume it (the --resume path fires via resolved.resumeSessionId
      // below). The hasResumableSession pre-flight gates it: an external
      // session with no JSONL on disk has nothing to resume and is rejected
      // rather than silently started fresh.
      //
      // Reusing the external CC session id as the agent id upholds the
      // id == providerSessionId invariant. Collision-free: we only reach here
      // because no record already has this id (both lookups above missed) —
      // and assertAdoptable has vetted the id's shape, since it also becomes
      // the record's filename.
      //
      // INVARIANT: synchronous from those lookups through insertAgent + live.set
      // — no TOCTOU. This holds only because claude-code declares no
      // `buildSidecar`, so no `await` intervenes (the sidecar block is the only
      // one, and assertAdoptable rejects every provider that has it). If Claude
      // Code ever gains a sidecar, two concurrent adopts of the same session id
      // would both miss, both insert, and the second would clobber the first's
      // record while orphaning its live PTY — re-check the id before
      // insertAgent if that changes. Mirrors the name-collision pin above.
      assertAdoptable(provider, params.resumeSessionId);
      resolution = "adopt";
      providerSessionId = params.resumeSessionId;
      // `adoptedExternal: true` is PERSISTED on the record — see the field's
      // doc. Without it, every resume AFTER this one takes the reattach path
      // with the safety net armed, and the first failure there regenerates
      // providerSessionId, destroying the pointer to the user's conversation.
      agent = buildNewAgent(providerSessionId, { adoptedExternal: true });
    }
  } else {
    // Fresh spawn or fork — both create a new Agent record. For fork, CC creates
    // the new session by --resume'ing the parent then --fork-session'ing it
    // (handled below via params.forkFromAgentId in the resolved args).
    if (params.forkFromAgentId && !getAgent(params.forkFromAgentId)) {
      throw new Error(`forkFromAgentId "${params.forkFromAgentId}" not found`);
    }
    // INVARIANT (at mint time): agent id == providerSessionId (the CC session
    // id). One id, so callers never have to guess which to pass on resume.
    // Historically these were two independent UUIDs (post-#165), which is why
    // resuming a managed CC agent needed the autonomOS id but the CC session id
    // got tried first, 404'd, then retried. Unifying them removes that footgun.
    // Migrated (pre-#165) agents already satisfy this; adopted external sessions
    // do too (above).
    //
    // NOT a permanent invariant: ADR-111's pre-spawn regeneration (no saved
    // session to resume) changes `providerSessionId` alone (leaving `id`),
    // which RE-SPLITS them for that agent. Never treat the two as interchangeable — always resolve through
    // getAgentByProviderSessionId (with the getAgent fallback), never by
    // assuming one equals the other.
    providerSessionId = crypto.randomUUID();
    agent = buildNewAgent(providerSessionId);
  }

  // ── The effective permission ─────────────────────────────────────
  //
  // THE one place (`resolvePermission`, ADR-168). Everything downstream — the
  // provider argv, the reattach write-back, the source log — reads this, so the
  // record and the running process cannot disagree about how much autonomy an
  // agent has.
  //
  // A reattach resolves HERE, after `agent`, because its fallback is the
  // agent's own record. That ordering is the whole correctness argument:
  //   - an explicit request wins (a caller asking for a setting gets it, and
  //     the record follows);
  //   - otherwise the record stands, so a resume that says nothing about
  //     permissions changes nothing. Fresh/fork/adopt resolved above
  //     (`newRecord`, already baked into the just-built record).
  //
  // Resolving before `agent` — collapsing `undefined` to the fallback up front,
  // which is what the callers used to do — silently DEMOTED a deliberately
  // autonomous agent on any body-less resume: `create_agent(resumeSessionId)`
  // with no mode wrote the fallback over a `bypass` record, permanently, with
  // nothing logged. Callers therefore forward `undefined`; do not "tidy" that
  // back into a `??` at the call site.
  //
  // ADR-115: the same rule over the canonical permission. A record migrated
  // at load always has `permission`; the legacy mapping is a belt-and-braces
  // fallback for a record from another runtime's vocabulary.
  const recordPermission =
    agent.permission?.runtime === providerName
      ? agent.permission
      : defaultRuntimePermission(providerName);
  // A reattach resolves against its record; fresh/fork/adopt already resolved
  // (`newRecord`, baked into the just-built record).
  const decided =
    resolution === "reattach"
      ? resolvePermission({ ...resolutionInput, record: recordPermission })
      : newRecord;
  let permission = decided.permission;
  // The provenance the record keeps: a body-less resume keeps the record's
  // OWN source (it was decided once, at spawn); anything else is new.
  let permissionSource: PermissionSource | undefined =
    decided.source === "record" ? agent.permissionSource : decided.source;

  // ADR-169: an AGENT may not start anything wider than the operator's
  // default, whichever rule chose it: an explicit request, a template pin
  // (agents can write templates), or a record it revives through
  // create_agent's resume (otherwise a bypass worker comes back under its
  // control). Checked before anything is written; human and server-internal
  // spawns never reach a refusal.
  const ceilingRefusal = refuseIfAboveCeiling(
    permission,
    resolution === "reattach"
      ? `resuming agent "${agent.name}"`
      : `spawning agent "${agent.name}"`,
    provider.displayName,
  );
  if (ceilingRefusal)
    throw new SpawnError("ABOVE_OPERATOR_DEFAULT", 403, ceilingRefusal);
  // What was checked: a resume can still change the value below (a resumed
  // conversation that runs something else, or one that can't take a change),
  // and the FINAL value is checked again before anything is written.
  const ceilingChecked = permission;

  // A resume that CHANGES autonomy is worth a line in the log either way. The
  // change is legitimate (the caller asked for it), but "this agent's autonomy
  // changed and nothing said so" is precisely the class of silence that made
  // the original bug take days to see.
  if (
    resolution === "reattach" &&
    !samePermission(permission, recordPermission)
  ) {
    console.warn(
      `[runtime] ${agent.name} (${agent.id.slice(0, 8)}): permission ` +
        `${formatPermission(recordPermission)} → ${formatPermission(permission)} on resume (caller-specified)`,
    );
  }

  // The effective env preset — same "explicit param wins, else the record's
  // value stands on a body-less resume" resolution as permissionMode (ADR-067).
  // On fresh/fork/adopt `agent.envPreset` is already `params.envPreset` (baked
  // by buildNewAgent); on reattach it is the EXISTING record, so restart-all /
  // /attach keep an agent's override.
  const envPreset = params.envPreset ?? agent.envPreset;
  if (resolution === "reattach" && envPreset !== agent.envPreset) {
    console.warn(
      `[runtime] ${agent.name} (${agent.id.slice(0, 8)}): env preset ` +
        `${agent.envPreset ?? "(none)"} → ${envPreset ?? "(none)"} on resume (caller-specified)`,
    );
  }

  // Build provider args + env
  const { channels } = getSettings();

  // The caller's deprecated request was resolved above; it never reaches a
  // provider (ADR-168), so it is not spread into the resolved options.
  const { permissionMode: _requestedLegacy, ...spawnRequest } = params;
  const resolved: ResolvedSpawnOptions = {
    ...spawnRequest,
    // Must come AFTER the spread: params.permission may be undefined, and the
    // provider argv has to reflect the same resolved setting the record holds.
    permission,
    sessionId: agent.id,
    agentName: agent.name,
    cwd,
    providerSessionId,
    // For fork mode, the provider expects `forkFrom` to be the parent's
    // providerSessionId so it can --resume + --fork-session it.
    forkFrom: params.forkFromAgentId
      ? getAgent(params.forkFromAgentId)?.providerSessionId
      : undefined,
    // For resume/adopt, providerSessionId is the CC session id to --resume:
    // reattached record → its providerSessionId; adopted external session → the
    // raw CC id. Fresh/fork leave this undefined (fork uses forkFrom instead).
    resumeSessionId: resolution === "new" ? undefined : providerSessionId,
    injectChannelServer: !!channels?.includes("server:autonomos"),
    channelServerScript: CHANNEL_SERVER_SCRIPT,
    serverPort: String(getServerPort()),
    // ADR-055 PR B: the gateway is on the control socket; the REST base stays
    // public. Both resolved here so providers inject single-purpose env vars
    // instead of the channel server string-deriving one plane from the other.
    socketPath: getInternalSocketPath(),
    apiUrl: `http://localhost:${getServerPort()}`,
    // Set by the sidecar block below (when the provider declares buildSidecar)
    // so buildArgs can emit `--remote <endpoint>` against the daemon.
    sidecarEndpoint: undefined as string | undefined,
    // Codex conversation resume: if this agent already captured a thread id
    // (any respawn — server-restart resume or restart-all), pass it so the
    // provider emits `codex resume <id> --remote` and reattaches the prior
    // conversation. Undefined on a fresh first spawn → a new thread is created.
    providerThreadId: agent.providerThreadId,
  };

  const env = provider.buildEnv(agent.id, agent.name);

  // Apply an env preset (model override, ADR-067): merge the resolved preset's
  // env into ONLY this agent's process env, AFTER the provider built its base +
  // customEnvVars (so a per-agent preset outranks a global customEnvVar). The
  // resolve/merge/refuse logic lives in applyPresetToEnv (unit-tested there); a
  // preset that is missing or whose API key is unset THROWS here — before the
  // record is persisted or the PTY launched, so a rejected spawn leaves no
  // half-started agent.
  if (envPreset) resolved.presetEnv = applyPresetToEnv(env, envPreset);

  // ── Resume decisions (ADR-104) — AFTER the env is final, because a preset or
  // customEnvVar can give this agent its own CODEX_HOME; probing the server's
  // would mis-judge a real thread as "never saved". User notices are QUEUED and
  // pushed only once the record is written, so a spawn that then fails never
  // leaves behind a notice claiming something that didn't happen.
  const pendingNotices: string[] = [];

  // An integration living in the user's own CLI config (Antigravity CLI's
  // global plugin, ADR-170): installed or checked on every spawn, reported
  // once when it changes. A failure never blocks the spawn; the agent runs,
  // only without status and autonomOS tools, and the operator is told.
  if (provider.prepareIntegration) {
    try {
      pendingNotices.push(...(await provider.prepareIntegration(env)));
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      console.warn(
        `[runtime] ${provider.displayName} integration setup failed for ${agent.name}: ${why}`,
      );
      pendingNotices.push(
        `${agent.name}: couldn't set up the autonomOS integration for ${provider.displayName} (${why}). It runs without status updates or autonomOS tools.`,
      );
    }
  }

  // Pre-flight resume check (provider-parity, ADR-049): a resume only succeeds
  // if the provider actually has a resumable session on disk. Claude Code writes
  // its session JSONL lazily (on the first turn, not at session creation), so a
  // never-conversed agent has no `--resume` target and `claude --resume <id>`
  // exits code 1 on boot — which marks the agent crashed and drops it out of the
  // dashboard (the bug). When the provider reports no resumable session, fall
  // back to a FRESH session under a NEW providerSessionId: nothing is lost
  // (there was no prior conversation). ADR-111 supersedes ADR-049's "reuse the
  // SAME id": CC can still know that id (e.g. its JSONL filed under a path our
  // probe missed), and a fresh `--session-id <known id>` dies with "Session ID
  // … is already in use" (exit 1) — which the onExit net can't catch, since no
  // resume was attempted. A new id can never collide. Codex
  // omits this hook — a missing thread id already takes its fresh `--remote`
  // path — so only Claude Code exercises this branch today.
  //
  // The fresh-fallback described above applies to REATTACH ONLY. An ADOPT throws
  // instead (see below): there is no prior record to strand, and starting fresh
  // would be exactly the silent failure the adopt path exists to prevent.
  if (resolved.resumeSessionId && provider.hasResumableSession) {
    // On REATTACH the probe is best-effort: if it THROWS we must never abort the
    // spawn (that would mark the agent crashed — the very outcome this fixes).
    // Fail OPEN to the prior unconditional-resume behavior; the onExit safety net
    // below is the backstop if the resume then genuinely crashes.
    //
    // On ADOPT we fail CLOSED instead. Fail-open's justification is "there's a
    // real record with real history, don't strand it" — but an adopt has no
    // record yet (nothing to strand) and a caller synchronously awaiting an HTTP
    // response. Treating "our probe is broken" as "yes, definitely resumable"
    // is the weakest possible inference, and for an adopt it leads straight to
    // `--resume` on an unverified session → likely crash → empty session. Note
    // claude-code's probe already fails open internally on non-ENOENT stat
    // errors, so reaching this catch means something genuinely unexpected broke.
    // Aborting an adopt costs a retry; proceeding costs the user's conversation.
    let resumable = true;
    try {
      resumable = provider.hasResumableSession(resolved, env);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (resolution === "adopt") {
        throw new SpawnError(
          "NOTHING_TO_RESUME",
          422,
          `could not verify a saved ${provider.displayName} session for "${params.resumeSessionId}" — refusing to adopt rather than risk starting an empty session (${detail})`,
        );
      }
      console.warn(
        `[runtime] ${agent.id.slice(0, 8)} ${provider.displayName} hasResumableSession probe threw — assuming resumable:`,
        detail,
      );
    }
    if (!resumable) {
      if (resolution === "adopt") {
        // External adopt: the user explicitly asked to resume THIS session's
        // content. Silently starting fresh would be a silent failure (and would
        // insert an empty managed record). Reject before insertAgent — nothing
        // to roll back (the record isn't persisted until after this block).
        throw new SpawnError(
          "NOTHING_TO_RESUME",
          422,
          `no saved ${provider.displayName} session found for "${params.resumeSessionId}" in ${cwd} — nothing to resume`,
        );
      }
      // Regenerate the id (ADR-111). Written back to the record by the
      // reattach markRunning below, so
      // every consumer that resolves by providerSessionId follows it.
      const oldSessionId = providerSessionId;
      providerSessionId = crypto.randomUUID();
      resolved.providerSessionId = providerSessionId;
      resolved.resumeSessionId = undefined;
      console.info(
        `[runtime] ${agent.id.slice(0, 8)} no saved ${provider.displayName} session for ${oldSessionId}; starting fresh as ${providerSessionId}`,
      );
      // One rule, hadActivity: a conversed agent with no saved session LOST
      // it — tell the operator (and the post-update check keeps flagging it).
      // A never-used agent has none by construction: no notice, no unread
      // badge, and the post-update check is told it lost nothing.
      if (hadActivity(agent)) {
        pendingNotices.push(
          `${agent.name} had no saved ${provider.displayName} session to resume — started a fresh session.`,
        );
      } else if (oldSessionId) {
        noteFreshStart(agent.id, "session", oldSessionId);
      }
    }
  }

  // THREAD pre-flight (Codex; ADR-100 "Option B"): codex writes a thread's
  // rollout lazily on its first turn, so a never-prompted agent's thread was
  // never saved and `codex resume <id>` exits 1 ("No saved session found"). Only
  // a POSITIVE "absent" starts fresh; can't-tell resumes (fail open). Separate
  // from hasResumableSession so it never arms the onExit force-fresh net.
  if (
    resolved.providerThreadId &&
    !threadIsResumable(provider, resolved, env, (why) =>
      pendingNotices.push(
        `${agent.name}: autonomOS couldn't check that its ${provider.displayName} conversation (${resolved.providerThreadId}) is saved (${why}), so it resumes it anyway. If the agent comes up with an empty conversation, its history wasn't lost; check that folder's permissions.`,
      ),
    )
  ) {
    const oldThread = resolved.providerThreadId;
    console.warn(
      `[runtime] ${agent.id.slice(0, 8)} ${provider.displayName}: no saved conversation found for thread ${oldThread} — starting a fresh thread`,
    );
    resolved.providerThreadId = undefined;
    // Same rule as the session pre-flight: a thread that never had a turn was
    // never saved (codex writes the rollout lazily), so nothing was lost.
    if (hadActivity(agent)) {
      pendingNotices.push(
        `${agent.name}: no saved ${provider.displayName} conversation was found for its thread (${oldThread}), so it started a fresh one.`,
      );
    } else {
      noteFreshStart(agent.id, "thread", oldThread);
    }
  }

  // The permission a resumed thread ACTUALLY runs. A resumed Codex thread keeps
  // its creation-time policy, and a pre-ADR-104 mode-change resume could have
  // left the record naming a setting the thread never ran. Make the record
  // follow the process, and say so — a silently wider/narrower agent is worse
  // than a crash.
  let currentPermission = recordPermission;
  if (resolution === "reattach" && resolved.providerThreadId) {
    let actual: RuntimePermission | undefined;
    try {
      actual = provider.resumedThreadPermission?.(
        resolved,
        env,
        recordPermission,
      );
    } catch {
      actual = undefined;
    }
    if (actual && !samePermission(actual, recordPermission)) {
      const said = formatPermission(recordPermission);
      const runs = formatPermission(actual);
      console.warn(
        `[runtime] ${agent.name} (${agent.id.slice(0, 8)}): record said ${said} but its resumed ${provider.displayName} conversation runs ${runs} — correcting the record`,
      );
      pendingNotices.push(
        `${agent.name}'s record said ${said}, but its resumed ${provider.displayName} conversation actually runs ${runs}. The record now says ${runs}; spawn a fresh agent to use ${said}.`,
      );
      currentPermission = actual;
      if (explicitPermission === undefined) {
        permission = actual;
        resolved.permission = actual;
        // The record's source described the setting it CLAIMED, not this
        // one: no rule chose what the conversation runs, so the provenance is
        // unknown. Absent beats "from your default" on a value the default
        // never said (nox, #598).
        permissionSource = undefined;
      }
    }
  }

  // A resumed conversation that cannot take a permission change (Codex:
  // overrides are rejected on a remote resume). Never record a change that
  // didn't apply: keep the setting the process actually runs, and say so.
  const lock = resumePermissionLock({
    isReattach: resolution === "reattach",
    resumingThread: !!resolved.providerThreadId,
    current: currentPermission,
    requested: permission,
    cannotApply: provider.resumeCannotApplyChange,
  });
  if (lock.locked) {
    const keeps = formatPermission(currentPermission);
    const wanted = formatPermission(permission);
    console.warn(
      `[runtime] ${agent.name} (${agent.id.slice(0, 8)}): requested ${wanted} can't apply to a resumed ${provider.displayName} conversation — it keeps ${keeps}`,
    );
    pendingNotices.push(
      `${agent.name} resumed with ${keeps}: a resumed ${provider.displayName} conversation keeps the permissions it started with, so ${wanted} was not applied. Spawn a fresh agent to use it.`,
    );
    permission = lock.effective;
    // The request didn't apply: the record's own provenance stands.
    permissionSource = agent.permissionSource;
    resolved.permission = lock.effective;
  }

  // ADR-169, second half: the value the process will REALLY run. A resumed
  // conversation can run wider than its record said (correction above) or
  // keep a wider setting it was created with (lock), and an agent must not
  // reach that through a resume either. Nothing has been written yet.
  if (!samePermission(permission, ceilingChecked)) {
    const finalRefusal = refuseIfAboveCeiling(
      permission,
      `resuming agent "${agent.name}"`,
      provider.displayName,
    );
    if (finalRefusal)
      throw new SpawnError("ABOVE_OPERATOR_DEFAULT", 403, finalRefusal);
  }

  // A legacy shared-vocabulary mode this runtime never had (Codex auto/plan):
  // it runs what it always ran — say so in the runtime's own values, so the
  // caller learns the canonical spelling.
  if (
    explicitFromLegacy &&
    params.permissionMode !== undefined &&
    legacyModeWasClamped(providerName, params.permissionMode) &&
    !lock.locked
  ) {
    pendingNotices.push(
      `${agent.name}: "${params.permissionMode}" isn't a ${provider.displayName} setting, so it runs ${formatPermission(permission)} — what "${params.permissionMode}" always ran there. Pass ${provider.displayName}'s own values to choose another.`,
    );
  }

  // Q1 (ADR-168): a template's deprecated `permissionMode` no longer decides.
  // Say so on the spawn it WOULD have changed — a new agent that fell through
  // to the operator's (or built-in) default — so the template's author learns
  // to set a per-runtime pin.
  if (
    params.templateLegacyMode !== undefined &&
    (decided.source === "operator-default" || decided.source === "built-in")
  ) {
    pendingNotices.push(
      `${agent.name}: template "${params.template}" sets the deprecated permissionMode "${params.templateLegacyMode}", which no longer applies — it runs ${formatPermission(permission)}, ${describePermissionSource(decided.source)}. Set the template's ${provider.displayName} permission to choose one.`,
    );
  }

  // ADR-168: every spawn says what it runs and WHERE that came from — the
  // line to grep when "why is this agent in manual?" comes up again.
  console.log(
    `[runtime] ${agent.name} (${agent.id.slice(0, 8)}): permission ${formatPermission(permission)} — ${permissionSourceLine(decided.source, permissionSource, lock.locked)}`,
  );

  // One-time notice for a record migrated at load from a legacy mode this
  // runtime never had — the record now names what it actually ran.
  if (agent.permissionMigratedFrom !== undefined) {
    pendingNotices.push(
      `${agent.name}'s permission "${agent.permissionMigratedFrom}" was never a ${provider.displayName} setting: it always ran ${formatPermission(recordPermission)}, and its record now says so.`,
    );
  }

  // Write the per-agent token to its 0600 file BEFORE anything that could launch
  // the channel server (the sidecar daemon below, or the PTY). The channel server
  // reads the token from this file (ADR-055 follow-up) rather than from env/argv,
  // which is what lets Gemini authenticate (it strips `*TOKEN*` env) and keeps the
  // Codex token off world-readable argv. Idempotent with the mint buildEnv already
  // did — same token. Revoked (unlinked) on exit via markExited.
  writeAgentTokenFile(agent.id);

  // Provider sidecar daemon (Codex's `codex app-server`): pick a free loopback
  // port, start the daemon, and wait until it is listening BEFORE spawning the
  // PTY — the `codex --remote` TUI errors out immediately on a cold port (no
  // retry). The daemon is bound to this PTY's lifecycle and disposed on exit.
  let sidecar: Sidecar | undefined;
  if (provider.buildSidecar) {
    // Runs BEFORE chooseCodexEndpoint: its cx/ sweep only unlinks stale links,
    // it doesn't stop a daemon (ADR-131/132).
    // A daemon a previous server left running still holds this agent's thread,
    // and a new daemon can't load a held thread: stop it first (recorded pid,
    // guarded by its command line). No-op when there's no record.
    const reaped = await reapOrphanSidecar(agent.id);
    if (reaped === "survived" || reaped === "unverified") {
      const rec = readSidecarRecord(agent.id);
      pushSystemNotification(
        agent.id,
        `An old Codex daemon for ${agent.name} from a previous server ${reaped === "survived" ? "couldn't be stopped" : "couldn't be checked, so it wasn't stopped"}${rec ? ` (pid ${rec.pid})` : ""}. While it runs, the agent may not receive messages: stop it, then restart the agent.`,
      );
    }
    const buildSidecar = provider.buildSidecar.bind(provider);
    const isCodex = provider.name === "codex";
    // Loopback TCP: reachable by any local user, so for Codex it's only the
    // fallback, and the operator is told why.
    const useTcp = async (reason: string) => {
      resolved.sidecarEndpoint = `ws://127.0.0.1:${await pickFreePort()}`;
      if (isCodex) {
        console.warn(
          `[runtime] ${agent.name} (${agent.id.slice(0, 8)}): Codex daemon on loopback TCP: ${reason}`,
        );
        pushSystemNotification(agent.id, tcpFallbackNotice(agent.name, reason));
      }
    };
    const start = (spec: SidecarSpec, unixSocket?: string) =>
      startSidecarDaemon(
        binary,
        spec.args,
        resolved.sidecarEndpoint as string,
        {
          cwd,
          env,
          readyNeedle: spec.readyNeedle,
          readyTimeoutMs: spec.readyTimeoutMs,
          // A unix listener prints no banner. Ready = the socket codex made
          // is ours, private, and newer than this spawn, AND accepts. An
          // unsafe socket throws before anything connects to it.
          ...(unixSocket && {
            readyProbe: codexReadyProbe(unixSocket, spawnStartedAt),
          }),
        },
      );

    // Codex's daemon listens on an owner-only unix socket (audit V4), with a
    // fresh path per spawn so it can never meet an orphaned daemon. TCP only
    // for compatibility; a hostile state (squatted /tmp dir) refuses the spawn.
    const refuse = (reason: string): never => {
      console.error(
        `[runtime] ${agent.name} (${agent.id.slice(0, 8)}): Codex spawn REFUSED: ${reason}`,
      );
      pushSystemNotification(agent.id, refusedSpawnNotice(agent.name, reason));
      throw new Error(`Refusing to start ${agent.name}: ${reason}`);
    };
    const spawnStartedAt = Date.now();
    const choice = isCodex
      ? await chooseCodexEndpoint(agent.id, binary)
      : ({ kind: "tcp", reason: "" } as const);
    if (choice.kind === "refuse") refuse(choice.reason);
    if (choice.kind === "unix") resolved.sidecarEndpoint = choice.endpoint;
    else await useTcp(choice.reason);

    const spec = buildSidecar(resolved);
    if (spec) {
      try {
        try {
          sidecar = await start(
            spec,
            choice.kind === "unix" ? choice.socketPath : undefined,
          );
        } catch (err) {
          // The socket codex made didn't check out. Nothing connected to it
          // and the daemon is already disposed. That's a hostile state, so
          // refuse rather than hand the agent a TCP endpoint.
          if (err instanceof UnsafeCodexSocketError) refuse(err.message);
          // Unix was tried optimistically because the capability probe failed.
          // Only a DEFINITE "unsupported" now allows TCP (a compat reason);
          // anything else is a plain failed start, never a downgrade.
          const tcpReason = await tcpAfterFailedUnixStart(choice, binary);
          if (tcpReason) {
            await useTcp(tcpReason);
            const tcpSpec = buildSidecar(resolved);
            if (!tcpSpec) throw err;
            sidecar = await start(tcpSpec);
          } else {
            throw err;
          }
        }
        // Recorded on disk so a server that dies without disposing it can
        // reap it on the next start; forgotten once it has really exited.
        const daemon = sidecar;
        const pid = daemon.proc.pid;
        if (pid !== undefined) {
          recordSidecar(agent.id, {
            pid,
            endpoint: daemon.endpoint,
            startedAt: Date.now(),
          });
          daemon.proc.once("exit", () => forgetSidecar(agent.id, pid));
        }
      } catch (err) {
        // The daemon never came up — abort the spawn rather than launch a TUI
        // that will fail to connect. The agent record hasn't been inserted yet
        // (fresh) or stays exited (resume), so there's nothing to roll back.
        throw new Error(
          `Failed to start ${providerName} sidecar daemon: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    } else {
      resolved.sidecarEndpoint = undefined;
    }
  }

  // Shutdown began during one of the awaits above. Nothing below awaits until
  // the attachment is registered, so this is the last point where the spawn can
  // stop cleanly: a daemon it started is already in the sidecar registry, and
  // the shutdown's sweep reaps it.
  if (serverStopping) {
    void sidecar?.dispose();
    throw serverStoppingError();
  }

  let args: string[];
  try {
    args = provider.buildArgs(resolved);
  } catch (err) {
    // buildArgs threw after the daemon was already started — don't leak it.
    void sidecar?.dispose();
    throw err;
  }

  const logArgs = args.map(redactArgForLog);
  // Name the agent explicitly: since ADR-111 a not-resumable reattach runs
  // under a REGENERATED session id, so the argv alone no longer identifies
  // which agent a spawn belongs to (log readers and permission-mode-resume's
  // launchedPermission() attribute spawns by agent id).
  console.log(
    `[runtime] spawning: (agent ${agent.id}) ${binary} ${logArgs.join(" ")}` +
      (sidecar ? ` (sidecar ${sidecar.endpoint})` : ""),
  );

  // Pre-spawn setup under the same gate as the startup watcher — both are
  // halves of the auto-trust feature (prevent the dialog; else dismiss it).
  if (getSettings().autoTrust !== false && provider.prepareSpawn) {
    try {
      const prep = provider.prepareSpawn(resolved, env);
      if (prep.workdirTrust) resolved.workdirTrust = prep.workdirTrust;
    } catch (err) {
      // Best-effort by contract; the watcher is the fallback path.
      console.warn(
        `[runtime] prepareSpawn failed for ${resolved.agentName}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  onSpawnStarting(resolved.sessionId);

  const cols = params.cols ?? 120;
  const rows = params.rows ?? 40;
  let pty: IPty;
  try {
    pty = spawn(binary, args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env,
    });
  } catch (err) {
    // PTY spawn failed — don't leak the sidecar daemon we just started.
    void sidecar?.dispose();
    throw err;
  }

  // Opt-in input forensics (AUTONOMOS_PTY_INPUT_LOG): wrap write() BEFORE any
  // watcher or route can reach this PTY, so every byte is seen. No-op when off.
  instrumentPtyInput(pty, {
    sessionId: resolved.sessionId,
    label: resolved.name ?? resolved.sessionId.slice(0, 8),
  });

  // Startup screens the provider wants surfaced (e.g. Gemini's folder-trust
  // dialog) — independent of the Auto-Trust setting, because a dialog shows
  // up exactly when it's off. Observability only; nothing is typed.
  if (provider.startupNotices?.length) {
    const agentName = resolved.name ?? resolved.sessionId.slice(0, 8);
    const feed = createStartupNoticeScanner(provider.startupNotices, (msg) => {
      // Same staleness guard as the watcher below.
      if (live.get(resolved.sessionId)?.pty !== pty) return;
      console.warn(`[runtime] ${agentName}: ${msg}`);
      pushSystemNotification(resolved.sessionId, `${agentName}: ${msg}`);
      noteStartupNotice(resolved.sessionId, msg);
    });
    const subs: Array<{ dispose(): void }> = [];
    const stop = (): void => {
      clearTimeout(timer);
      for (const sub of subs.splice(0)) sub.dispose();
    };
    const timer = setTimeout(stop, STARTUP_NOTICE_WINDOW_MS);
    timer.unref();
    subs.push(
      pty.onData((chunk) => {
        if (feed(chunk)) stop();
      }),
      pty.onExit(stop),
    );
  }

  // OSC 9 notifications that mean something no hook reports (Antigravity
  // CLI's "needs tool confirmation", ADR-170): fed through the same ingest as
  // a hook event, for the life of the PTY.
  const osc9Events = provider.osc9Events;
  if (osc9Events?.length) {
    const feed = createOsc9Scanner((text) => {
      if (live.get(resolved.sessionId)?.pty !== pty) return;
      // Runs inside pty.onData: a throw here would escape the PTY callback
      // (crashing the server) and skip this chunk's scrollback append.
      try {
        noteAgyOsc9(resolved.sessionId, text);
        const match = osc9Events.find((o) => o.text === text);
        if (!match) return;
        ingestHookEvent(
          resolved.sessionId,
          { ...match.event } as HookEvent,
          getAgent(resolved.sessionId),
        );
      } catch (err) {
        console.warn(
          `[runtime] ${resolved.sessionId.slice(0, 8)} OSC 9 "${text.slice(0, 60)}" failed: ${err instanceof Error ? err.stack : String(err)}`,
        );
      }
    });
    const sub = pty.onData(feed);
    pty.onExit(() => sub.dispose());
  }
  // Antigravity CLI inbound's paste fallback types into this PTY (no-op for
  // any agent that has no agy inbound session).
  attachAgyPty(resolved.sessionId, pty);
  // Which agy may (re)bind this agent's conversation: the PTY's own.
  if (provider.conversationOf) {
    notePtyPid(resolved.sessionId, pty.pid);
    const pid = pty.pid;
    pty.onExit(() => {
      // Only this PTY's own pid: a respawn may already have recorded its own.
      if (ptyPidOf(resolved.sessionId) === pid)
        notePtyPid(resolved.sessionId, undefined);
    });
  }

  // The watcher's settle signal gates the prompt-delivery receipt windows —
  // they measure nothing meaningful while a startup dialog may still be
  // blocking the TUI. resolved.sessionId IS the agent id (pre-generated,
  // passed as --session-id), and noteStartupSettled no-ops for sessions that
  // are never tracked (promptless spawns) or not yet tracked — though the
  // latter can't happen: trackPromptDelivery below runs in this same
  // synchronous block, before any watcher timer can fire.
  const startupWatcherAttached =
    getSettings().autoTrust !== false && provider.attachStartupWatcher != null;
  // Read by the exit handler: a fast exit before this flips was a death AT a
  // startup dialog, not a broken session.
  let startupSettled = !startupWatcherAttached;
  if (startupWatcherAttached) {
    provider.attachStartupWatcher?.(pty, resolved, () => {
      // Staleness guard (mirrors the prompt-delivery write guard below): a
      // watcher has no PTY-exit listener, so one from a killed spawn can
      // outlive its PTY until its hard timeout — its terminal callback must
      // not settle the REPLACEMENT spawn's tracker while that spawn's dialogs
      // are still up. live is populated a few sync lines below, before any
      // watcher timer can fire, so the guard never misfires on our own spawn.
      if (live.get(resolved.sessionId)?.pty !== pty) return;
      startupSettled = true;
      noteStartupSettled(resolved.sessionId);
    });
  }

  // Persist the agent record: reattaching an existing record → markRunning;
  // a freshly-built record (fresh spawn, fork, OR external adopt) → insertAgent.
  //
  // `permission` is written on the reattach path too, because the PTY above
  // was launched with the resolved `permission` — which a caller may have set
  // explicitly to something other than what the record holds. Omitting it here
  // is what let a resume run one mode while its record advertised another, for
  // the life of the process. The record now follows the process.
  //
  // Record-driven respawns (restart-all, /attach, startup resume, the crash
  // net) pass NO permission (ADR-167), so they resolve to the record's own
  // setting and this write is a no-op for them — they cannot re-level it.
  const persisted =
    resolution === "reattach"
      ? markRunning(agent.id, {
          provider: providerName,
          providerSessionId,
          startedAt: Date.now(),
          permission,
          permissionSource,
          // The migration notice is queued above; it's said once.
          permissionMigratedFrom: undefined,
          // The thread the PTY actually runs: unchanged on a normal resume,
          // CLEARED when the thread pre-flight found nothing saved — so the next
          // restart doesn't retry a thread that can never resume.
          providerThreadId: resolved.providerThreadId,
          // Written on reattach for the same reason as permissionMode: the PTY
          // was launched with the resolved preset, so the record must follow.
          // Record-driven respawns pass the record's own value → no-op.
          envPreset,
        })
      : insertAgent(agent);
  if (!persisted) {
    // The agent record was deleted concurrently (resume path) between
    // getAgent() and here — tear down the PTY and daemon we just started so
    // neither is orphaned, then surface the race rather than crashing on a
    // non-null assertion.
    void sidecar?.dispose();
    void stopAgentPty(agent.id, pty);
    throw new Error(
      `Agent record ${agent.id} vanished before it could be marked running`,
    );
  }
  // Counted HERE — where a PTY actually started, fresh or reattached — not in
  // markRunning, which a fresh spawn never calls and the crash net also uses
  // for an identity-only reset.
  observeStart(persisted.id);

  // The spawn succeeded and the record is written — now the queued notices are
  // true statements about what happened.
  for (const notice of pendingNotices) {
    pushSystemNotification(persisted.id, notice);
  }

  const managed: ManagedAttachment = {
    agentId: persisted.id,
    pty,
    outputBuffer: [],
    outputSize: 0,
    sidecar: sidecar && {
      endpoint: sidecar.endpoint,
      dispose: () => sidecar?.dispose(),
      pid: sidecar.proc.pid,
    },
  };
  live.set(persisted.id, managed);
  // OOM containment (Linux): the agent's processes are the kernel's first
  // pick, and with a delegated unit they live in the agent's own cgroup.
  // Best-effort and never throws. The daemon is the server's child, not the
  // PTY's, and runs the agent's commands: it's the agent's too.
  oomGuard.attach(persisted.id, pty.pid, { leader: true });
  if (sidecar) {
    oomGuard.attach(persisted.id, sidecar.proc.pid, { essential: true });
  }

  // Codex agents have no hook relay — drive their dashboard status from the
  // app-server daemon's event stream instead (busy/idle). Eager from spawn so
  // status is live before any inbound traffic. Only providers with a sidecar
  // daemon (Codex) have an endpoint; disposed alongside the daemon at kill.
  // Status is cosmetic and must NEVER jeopardize the spawn — guard the call.
  if (sidecar) {
    try {
      startCodexStatusWatch(persisted.id, sidecar.endpoint);
    } catch (err) {
      console.warn(
        `[runtime] ${persisted.id.slice(0, 8)} failed to start status watch:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  // OUTBOUND (send + org tools) rides a channel-server MCP subprocess that dials
  // the gateway. If that launch/connect fails (bad node/script path, esp. in a
  // bundled build; or the ws+unix dial failing — ADR-055 PR B) the agent
  // silently has no outbound while still receiving inbound. Verify it actually
  // registered; warn if not.
  //
  // Hoisted out of the `if (sidecar)` block above (ADR-055 PR B): the Codex-only
  // scoping was an accident of nesting, not intent. EVERY agent with a channel
  // server dials the gateway and can hit this failure — a Claude agent whose
  // channel server never comes up is just as silently outbound-dead as a Codex
  // one, and now that the dial is over a Unix socket the failure surface is
  // wider. Gate purely on injectChannelServer.
  if (resolved.injectChannelServer) {
    scheduleChannelServerCheck(persisted.id, persisted.name, pty);
  }

  // Delivery receipt: a starting prompt travels only as a CLI arg, and a
  // startup-dialog race can silently drop it (agent sits at an empty input
  // forever). Track spawn → SessionStart → UserPromptSubmit via the hook
  // stream and re-deliver via PTY paste if the receipt never arrives.
  //
  // Only for providers with a hook relay — see supportsPromptDeliveryReceipt.
  //
  // Nothing is lost by skipping Codex: its re-delivery fallback needs a
  // SessionStart to reach the `awaiting_prompt_submit` phase, so it was never
  // reachable — the tracker was a detector with a 100% false-positive rate and
  // zero true-positive capability.
  //
  // But be clear about the gap this leaves: CODEX SPAWN-WITH-PROMPT NOW HAS NO
  // DELIVERY DETECTOR AT ALL. If the `--remote` TUI fails to attach, the
  // positional prompt is gone, and the daemon reports the thread as idle — so a
  // Codex agent that never started its task looks exactly like one that
  // finished it, and the spawner waits forever. A daemon-side receipt is
  // cheap (statusLoop already polls thread/read: "spawned with a prompt and the
  // thread never left idle within Ns") and is tracked as follow-up work, NOT
  // handled here. The inbound queue-wait warning does not cover this case.
  if (params.prompt && supportsPromptDeliveryReceipt(provider.capabilities)) {
    trackPromptDelivery(
      persisted.id,
      `${persisted.name} (${persisted.id.slice(0, 8)})`,
      params.prompt,
      {
        write: (data) => {
          // Refuse writes once this PTY is no longer the canonical attachment
          // (exited or replaced) — never paste into the wrong process.
          if (live.get(persisted.id)?.pty !== pty) return false;
          try {
            withPtyInputSource("prompt-delivery", () => pty.write(data));
            return true;
          } catch (err) {
            // A throw on a still-canonical PTY is anomalous (vs the expected
            // stale-attachment case above) — keep the two distinguishable.
            console.warn(
              `[runtime] ${persisted.id.slice(0, 8)} prompt re-delivery write threw:`,
              err instanceof Error ? err.message : err,
            );
            return false;
          }
        },
        notify: (message) => pushSystemNotification(persisted.id, message),
        retract: (notificationId) =>
          retractSystemNotification(persisted.id, notificationId),
      },
    );
    // No startup watcher (auto-trust off, or a provider without one): there
    // are no dialogs to wait out — the receipt windows may start now. With a
    // watcher, its terminal callback above delivers this signal instead.
    if (!startupWatcherAttached) {
      noteStartupSettled(persisted.id);
    }
  }

  // Emit the appropriate event. Adopt emits `agent.created` alongside fresh/fork
  // — the dashboard has never seen this record before, so it must be added, not
  // patched as a reattachment of something already on screen.
  if (resolution === "reattach") {
    emitAgentDelta({
      type: "agent.attached",
      id: persisted.id,
      // Full record: a resume can change permissionMode/envPreset/
      // providerSessionId — a field-list would silently drop one. The dashboard
      // applies this WHOLESALE (agentsSocket: agents.set), so it must carry the
      // derived pendingHandoffCount too, else a reattach blanks the badge of a
      // manual-queue agent with a pending queue until the next reconcile (nox).
      agent: enrichAgent(persisted),
      provider: providerName,
      providerSessionId,
      version: persisted.version,
    });
  } else {
    emitAgentDelta({
      type: "agent.created",
      agent: enrichAgent(persisted),
    });
  }

  // PTY data → output buffer (used by terminal WS streaming)
  pty.onData((data: string) => appendToOutputBuffer(managed, data));

  const spawnedAt = Date.now();
  // Whether this spawn attempted a resume that ARMS the onExit DESTRUCTIVE net
  // below. Only a pre-flight-gated resume arms it (ADR-100): Claude Code's
  // `--resume <sessionId>` once its hasResumableSession pre-flight passed.
  // Codex's `codex resume <threadId>` deliberately does NOT arm it — with no
  // pre-flight to prove the thread is the culprit, a Codex resume-crash retains
  // its thread as crash-but-resumable rather than having it cleared. Reads the
  // POST-pre-flight value: if the resume check above already cleared
  // resumeSessionId, no resume was attempted and the net won't fire. See
  // resumeSafetyNetArmed for why arming is gated on a pre-flight hook.
  // An adopt never arms the net (see resumeSafetyNetArmed for why) — a resume
  // can still fail after a passing pre-flight: the session may be open in the
  // user's terminal, or the JSONL truncated or version-mismatched.
  //
  // Read the PERSISTED flag, not just this spawn's `resolution`. After the
  // adopting spawn an adopted record reaches this code as a "reattach", and
  // gating on `resolution` alone would re-arm the net on the very next resume —
  // reintroducing the failure one retry later.
  const isAdoptedRecord = resolution === "adopt" || !!persisted.adoptedExternal;
  const attemptedResume = resumeSafetyNetArmed({
    resumeSessionId: resolved.resumeSessionId,
    providerThreadId: resolved.providerThreadId,
    hasResumeHook: !!provider.hasResumableSession,
    isAdopt: isAdoptedRecord,
  });

  pty.onExit(({ exitCode, signal }) => {
    const lifetime = Date.now() - spawnedAt;

    // The visible TUI (this PTY) and its sidecar daemon are SEPARATE processes —
    // the daemon does not die when the PTY does. Dispose it here unconditionally
    // (idempotent): whether this is the canonical attachment or a stale handler
    // from a replaced PTY, this closure's daemon is now orphaned and must go.
    void sidecar?.dispose();

    // Guard against stale onExit handlers firing after the same agent.id has
    // been respawned. node-pty's onExit is async, so during restartAllAttachments
    // (kill → spawn) the killed PTY's onExit can fire AFTER the new attachment
    // is registered. Without this check, the stale handler would mark the
    // freshly-spawned agent as exited and drop its live entry. Comparing the
    // captured `pty` reference to the currently-registered attachment lets us
    // no-op cleanly when our PTY is no longer the canonical one.
    //
    // Resource-disposal note: nothing else in this closure needs explicit
    // cleanup on the stale-handler branch. The captured outputBuffer lives on
    // the dropped ManagedAttachment which is GC'd once it leaves the live map;
    // node-pty owns the underlying file descriptors and releases them when the
    // PTY actually exits (which is what triggered this handler). If a future
    // change adds captured streams/timers/listeners to the spawn closure, they
    // must be disposed here BEFORE the early return.
    if (live.get(persisted.id)?.pty !== pty) {
      return;
    }
    // After the stale guard: an old PTY exiting late must not overwrite the
    // current process's exit code.
    observeExitCode(persisted.id, exitCode);
    // Past the stale guard, a SIGKILL was NOT sent by the server (its kills
    // drop the agent from `live` first): ask whether it was an OOM kill.
    const oomVerdict = oomGuard.exitVerdict(persisted.id, signal, exitCode);
    if (!shuttingDown) oomGuard.release(persisted.id);

    cancelPromptTracking(persisted.id);
    cancelChannelServerCheck(persisted.id);

    if (lifetime < 5_000 && exitCode !== 0) {
      // A thread-carrying resume (Codex) that dies immediately is usually
      // environmental/upstream, NOT a bad argv (ADR-100) — and its thread is
      // retained (resumable), so don't mis-attribute it to a bad flag.
      const wasThreadResume = !!resolved.providerThreadId;
      console.error(
        `[runtime] ${persisted.id.slice(0, 8)} died immediately (${lifetime}ms), code=${exitCode}` +
          (wasThreadResume
            ? ` — thread-resume crash; thread retained (resumable), likely environmental not a bad flag. Args: ${logArgs.join(" ")}`
            : ` — last output: ${exitOutputTail(managed.outputBuffer) || "(none)"}. Args: ${logArgs.join(" ")}`),
      );
    } else if (exitCode !== 0 || signal) {
      console.warn(
        `[runtime] ${persisted.id.slice(0, 8)} exited: code=${exitCode} signal=${signal ?? "none"} lifetime=${lifetime}ms`,
      );
    }

    // Resume-failure safety net (ADR-049, narrowed by ADR-100, and since the
    // home-directory finding: an existing session is NEVER replaced). A
    // pre-flight-gated resume that died fast is retried with the SAME session
    // (bounded); after that the agent is left stopped, session untouched, with
    // a notice. It used to regenerate providerSessionId and start fresh, which
    // threw away good conversations: the usual fast death is the start-up
    // (e.g. a trust dialog CC reset to "No, exit" under our keys), not the
    // session. A session that is truly gone never gets here: the pre-flight
    // already starts those fresh before spawning (ADR-111).
    if (lifetime >= RESUME_SURVIVAL_MS) resumeRetries.delete(persisted.id);
    const failure = resumeFailureAction({
      attemptedResume,
      lifetimeMs: lifetime,
      exitCode,
      shuttingDown,
      startupSettled,
      retriesSoFar: resumeRetries.get(persisted.id) ?? 0,
    });
    if (failure.kind === "retry") {
      resumeRetries.set(persisted.id, failure.attempt);
      live.delete(persisted.id);
      disposeCodexControl(persisted.id);
      // agy's queue waits for the retry: its senders were told "not yet
      // delivered, don't re-send", so dropping it here would lose them. A
      // retry that gives up ends in the exit path below, which disposes.
      suspendAgyInbound(persisted.id);
      console.warn(
        `[runtime] ${persisted.id.slice(0, 8)} exited ${lifetime}ms into a resume` +
          (failure.cause === "startup-dialog"
            ? " while a startup dialog was still on screen"
            : "") +
          ` — its session is intact; retrying the same resume in ${failure.delayMs}ms (${failure.attempt}/${resumeRetryBackoffMs.length})`,
      );
      const t = retryScheduler.schedule(() => {
        resumeRetryTimers.delete(persisted.id);
        // Only if the agent is still meant to be running and nothing else
        // (a kill, a delete) has taken it over meanwhile. A newer spawn
        // (a restart) cancels this timer outright: see onSpawnStarting.
        const record = getAgent(persisted.id);
        if (
          shuttingDown ||
          !record ||
          record.status !== "running" ||
          live.has(persisted.id)
        ) {
          // Someone else took over (a kill, a delete, a restart): this retry
          // run is over, so its count must not shorten the next one or leak.
          resumeRetries.delete(persisted.id);
          return;
        }
        resumeRetrySpawning.add(persisted.id);
        void respawnAgent(record)
          .finally(() => resumeRetrySpawning.delete(persisted.id))
          .catch((err) => {
            const updated = markCrashedUnlessLive(
              persisted.id,
              "resume retry after a fast exit",
            );
            // The suspended agy queue has no process coming: settle it.
            if (!live.has(persisted.id))
              disposeAgyInbound(persisted.id, "its restart failed");
            if (updated)
              emitAgentDelta({
                type: "agent.exited",
                id: persisted.id,
                exitReason: "crashed",
                version: updated.version,
              });
            console.error(
              `[runtime] ${persisted.id.slice(0, 8)} resume retry failed to spawn:`,
              err instanceof Error ? err.message : err,
            );
          });
      }, failure.delayMs);
      resumeRetryTimers.set(persisted.id, t);
      return;
    }
    if (failure.kind === "give-up") {
      resumeRetries.delete(persisted.id);
      console.warn(
        `[runtime] ${persisted.id.slice(0, 8)} resume failed ${resumeRetryBackoffMs.length + 1} times (${failure.cause}) — leaving it stopped, session kept`,
      );
      // Existence-guarded: the record may have been deleted meanwhile.
      if (getAgent(persisted.id)) {
        pushSystemNotification(
          persisted.id,
          resumeGaveUpNotice(
            persisted.name,
            provider.displayName,
            failure.cause,
          ),
        );
      }
      // Falls through: marked crashed below, with providerSessionId intact.
    }

    if (!shuttingDown) {
      const reason: "self_exited" | "crashed" =
        exitCode === 0 && !signal ? "self_exited" : "crashed";
      // An adopt that dies shortly after spawn almost always means the resume
      // itself failed. Because the safety net is deliberately NOT armed for
      // adopts, this notification is the ONLY signal the user gets — so it must
      // not be narrower than the failure it covers:
      //   - Not gated on `crashed`. A CC failure path that prints an error and
      //     exits 0 yields `self_exited`; gating on `crashed` would leave those
      //     entirely silent (a normal-looking ended agent with an empty pane).
      //   - Window is generous, not 5s. CC's boot isn't instant, and a resume
      //     that surfaces an error and lingers exits well past a tight bound.
      // The record keeps its external session id, so retrying resume reattaches
      // THIS record rather than adopting a duplicate.
      // Existence-guarded like the resume-crash push above: deleting a
      // just-adopted agent inside this 60s window would otherwise re-create
      // its just-reclaimed notifications entry under a deleted id.
      if (isAdoptedRecord && lifetime < 60_000 && getAgent(persisted.id)) {
        pushSystemNotification(
          persisted.id,
          exitCode === 0
            ? `The external ${provider.displayName} session ${providerSessionId.slice(0, 8)} ended right after resuming — if the pane looks empty, the session may still be open in another terminal. Close it there and resume again.`
            : `Couldn't resume the external ${provider.displayName} session ${providerSessionId.slice(0, 8)} — it may still be open in another terminal. Close it there and resume again.`,
        );
      }
      // A crashed agent that still carries a providerThreadId (Codex) keeps its
      // conversation (ADR-100) — surface it ACTIVELY, not only via the passive
      // agent.exited delta below. Without this an environmental crash, and worse
      // a corrupt-thread re-crash, reached the notification feed with no
      // actionable signal (silent-failure review). markExited retains the thread,
      // so reading it before/after is equivalent; existence-guarded like the
      // adopt push above. Codex is never adopted, so this never double-notifies.
      const stillPresent = getAgent(persisted.id);
      const retainNotice = retainedThreadCrashNotice({
        reason,
        hasProviderThread: !!stillPresent?.providerThreadId,
        agentName: persisted.name,
        providerDisplayName: provider.displayName,
      });
      if (oomVerdict && stillPresent) {
        // One notice that says what happened (it replaces the generic
        // retained-thread one: the resume below says what comes next).
        pushSystemNotification(
          persisted.id,
          oomExitNotice(
            persisted.name,
            oomVerdict,
            oomAutoResumeAllowed(persisted.id),
          ),
        );
      } else if (retainNotice && stillPresent) {
        pushSystemNotification(persisted.id, retainNotice);
      }
      const updated = markExited(persisted.id, reason);
      if (oomVerdict && oomVerdict !== "oom-then-exited" && stillPresent) {
        scheduleOomResume(persisted.id);
      }
      live.delete(persisted.id);
      // Tear down the Codex / agy inbound controllers (no-op for other providers).
      disposeInboundControl(persisted.id);
      if (updated) {
        emitAgentDelta({
          type: "agent.exited",
          id: persisted.id,
          exitReason: reason,
          version: updated.version,
        });
      } else {
        console.warn(
          `[runtime] PTY for ${persisted.id} exited (${reason}) but agent missing from store — possibly deleted concurrently`,
        );
      }
    }
    // When shuttingDown is true, keep agent in store as "running" so it
    // auto-resumes on next server boot.
  });

  return { agent: persisted, managed };
}

// ── Kill / remove ──────────────────────────────────────────────────

/** Kill the PTY for an agent but keep the Agent record (status: exited).
 *  `reason` defaults to "user_killed" (operator-initiated kill); `self_exit`
 *  passes "self_exited" so the record is preserved AND labelled honestly —
 *  keeping it (not hard-deleting) is what makes the agent resumable. */
export function killAttachment(
  agentId: UUID,
  reason: ExitReason = "user_killed",
): boolean {
  const managed = live.get(agentId);
  if (!managed) {
    // A crashed agent waiting for its automatic OOM resume: the kill wins.
    cancelOomResume(agentId);
    // Mid-restart the agent is out of `live` while its old process exits. A
    // kill then must WIN, not 409 and be undone by the respawn: record it and
    // mark the agent stopped now; restartAgent sees it and doesn't respawn.
    if (restartingAgents.has(agentId)) {
      killedDuringRestart.add(agentId);
      const updated = markExited(agentId, reason);
      if (updated) {
        emitAgentDelta({
          type: "agent.exited",
          id: agentId,
          exitReason: reason,
          version: updated.version,
        });
      }
      return true;
    }
    return false;
  }
  void stopAgentPty(agentId, managed.pty);
  // Sidecar daemon is a separate process — kill it alongside the PTY.
  void managed.sidecar?.dispose();
  cancelOomResume(agentId);
  oomGuard.release(agentId);
  disposeInboundControl(agentId);
  // Mark exited synchronously rather than waiting for onExit to fire — gives
  // the API a deterministic post-condition for the user-killed case.
  cancelPromptTracking(agentId);
  cancelChannelServerCheck(agentId);
  const updated = markExited(agentId, reason);
  live.delete(agentId);
  if (updated) {
    emitAgentDelta({
      type: "agent.exited",
      id: agentId,
      exitReason: reason,
      version: updated.version,
    });
  }
  return true;
}

/** Hard-delete an agent. Kills PTY if running, then removes the record from
 *  disk. Caller is responsible for handling children (reassign or orphan). */
export function deleteAgent(agentId: UUID): boolean {
  cancelOomResume(agentId);
  lastOomResume.delete(agentId);
  oomGuard.release(agentId);
  const wasLive = live.has(agentId);
  if (wasLive) {
    const managed = live.get(agentId)!;
    void stopAgentPty(agentId, managed.pty);
    void managed.sidecar?.dispose();
    live.delete(agentId);
  }
  disposeInboundControl(agentId);
  cancelPromptTracking(agentId);
  cancelChannelServerCheck(agentId);
  const removed = deleteAgentRaw(agentId);
  if (removed) {
    // deleteAgentRaw revoked the token at the store chokepoint; reclaim the
    // hook state here (the store can't — routes/hooks would be a layering
    // inversion). Without this, GET /api/hooks keeps returning ids no store
    // lookup can resolve. KILL deliberately keeps both — the record survives,
    // and the history is part of it.
    clearAgentState(agentId);
    clearNotifications(agentId);
    emitAgentDelta({ type: "agent.deleted", id: agentId });
  }
  return removed || wasLive;
}

// ── Shutdown / restart ─────────────────────────────────────────────

/**
 * Kill all PTY processes without marking the Agent records exited.
 * Used during server shutdown so agents auto-resume on next boot.
 *
 * Disposes each agent's sidecar daemon but does not wait for it: the caller
 * must await stopAllSidecars() before exiting the process.
 */
export function shutdownAllAttachments(): void {
  serverStopping = true;
  shuttingDown = true;
  cancelAllPromptTracking();
  cancelAllChannelServerChecks();
  for (const [agentId, managed] of live) {
    void stopAgentPty(agentId, managed.pty);
    // Dispose the Codex control client HERE, on the shutdown PATH, rather than
    // leaving it to process exit. Its queue may hold inbound that the sender was
    // told would be retried automatically (ADR-064) — a promise this shutdown is
    // about to break — and dispose() is what LOGS that. (It also
    // pushes a notification, but that lands in an in-memory store this process
    // is about to destroy — the durable half is the rotating log, which uses a
    // synchronous write. Do not read the notification as an operator signal on
    // this path.) At process exit there is no hook where even the log could
    // fire, so a restart mid-queue dropped the buffer in total silence.
    //
    // Ordering: the PTY's own onExit handler also disposes, but kill() only
    // signals and onExit is async, so it cannot preempt this call in a
    // SYNCHRONOUS loop. Do not introduce an `await` here without revisiting.
    // (`live.clear()` below is unrelated — the queue lives in codexControl's
    // own registry, not in `live`.)
    try {
      disposeInboundControl(agentId);
      void managed.sidecar?.dispose();
    } catch (err) {
      // A throw here would skip every REMAINING agent's teardown and — since
      // the signal handler that calls this has no catch — removePidFile,
      // removeControlSocket and process.exit too, leaving a stale pid file and
      // socket that make the next boot's bind fail.
      console.warn(
        `[runtime] teardown for ${agentId.slice(0, 8)} threw during shutdown:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  live.clear();
}

/** Re-spawn an existing agent's PTY (resume). Pulls template/system prompt
 *  from the persisted Agent record so the resumed PTY matches the original
 *  configuration. */
async function respawnAgent(
  a: Agent,
  opts: { fromRestart?: boolean } = {},
): Promise<void> {
  const tmpl = a.template ? getTemplate(a.template) : null;
  // A record-driven respawn is server-internal by definition (agents reach no
  // restart/attach route), so it never runs as the agent whose request
  // happened to arm its timer (ADR-169).
  await runAsServer(() =>
    spawnAgent({
      fromRestart: opts.fromRestart,
      workingDirectory: a.workingDirectory,
      resumeAgentId: a.id,
      name: a.name,
      // NO permission (ADR-167/168): a reattach resolves to the record spawnAgent
      // re-reads itself. Passing the record's value back made it an EXPLICIT
      // request, which overwrote the record's provenance (`permissionSource`)
      // with "explicit" on every restart — the guard matrix caught it.
      appendSystemPrompt: tmpl?.systemPrompt,
      template: a.template,
      managerId: a.managerId,
      project: a.project,
      provider: a.provider,
      // Re-apply the record's env preset so a model override survives a restart /
      // crash-net respawn (ADR-067).
      envPreset: a.envPreset,
    }),
  );
}

/** Agents with a single-agent restart in flight (see restartAgent). */
const restartingAgents = new Set<UUID>();
/** Agents killed while their restart waited (see killAttachment). */
const killedDuringRestart = new Set<UUID>();

/**
 * Restart ONE agent: stop its process (and sidecar daemon), WAIT for both to
 * exit, then respawn it from its own record — the same resume path restart-all
 * and boot use, so a Codex agent comes back in its thread and a Claude Code
 * agent in its session.
 *
 * Server-side on purpose. The dashboard used to compose kill → attach, but
 * killAttachment only SIGNALS the old process, so the attach could respawn
 * while it still ran: two Codex daemons appending to one thread, or a
 * `--resume` of a JSONL the old CLI was still writing. And every failure of
 * that two-call dance was console-only in the UI — Restart "did nothing".
 * Here each failure is a typed status the caller can show, and a respawn that
 * fails leaves the agent visibly stopped (crashed), never a "running" zombie.
 */
export async function restartAgent(agentId: UUID): Promise<Agent> {
  assertControlPlaneReady();
  if (serverStopping) throw serverStoppingError();
  if (restartInFlight) {
    throw new SpawnError(
      "RESTART_IN_PROGRESS",
      409,
      "A restart of all agents is in progress — try again when it finishes.",
    );
  }
  const record = getAgent(agentId);
  if (!record) {
    throw new SpawnError("AGENT_NOT_FOUND", 404, `Agent ${agentId} not found`);
  }
  if (restartingAgents.has(agentId)) {
    throw new SpawnError(
      "RESTART_IN_PROGRESS",
      409,
      `${record.name} is already restarting.`,
    );
  }
  restartingAgents.add(agentId);
  let restarted = false;
  try {
    const managed = live.get(agentId);
    if (managed) {
      cancelPromptTracking(agentId);
      cancelChannelServerCheck(agentId);
      // Keep queued Codex inbound for the respawned agent instead of dropping
      // it (ADR-064: never drop); the respawn re-points the controller. Every
      // exit below that doesn't end with the agent running disposes it.
      suspendCodexControl(agentId);
      suspendAgyInbound(agentId);
      // Out of `live` BEFORE the exit fires, so the old PTY's onExit takes the
      // stale-attachment return and doesn't mark the record exited mid-restart
      // (the restart-all pattern).
      live.delete(agentId);
      const exits = [stopAgentPty(agentId, managed.pty)];
      if (managed.sidecar) exits.push(managed.sidecar.dispose());
      if (!(await awaitSidecarExits(exits))) {
        console.warn(
          `[runtime] restart ${record.name} (${agentId.slice(0, 8)}): old process still alive after SIGKILL — respawning anyway`,
        );
        // The case this restart exists to prevent (two processes on one
        // conversation) — the operator must see it, not just the log.
        pushSystemNotification(
          agentId,
          `${record.name}: its old process was still running after the restart tried to stop it; the new one started anyway. Check for a leftover ${record.provider} process.`,
        );
      }
    }
    if (killedDuringRestart.has(agentId)) {
      throw new SpawnError(
        "RESTART_IN_PROGRESS",
        409,
        `${record.name} was stopped while it restarted, so it wasn't started again.`,
      );
    }
    if (serverStopping) throw serverStoppingError();
    const current = getAgent(agentId);
    if (!current) {
      throw new SpawnError(
        "AGENT_NOT_FOUND",
        404,
        `${record.name} was deleted while restarting`,
      );
    }
    try {
      await respawnAgent(current, { fromRestart: true });
    } catch (err) {
      // The server began stopping mid-respawn: leave the record "running" so
      // the next boot resumes it (restart-all does the same) — not crashed.
      if (
        serverStopping ||
        (err instanceof SpawnError && err.code === "SERVER_STOPPING")
      ) {
        throw err;
      }
      // A kill landed mid-respawn AND the respawn then failed: the operator's
      // kill is the outcome (already recorded as user_killed) — don't
      // overwrite it with "crashed" or claim the restart failed (nox, #433).
      if (killedDuringRestart.has(agentId)) {
        throw new SpawnError(
          "RESTART_IN_PROGRESS",
          409,
          `${record.name} was stopped while it restarted, so it wasn't started again.`,
        );
      }
      // Same zombie guard as restart-all: the old onExit didn't mark it exited.
      // Only when it really ended up stopped do we SAY so, where it persists
      // (the toast fades) — typed SpawnError or not (a vanished working
      // directory is a typed 400). If something else attached it meanwhile,
      // it's running and "it is stopped" would be false.
      const updated = markCrashedUnlessLive(agentId, "restart");
      if (updated) {
        const reason = err instanceof Error ? err.message : String(err);
        pushSystemNotification(
          agentId,
          `Restart of ${record.name} failed — it is stopped: ${reason}`,
        );
        emitAgentDelta({
          type: "agent.exited",
          id: agentId,
          exitReason: "crashed",
          version: updated.version,
        });
      }
      throw err;
    }
    // A kill can also land DURING the respawn (spawnAgent awaits — e.g. a Codex
    // daemon booting — before the agent re-enters `live`); the respawn's
    // markRunning would then undo it. Re-check now that the new process IS in
    // `live`, and stop it through the normal kill path: the kill always wins.
    if (killedDuringRestart.has(agentId)) {
      killAttachment(agentId, "user_killed");
      throw new SpawnError(
        "RESTART_IN_PROGRESS",
        409,
        `${record.name} was stopped while it restarted, so it wasn't started again.`,
      );
    }
    console.info(
      `[runtime] restarted ${record.name} (${agentId.slice(0, 8)}) [${record.provider}]`,
    );
    restarted = true;
    return getAgent(agentId) ?? current;
  } finally {
    // Not running after all (killed, deleted, respawn failed, server
    // stopping): the kept queue has nowhere to go — drop it WITH the notice.
    if (!restarted) disposeInboundControl(agentId);
    restartingAgents.delete(agentId);
    killedDuringRestart.delete(agentId);
  }
}

/** How long a resumed PTY must stay alive before boot logs it as resumed. */
const RESUME_SURVIVAL_MS = 5_000;

/** A resume that dies this fast is retried with the SAME session, this many
 *  times, after these delays (index = retries already spent). */
export const RESUME_RETRY_BACKOFF_MS: readonly number[] = [2_000, 5_000];
let resumeRetryBackoffMs: readonly number[] = RESUME_RETRY_BACKOFF_MS;
/** Test hook: shorter retry delays (same count semantics). */
export function _setResumeRetryBackoffForTesting(
  ms: readonly number[] | null,
): void {
  resumeRetryBackoffMs = ms ?? RESUME_RETRY_BACKOFF_MS;
}
const resumeRetries = new Map<string, number>();
/** The pending retry timer per agent, so any newer spawn can cancel it. */
const resumeRetryTimers = new Map<string, unknown>();

/** How a resume retry is scheduled. Real timers in production; a test drives
 *  retries explicitly so it never races the clock. */
export interface ResumeRetryScheduler {
  schedule(fire: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}
const realRetryScheduler: ResumeRetryScheduler = {
  schedule: (fire, delayMs) => {
    const t = setTimeout(fire, delayMs);
    t.unref?.();
    return t;
  },
  cancel: (handle) => clearTimeout(handle as NodeJS.Timeout),
};
let retryScheduler: ResumeRetryScheduler = realRetryScheduler;
/** Test hook: what retry state an agent still holds (should be none once a
 *  retry run is over, e.g. after a kill or delete). */
export function _resumeRetryStateForTesting(agentId: string): {
  count: number | undefined;
  pending: boolean;
} {
  return {
    count: resumeRetries.get(agentId),
    pending: resumeRetryTimers.has(agentId),
  };
}

/** Test hook: take over retry scheduling (null restores real timers). */
export function _setResumeRetrySchedulerForTesting(
  s: ResumeRetryScheduler | null,
): void {
  retryScheduler = s ?? realRetryScheduler;
}
/** Agents whose spawn right now IS a retry (keeps the count) rather than a
 *  human start (restart/attach, which begins a fresh retry run). */
const resumeRetrySpawning = new Set<string>();

/** A spawn is starting for this agent: a pending retry is now stale, and a
 *  spawn that isn't the retry itself starts a fresh retry run. */
function onSpawnStarting(agentId: string): void {
  const pending = resumeRetryTimers.get(agentId);
  if (pending) {
    retryScheduler.cancel(pending);
    resumeRetryTimers.delete(agentId);
  }
  if (!resumeRetrySpawning.has(agentId)) resumeRetries.delete(agentId);
}

export type ResumeFailureCause = "startup-dialog" | "resume";
export type ResumeFailureAction =
  | { kind: "none" }
  | {
      kind: "retry";
      attempt: number;
      delayMs: number;
      cause: ResumeFailureCause;
    }
  | { kind: "give-up"; cause: ResumeFailureCause };

/**
 * What to do when a spawn exits. Only a pre-flight-gated resume (the session
 * PROVABLY exists on disk) that died fast and non-zero is a resume failure.
 * There is deliberately no "start fresh" outcome: an existing session is
 * never thrown away. A fast death is far more often the start-up than the
 * session (e.g. a trust dialog answered "No, exit" because CC reset its
 * selection under our keys); a session that is truly gone is caught by the
 * pre-flight, which starts fresh BEFORE spawning (ADR-111). Pure, for tests.
 */
export function resumeFailureAction(input: {
  attemptedResume: boolean;
  lifetimeMs: number;
  exitCode: number;
  shuttingDown: boolean;
  /** The startup watcher had reported its dialogs out of the way. */
  startupSettled: boolean;
  retriesSoFar: number;
}): ResumeFailureAction {
  if (
    input.shuttingDown ||
    !input.attemptedResume ||
    input.lifetimeMs >= RESUME_SURVIVAL_MS ||
    input.exitCode === 0
  ) {
    return { kind: "none" };
  }
  const cause: ResumeFailureCause = input.startupSettled
    ? "resume"
    : "startup-dialog";
  if (input.retriesSoFar < resumeRetryBackoffMs.length) {
    return {
      kind: "retry",
      attempt: input.retriesSoFar + 1,
      delayMs: resumeRetryBackoffMs[input.retriesSoFar],
      cause,
    };
  }
  return { kind: "give-up", cause };
}

/** The operator's notice when the retries are spent. */
export function resumeGaveUpNotice(
  agentName: string,
  providerDisplayName: string,
  cause: ResumeFailureCause,
): string {
  const why =
    cause === "startup-dialog"
      ? `${providerDisplayName} closed while a startup dialog was still on screen`
      : `${providerDisplayName} closed right after starting`;
  return `Couldn't resume ${agentName}: ${why}, ${resumeRetryBackoffMs.length + 1} times. Its session is intact and was not replaced. Restart the agent to try again.`;
}

/** Log ✓ only once the resumed agent has actually stayed up, ✗ if it died.
 *  Unref'd so it never holds the process open. */
function confirmResumeSurvived(a: Agent): void {
  // Pin the PTY INSTANCE: a crash-net respawn inside the window would put a
  // DIFFERENT live PTY under the same id, which is not "this resume survived".
  const pty = live.get(a.id)?.pty;
  const t = setTimeout(() => {
    const alive =
      pty !== undefined &&
      live.get(a.id)?.pty === pty &&
      getAgent(a.id)?.status === "running";
    if (alive) {
      console.log(`  ✓ ${a.name} (${a.id.slice(0, 8)}...) resumed`);
    } else {
      console.warn(
        `  ✗ ${a.name} (${a.id.slice(0, 8)}...) exited within ${RESUME_SURVIVAL_MS / 1000}s of resume — see the [runtime] line above`,
      );
    }
  }, RESUME_SURVIVAL_MS);
  t.unref?.();
}

/**
 * Resume all agents whose persisted status is "running" (typical post-startup
 * recovery path). Called once from server startup.
 *
 * Failures are caught per-agent and the failing agent is marked exited+crashed
 * so a zombie record (status=running with no live PTY) doesn't sit forever.
 */
export async function resumeActiveAgents(
  snapshot: readonly Agent[] = snapshotResumableAgents(),
): Promise<void> {
  if (snapshot.length === 0) return;

  console.log(`Resuming ${snapshot.length} agent(s)...`);
  let resumed = 0;
  let skipped = 0;
  for (const snap of snapshot) {
    // Re-read: the snapshot is from the moment the control socket bound, and
    // earlier iterations awaited — the user may have killed, deleted, or
    // re-attached this agent since.
    const a = getAgent(snap.id);
    if (!a || a.status !== "running") {
      skipped++;
      continue;
    }
    if (live.has(a.id)) {
      // Already attached by this boot (a spawn or /attach that raced the
      // sweep). It keeps its PTY, token and status; respawning would only
      // throw "already attached" and, before this guard, the catch below
      // marked the LIVE agent crashed and revoked its token.
      console.log(
        `  ↷ ${a.name} (${a.id.slice(0, 8)}...) already live — not resuming`,
      );
      skipped++;
      continue;
    }
    try {
      // Inside the try, deliberately. getTemplate() throws on anything that
      // isn't ENOENT — that is its contract — so one corrupt or truncated
      // template file used to escape this loop entirely and reject
      // resumeActiveAgents(). The caller only .catch()es it to a log line, so
      // EVERY agent after the bad one stayed status:"running" in sessions.json
      // with no PTY behind it: a dashboard full of green agents whose terminals
      // are dead, never markExited, never notified. The per-agent recovery
      // below exists precisely to prevent that; this call was bypassing it.
      if (a.template && !getTemplate(a.template)) {
        console.warn(
          `  ⚠ Template "${a.template}" not found for ${a.name} — agent will resume without role context`,
        );
      }
      await respawnAgent(a);
      // "Spawned" is not "survived": a resume can die in ~300ms after spawn()
      // returns (the old "✓ then exited" report). Say what's true now, then
      // confirm survival after a short window without blocking the boot loop.
      console.log(`  → ${a.name} (${a.id.slice(0, 8)}...) resume started`);
      confirmResumeSurvived(a);
      resumed++;
    } catch (err) {
      // Shutdown began mid-boot: leave this and every remaining agent
      // "running" so they resume on the next boot, not "crashed".
      if (serverStopping) break;
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error && err.stack ? `\n${err.stack}` : "";
      console.error(`  ✗ Failed to resume ${a.name}: ${message}${stack}`);
      // Surface the reason in the dashboard, not just server logs — otherwise a
      // Codex agent whose sidecar daemon won't come up shows only as "crashed"
      // every boot with no actionable hint (mirrors the prompt-delivery path).
      const updated = markCrashedUnlessLive(a.id, "boot resume");
      // Only notify about a failure that actually left the agent down.
      if (updated) {
        pushSystemNotification(a.id, `Failed to resume ${a.name}: ${message}`);
      }
      if (updated) {
        emitAgentDelta({
          type: "agent.exited",
          id: a.id,
          exitReason: "crashed",
          version: updated.version,
        });
      }
    }
  }
  if (resumed + skipped < snapshot.length) {
    console.warn(`Resumed ${resumed} of ${snapshot.length} agents`);
  }
}

/**
 * Restart all live attachments — kills each PTY and respawns with fresh env.
 * Preserves agent ids so the dashboard's layout/groups/panes remain valid.
 *
 * Returns both `idMap` (the agents that successfully respawned, identity-mapped
 * since post-unification ids are stable across restart) AND `failures` (per-agent
 * error reports for anything that didn't come back). The route handler surfaces
 * `failures` to the dashboard so a partial-success doesn't show as silently
 * "done" when N of M agents failed to respawn — the previous shape returned
 * Record<UUID, UUID> only and lost that distinction in the response body.
 */
export async function restartAllAttachments(): Promise<{
  idMap: Record<UUID, UUID>;
  failures: Array<{ id: UUID; name: string; error: string }>;
}> {
  // Readiness is checked UP FRONT, before a single PTY is killed (ADR-055).
  //
  // Placement is the whole point. This condition applies uniformly to every
  // agent — if the control socket isn't bound, no respawn can succeed — so
  // discovering it inside the respawn loop would mean aborting AFTER the kill
  // pass and live.clear(), leaving every not-yet-respawned agent as a
  // status:"running" record with no PTY: precisely the zombie the per-agent
  // catch below exists to prevent. Letting it fall into that catch instead is
  // no better — it would mark every agent "crashed" for what is really "the
  // server is still starting up", and return 200 while doing it.
  //
  // Throwing here is clean: nothing has been destroyed, and the route has no
  // local catch, so it reaches agentsRouter.onError as a 503 + Retry-After.
  assertControlPlaneReady();
  if (serverStopping) throw serverStoppingError();
  // A second restart-all while one is waiting on the first's exits would see
  // an empty `live` and "restart" nothing — or, once the first respawns, kill
  // what it just started. Refuse it.
  if (restartingAgents.size > 0) {
    throw new SpawnError(
      "RESTART_IN_PROGRESS",
      409,
      "An agent restart is in progress — try again in a moment.",
    );
  }
  if (restartInFlight) {
    throw new SpawnError(
      "RESTART_IN_PROGRESS",
      409,
      `A restart of all agents is already in progress (started ${Math.round((Date.now() - (restartStartedAt ?? Date.now())) / 1000)}s ago).`,
    );
  }
  restartInFlight = true;
  restartStartedAt = Date.now();
  try {
    return await restartAll();
  } finally {
    restartInFlight = false;
  }
}

async function restartAll(): Promise<{
  idMap: Record<UUID, UUID>;
  failures: Array<{ id: UUID; name: string; error: string }>;
}> {
  // Snapshot live agent ids before killing
  const toRestart: UUID[] = Array.from(live.keys());
  const failures: Array<{ id: UUID; name: string; error: string }> = [];
  const daemonExits: Promise<void>[] = [];
  const ptyExits: Promise<void>[] = [];

  // No global `shuttingDown` here: live.clear() below runs synchronously,
  // before any killed PTY's (async) onExit can fire, so every one of them
  // takes the stale-attachment early return and none is marked exited. The
  // global flag protected nothing of ours, and it hid the exit of any agent
  // STARTED during the wait (create_agent, /attach) — it stayed "running".
  cancelAllPromptTracking();
  cancelAllChannelServerChecks();
  for (const [id, managed] of live) {
    ptyExits.push(stopAgentPty(id, managed.pty));
    // Dispose the sidecar daemon too — it won't die with the PTY.
    if (managed.sidecar) daemonExits.push(managed.sidecar.dispose());
  }
  live.clear();
  // Let the old daemons exit before the respawns resume their threads, so a
  // daemon that was mid-turn can never still be appending to the thread its
  // replacement is resuming — two daemons on one thread. ~0.3s measured;
  // bounded by the SIGKILL backstop.
  const [daemonsGone, ptysGone] = await Promise.all([
    awaitSidecarExits(daemonExits),
    // The old CLI must be gone before its replacement resumes the same
    // session (a Claude Code --resume of a JSONL the old process still
    // writes). Same bound as the daemons.
    awaitSidecarExits(ptyExits),
  ]);
  if (!ptysGone) {
    const alive = await awaitPtyExits(0);
    console.warn(
      `[runtime] restart-all: agent process(es) still alive after SIGKILL: ${alive.join(", ")} — respawning anyway`,
    );
  }
  if (!daemonsGone) {
    console.warn(
      `[runtime] restart-all: sidecar daemon(s) still alive after SIGKILL (pid ${runningSidecarPids().join(", ")}) — respawning anyway`,
    );
  }
  // The server began shutting down during the wait. Leave every record
  // "running" so it resumes on next boot; respawning now would fail each one
  // and mark it crashed.
  if (serverStopping) return { idMap: {}, failures };

  // Respawn each (id stays the same since we resume by agent id).
  const idMap: Record<UUID, UUID> = {};
  for (const agentId of toRestart) {
    const a = getAgent(agentId);
    if (!a) {
      // Persisted record vanished between snapshot and respawn — shouldn't
      // happen in practice (no other writer mutates the store mid-restart),
      // but if it does, surface it instead of silently dropping the agent.
      const msg = "agent record missing from store";
      console.error(`[runtime] restart-all: ${msg} (id=${agentId})`);
      failures.push({ id: agentId, name: "<unknown>", error: msg });
      continue;
    }
    try {
      await respawnAgent(a);
      idMap[a.id] = a.id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[runtime] restart-all: respawn failed for ${a.id} (${a.name}):`,
        msg,
      );
      // The old PTY's onExit took the stale-attachment return, so it did NOT
      // mark this agent exited — and the respawn just failed. Without this, the record
      // stays status:"running" with no live PTY (a zombie that tries to resume
      // again next boot). Mark it crashed + emit, mirroring resumeActiveAgents
      // — unless a concurrent attach made it live, which the respawn's
      // "already attached" throw lands here as.
      const updated = markCrashedUnlessLive(a.id, "restart-all");
      if (updated) {
        emitAgentDelta({
          type: "agent.exited",
          id: a.id,
          exitReason: "crashed",
          version: updated.version,
        });
      }
      failures.push({ id: a.id, name: a.name, error: msg });
    }
  }
  return { idMap, failures };
}

// ── Resolve by name-or-id (for MCP tool boundary) ─────────────────────

/**
 * Resolve an agent by id or name. Returns { id } on unique match, or { error }
 * on ambiguity / not-found. Falls back to titleCache lookup if direct matches
 * fail (preserves /rename-friendly resolution from the old code).
 */
export async function resolveAgentId(
  idOrName: string,
): Promise<{ id: UUID } | { error: string }> {
  // 1. Exact id match in store
  const direct = resolveAgentFromStore(idOrName);
  if (direct) return { id: direct.id };

  // 2. titleCache lookup (for sessions where /rename changed the title)
  const all = listAgents().filter((a) => a.providerSessionId);
  const lookups = all.map((a) => ({
    sessionId: a.providerSessionId,
    cwd: a.workingDirectory,
  }));
  if (lookups.length > 0) {
    const titles = await batchGetTitles(lookups).catch((err) => {
      console.warn(
        "resolveAgentId: titleCache lookup failed:",
        err instanceof Error ? err.message : err,
      );
      return new Map<string, string>();
    });
    const needle = idOrName.toLowerCase();
    const matches = all.filter((a) => {
      const title = titles.get(a.providerSessionId);
      return (title ?? a.name).toLowerCase() === needle;
    });
    if (matches.length === 1) return { id: matches[0].id };
    if (matches.length > 1) {
      const list = matches.map((a) => `  ${a.name} (id: ${a.id})`).join("\n");
      return {
        error: `Multiple agents named "${idOrName}". Specify by id:\n${list}`,
      };
    }
  }

  return { error: `Agent "${idOrName}" not found.` };
}

/** For testing — reset internal state. */
export function _resetForTesting(): void {
  live.clear();
  shuttingDown = false;
  restartInFlight = false;
  cancelAllPromptTracking();
  cancelAllChannelServerChecks();
}
