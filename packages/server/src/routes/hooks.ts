import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import {
  type AgentActivityState,
  type AgentActivityStatus,
  type AgentStatusMap,
  claudeLiveMode,
  type NotificationFeed,
  type UUID,
} from "@autonomos/core";
import { type Context, Hono } from "hono";
import { verifyAgentToken } from "../agentCredentials.js";
import { observeStatus, observeTool } from "../agents/analytics.js";
import { bindConversation } from "../agents/conversationBinding.js";
import { isOwnAgyHook } from "../agents/hookAncestry.js";
import { notePromptHookEvent } from "../agents/promptDelivery.js";
import {
  getAgent,
  listAgents,
  markActivity,
  patchAgent,
} from "../agents/store.js";
import { emitAgentDelta } from "../events/agents.js";
import { noteHandoffDelivery } from "../handoffDelivery.js";
import { noteAgyHookEvent } from "../providers/agyInbound.js";
import { getProvider } from "../providers/index.js";

/**
 * Hook events received from spawned agent sessions (any provider) via the
 * inline `HOOK_CMD` curl in providers/shared.ts, which posts over the internal
 * control socket. Tracks agent status (working, idle, needs input) and
 * notifications.
 *
 * (The `hooks/autonomos-relay.sh` script this comment used to name is not
 * wired into any spawn path — HOOK_CMD superseded it.)
 */

/** One notice per agent per fact (binding problems repeat on every hook). */
const bindingNoticesSent = new Set<string>();
function bindingNoticeOnce(agentId: string, key: string, text: string): void {
  const k = `${agentId}:${key}`;
  if (bindingNoticesSent.has(k)) return;
  bindingNoticesSent.add(k);
  pushSystemNotification(agentId, text);
}

/** agy's own event name, or ours if a normalizer already ran. */
function rawEventName(raw: Record<string, unknown>): string {
  return String(raw.hookEventName ?? raw.hook_event_name);
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

/** Does any of `dirs` name the same directory as `dir`? Compared by the
 *  kernel's realpath (agy reports /private/tmp for /tmp on macOS). */
export function sameDirAny(dir: string, dirs: readonly string[]): boolean {
  const want = realpathOrSelf(dir.replace(/^~(?=$|\/)/, homedir()));
  return dirs.some((d) => d === dir || realpathOrSelf(d) === want);
}

export interface HookEvent {
  hook_event_name: string;
  session_id?: string;
  tool_name?: string;
  tool_input?: {
    command?: string;
    file_path?: string;
    // SendUserMessage fields (when --brief is active)
    message?: string;
    status?: "normal" | "proactive";
    attachments?: string[];
  };
  notification_type?: string;
  source?: string;
  [key: string]: unknown;
}

export interface SessionNotification {
  event: string;
  message?: string;
  timestamp: number;
  read: boolean;
  /** True when SendUserMessage was sent with status: "proactive" */
  proactive?: boolean;
  /** Present on retractable notifications (SystemWarning) so the emitter can
   *  withdraw one that turned out to be premature. */
  id?: string;
}

// The activity types are the WIRE shape of the read surface, so they live in
// @autonomos/core (types/api.ts) where the dashboard imports the same
// declaration — re-exported under the names this module's consumers use.
// (Core's `AgentStatus` is the RECORD lifecycle enum; these are activity.)
export type AgentStatus = AgentActivityStatus;
export type AgentState = AgentActivityState;

const DEFAULT_AGENT_STATE: AgentState = {
  status: "unknown",
  lastEvent: "",
  updatedAt: 0,
};

/** Fields to clear when a tool finishes or the agent transitions away from tool use */
const CLEAR_TOOL = {
  currentTool: undefined,
  toolDetail: undefined,
} as const;

// In-memory stores — keyed by autonomOS session ID
const notifications = new Map<string, SessionNotification[]>();
/** How many notifications each session RETAINS for display. A memory bound
 *  only: it must never bound the unread count (see `evictedUnread`). */
export const NOTIFICATION_RETENTION = 50;
/** Per session: unread user-facing notifications the retention cap dropped
 *  since the last markRead. The unread count is retained-unread PLUS `count`,
 *  so it stays true past the cap; the count used to top out at 50 because it
 *  was derived from the capped list alone. `retractable` keeps the ids of the
 *  evicted unread SystemWarnings (bounded like retention) so a late
 *  retraction still takes its one off the count. */
interface EvictedUnread {
  count: number;
  retractable: Set<string>;
}
const evictedUnread = new Map<string, EvictedUnread>();
const agentStates = new Map<string, AgentState>();

/** Events that can transition OUT of idle/stopped state.
 *  Late-arriving PostToolUse, SubagentStop, etc. are ignored when idle. */
const IDLE_EXIT_EVENTS = new Set([
  "UserPromptSubmit",
  "SessionStart",
  "SessionEnd",
  "PermissionRequest",
  "Notification",
  "PreToolUse",
]);

// ── Compaction resolution (order-independent) ────────────────────────
// CC emits the compaction hooks — PreCompact, the summarizer's SubagentStop,
// SessionStart(source=compact), and PostCompact — within ~90ms of each other
// as async fire-and-forget curls, so they can arrive in ANY order. The router
// (not deriveStatus) owns compaction so it can treat SessionStart(compact) and
// PostCompact as idempotent "compaction resolved" signals. See ADR-053.

/** Statuses that don't survive the JSONL collapse — a restored baseline of one
 *  of these is coerced to "working" so the turn continues cleanly rather than
 *  showing a phantom tool/prompt, or (for "compacting") re-stranding on the very
 *  spinner we're trying to clear if a duplicate PreCompact ever poisoned it. */
const STALE_ON_RESTORE = new Set<AgentStatus>([
  "tool_running",
  "needs_input",
  "error",
  "compacting",
]);

/** Statuses PreCompact enters "compacting" FROM — an allowlist of genuinely
 *  active turns worth showing as interrupted. Fail-safe by construction: any
 *  other state (idle/stopped/ready/unknown = at rest with no turn to interrupt;
 *  "compacting" = a duplicate/overlapping PreCompact) is a no-op, so PreCompact
 *  can never strand an at-rest agent or overwrite a live baseline with its own
 *  spinner state. See ADR-053. */
const COMPACT_ENTER_FROM = new Set<AgentStatus>([
  "working",
  "tool_running",
  "orchestrating",
  "needs_input",
  "error",
]);

/** Resolve a compaction back to a non-spinning status: restore the saved
 *  baseline (coercing transient states to "working"), or "ready" when no
 *  baseline was captured (resume auto-compact from a cold in-memory store). */
function restoredStatus(baseline: AgentStatus | undefined): AgentStatus {
  if (baseline === undefined) return "ready";
  return STALE_ON_RESTORE.has(baseline) ? "working" : baseline;
}

/** Hook events that generate a user-facing notification. Deliberately EXCLUDES
 *  `Stop`: a raw turn-end is ACTIVITY (already surfaced by the working/idle
 *  status + lastActivityAt), not a notification. Counting it inflated the
 *  sidebar unread badge while the bell panel — which filtered Stop out — showed
 *  nothing, so the two disagreed (F3). Codex's turn-complete is handled
 *  separately: it appends the agent's actual message (see noteAgentMessage). */
const NOTIFY_EVENTS = new Set(["Notification", "PermissionRequest"]);

// ── Notification helpers ─────────────────────────────────────────────

export function getNotifications(sessionId: string): SessionNotification[] {
  return notifications.get(sessionId) ?? [];
}

/**
 * A notification is USER-FACING — it counts toward the unread (#num) badge AND
 * shows in the bell panel — unless it's a raw turn-end `Stop`. ONE predicate for
 * BOTH surfaces is the whole fix for F3: the sidebar count can no longer diverge
 * from the panel, because both read this. (Deny-list, not allow-list, so a new
 * user-facing event type is surfaced everywhere by default; only bare Stop —
 * pure activity — is withheld. Belt-and-suspenders: `Stop` is no longer appended
 * either, so this also cleans up any legacy in-memory Stop from before a
 * restart.)
 */
export function isUserFacingNotification(n: SessionNotification): boolean {
  return n.event !== "Stop";
}

function isUnread(n: SessionNotification): boolean {
  return !n.read && isUserFacingNotification(n);
}

/** The TRUE unread count since the last markRead — includes the ones the
 *  retention cap no longer keeps. */
export function getUnreadCount(sessionId: string): number {
  return (
    getNotifications(sessionId).filter(isUnread).length +
    (evictedUnread.get(sessionId)?.count ?? 0)
  );
}

/** Every session that holds notifications or an evicted unread count. A
 *  session's retained list can empty (retraction) while it still owes evicted
 *  unread, so `notifications` alone is not the set to count over. */
function notificationSessionIds(): Set<string> {
  return new Set([...notifications.keys(), ...evictedUnread.keys()]);
}

/**
 * Push the CURRENT activity state + unread count for a session onto the
 * /ws/agents delta stream. Called from every mutation of `agentStates` or the
 * unread count — the push migration's whole premise is that this module
 * already sees every change at a chokepoint, so the dashboard's 3s poll was
 * pure waste. No-op for ids with no state (e.g. a markRead on a session that
 * never emitted).
 */
function emitStatusDelta(sessionId: string): void {
  const state = agentStates.get(sessionId);
  if (!state) return;
  // Every activity-state change passes through here — the analytics' one tap.
  observeStatus(sessionId, state.status);
  emitAgentDelta({
    type: "agent.status",
    id: sessionId,
    state,
    unread: getUnreadCount(sessionId),
    ts: Date.now(),
  });
}

/** Snapshot of every session's activity state + unread count — rides the
 * /ws/agents `reconcile` frame so a (re)connect needs no follow-up poll. */
export function getAgentStatusSnapshot(): Record<
  string,
  { state: AgentState; unread: number }
> {
  const snap: Record<string, { state: AgentState; unread: number }> = {};
  for (const [id, state] of agentStates) {
    snap[id] = { state, unread: getUnreadCount(id) };
  }
  return snap;
}

export function markRead(sessionId: string): void {
  const items = notifications.get(sessionId);
  const hadEvicted = evictedUnread.delete(sessionId);
  if (items) for (const n of items) n.read = true;
  if (items || hadEvicted) emitStatusDelta(sessionId);
}

export function clearNotifications(sessionId: string): void {
  notifications.delete(sessionId);
  evictedUnread.delete(sessionId);
}

/** Append a notification for a session, retaining the NOTIFICATION_RETENTION
 *  most recent. Unread ones the cap drops are still counted (evictedUnread). */
function appendNotification(
  sessionId: string,
  item: SessionNotification,
): void {
  const items = notifications.get(sessionId) ?? [];
  items.push(item);
  if (items.length > NOTIFICATION_RETENTION) {
    const dropped = items.splice(0, items.length - NOTIFICATION_RETENTION);
    const droppedUnread = dropped.filter(isUnread);
    if (droppedUnread.length > 0) {
      const ev = evictedUnread.get(sessionId) ?? {
        count: 0,
        retractable: new Set<string>(),
      };
      ev.count += droppedUnread.length;
      for (const n of droppedUnread) {
        if (n.event === "SystemWarning" && n.id) ev.retractable.add(n.id);
      }
      // Bounded like retention: past it the oldest id is forgotten and that
      // warning can no longer be retracted (it stays counted until read).
      while (ev.retractable.size > NOTIFICATION_RETENTION) {
        const oldest = ev.retractable.values().next().value;
        if (oldest === undefined) break;
        ev.retractable.delete(oldest);
      }
      evictedUnread.set(sessionId, ev);
    }
  }
  notifications.set(sessionId, items);
  emitStatusDelta(sessionId);
}

let nextNotificationId = 0;

/**
 * Record a server-originated warning against a session (e.g. prompt
 * re-delivery). Surfaces in the bulk notification panel alongside
 * SendUserMessage — these warnings exist precisely for the operator to see.
 *
 * Returns an id the emitter can pass to retractSystemNotification if the
 * warned condition later proves transient (e.g. a channel server that
 * registers after the grace window) — a stale warning the operator acts on
 * is worse than no warning.
 */
export function pushSystemNotification(
  sessionId: string,
  message: string,
): string {
  const id = `sw-${++nextNotificationId}`;
  appendNotification(sessionId, {
    event: "SystemWarning",
    message,
    timestamp: Date.now(),
    read: false,
    id,
  });
  return id;
}

/** The notification key for a server-level notice (not about one agent). */
export const SERVER_NOTICE_KEY = "autonomos:server";

/**
 * A server-level warning — about autonomOS itself, not one agent (e.g. a
 * per-runtime default permission changed). Same panel and unread count as an
 * agent's SystemWarning; the feed names it "autonomOS".
 */
export function pushServerNotification(message: string): string {
  return pushSystemNotification(SERVER_NOTICE_KEY, message);
}

/** Withdraw a previously pushed SystemWarning. One that already scrolled out
 *  of the retention cap while unread is withdrawn from the evicted count.
 *  No-op if it was read, cleared, or the id is unknown. The event guard
 *  makes the "retractable = SystemWarning" contract self-enforcing — if a
 *  second notification type ever mints ids, this must not become a
 *  cross-type delete. */
export function retractSystemNotification(
  sessionId: string,
  notificationId: string,
): boolean {
  const items = notifications.get(sessionId);
  const idx =
    items?.findIndex(
      (n) => n.id === notificationId && n.event === "SystemWarning",
    ) ?? -1;
  if (items && idx !== -1) {
    items.splice(idx, 1);
    if (items.length === 0) notifications.delete(sessionId);
  } else {
    // Scrolled out of retention while unread: take it off the evicted count.
    const ev = evictedUnread.get(sessionId);
    if (!ev?.retractable.delete(notificationId)) return false;
    ev.count--;
    if (ev.count <= 0) evictedUnread.delete(sessionId);
  }
  emitStatusDelta(sessionId);
  return true;
}

/**
 * Record a completed Codex turn as an AGENT MESSAGE notification — the agent's
 * actual reply text — so it BOTH counts toward the unread (#num) badge AND shows
 * in the bell panel with content, exactly like a Claude Code `SendUserMessage`.
 * Codex has no hook relay, so the caller (the Codex activity sink in
 * gateway/index.ts) reads the reply off the agent's rollout at the working→idle
 * turn boundary and passes it here. This supersedes the earlier content-less
 * `Stop` bump (#358): a raw Stop counted on the sidebar but was filtered from the
 * panel (F3) — an agent MESSAGE is user-facing on both surfaces.
 *
 * LIVE-PUSH INVARIANT: `emitStatusDelta` (called by appendNotification) stays
 * silent for a session with no `agentStates` entry — it must not emit deltas for
 * a session that never reported status. The count is correct on the next
 * poll/reconcile regardless, but for the LIVE badge push the caller must have set
 * the agent's status first. The Codex sink satisfies this for free: a
 * working→idle flush only happens AFTER a "working" observation, which already
 * created the entry via `setAgentStatus`.
 *
 * Best-effort (#352 sink semantics): one per working→idle boundary; under-counts
 * possible (turn ends through compaction, or a missed idle edge, or the reply not
 * yet flushed to the rollout). A repeated `idle` can't re-fire (the sink dedups
 * on prev-status), so a stable turn is counted exactly once.
 */
export function noteAgentMessage(sessionId: string, message: string): void {
  appendNotification(sessionId, {
    event: "AgentMessage",
    message,
    timestamp: Date.now(),
    read: false,
  });
}

// ── Agent status helpers ─────────────────────────────────────────────

export function getAgentState(sessionId: string): AgentState {
  return agentStates.get(sessionId) ?? DEFAULT_AGENT_STATE;
}

export function clearAgentState(sessionId: string): void {
  agentStates.delete(sessionId);
}

/**
 * Directly set an agent's working status. For providers that report GROUND-TRUTH
 * status out-of-band rather than through the hook relay + deriveStatus state
 * machine — currently Codex, whose app-server daemon emits thread/status/changed
 * (active/idle). No event synthesis needed: the daemon already tells us the
 * status, so we set it. The dashboard polls /api/hooks for this, same as CC/Gemini.
 */
export function setAgentStatus(sessionId: string, status: AgentStatus): void {
  const prev = agentStates.get(sessionId) ?? DEFAULT_AGENT_STATE;
  if (prev.status === status) return; // no churn on repeats
  agentStates.set(sessionId, {
    ...prev,
    ...CLEAR_TOOL,
    status,
    lastEvent: "provider/status",
    updatedAt: Date.now(),
  });
  emitStatusDelta(sessionId);
}

/** Derive agent status from a hook event.
 *
 * Tool failures (PostToolUseFailure) are routine — the agent handles them
 * and continues working. We record the failed tool as metadata but keep
 * the status as "working" so the UI doesn't flicker between warning and
 * in-progress when errors happen during normal flow.
 */
/** Events that constitute GENUINE activity (user or agent did work).
 *  Lifecycle (SessionStart/End) and housekeeping (Pre/PostCompact) are
 *  deliberately excluded — they fire on upgrades/restarts and would recreate
 *  the everything-shows-now bug this field exists to fix. */
const ACTIVITY_EVENTS = new Set([
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "SubagentStart",
  "SubagentStop",
  "SendUserMessage",
  "Notification",
  "PermissionRequest",
]);

function deriveStatus(event: HookEvent): Partial<AgentState> {
  switch (event.hook_event_name) {
    case "SessionStart":
      // SessionStart(source=compact) is a compaction resolve signal handled
      // upstream in the router (order-independent); it never reaches here.
      // Every other SessionStart (startup, resume, clear) means "ready".
      return { status: "ready" };

    case "UserPromptSubmit":
    case "PostToolUse":
      return { status: "working", ...CLEAR_TOOL };

    case "PreToolUse":
      // SendUserMessage/Brief is a notification-only tool — don't show as tool_running
      if (event.tool_name === "SendUserMessage" || event.tool_name === "Brief")
        return {};
      return {
        status: "tool_running",
        currentTool: event.tool_name,
        toolDetail: extractToolDetail(event),
      };

    case "PostToolUseFailure":
      // Tool failures are normal during agent work (e.g., bash exits non-zero).
      // Keep status as "working" — the agent will handle the error and continue.
      return {
        status: "working",
        currentTool: event.tool_name,
        toolDetail: extractToolDetail(event),
      };

    case "Stop":
      return { status: "idle", ...CLEAR_TOOL };

    case "Notification":
      // Only permission prompts change status — other notifications
      // (progress, info, etc.) should not override the current status
      if (event.notification_type === "permission_prompt") {
        return { status: "needs_input" };
      }
      return {};

    case "PermissionRequest":
      return { status: "needs_input" };

    case "SubagentStart":
      return { status: "orchestrating" };

    case "SubagentStop":
      return { status: "working", ...CLEAR_TOOL };

    // PreCompact, PostCompact and SessionStart(source=compact) are handled in
    // the router as order-independent compaction signals, not here — their
    // correct status depends on prior state + delivery order. See ADR-053.

    case "SessionEnd":
      return { status: "stopped", ...CLEAR_TOOL };

    default:
      return {};
  }
}

/** Extract a short detail string from tool input (filename or truncated command) */
function extractToolDetail(event: HookEvent): string | undefined {
  const input = event.tool_input;
  if (!input) return undefined;

  if (input.file_path) {
    return input.file_path.split("/").pop();
  }
  if (input.command) {
    return input.command.length > 40
      ? `${input.command.slice(0, 37)}...`
      : input.command;
  }
  return undefined;
}

// ── Routers ──────────────────────────────────────────────────────────
//
// `/api/hooks` looks like one surface but is two, split along a trust boundary
// (ADR-055):
//
//   INGEST — `POST /:sessionId`, written to by spawned agents. Served ONLY on
//     the internal Unix socket. This is the route that used to accept
//     unauthenticated writes from anywhere on the network (the residual
//     ADR-054 left open): a hook post drives agent status and notifications,
//     so anyone who could reach it could forge either. On the socket it is
//     reachable only by same-user on-box processes — i.e. actual agents.
//
//   READ — everything else, called by the DASHBOARD (browser). Stays on the
//     public listener behind the token, because that is where the browser is.
//     Moving these to the socket would blind the notification panel and the
//     sidebar's status poll.
//
// They are separate Hono instances rather than one router mounted twice: the
// whole point is that ingest is NOT reachable publicly, which a shared mount
// would silently undo.

/**
 * Everything a hook event does once it is in Claude Code's vocabulary: prompt
 * and hand-off receipts, the status machine, the live permission, and
 * notifications. The ingest route calls it after verifying and normalizing;
 * the runtime calls it for events read off the PTY (Antigravity CLI's OSC 9
 * notifications, which no hook reports). Returns the event name.
 */
export function ingestHookEvent(
  sessionId: string,
  body: HookEvent,
  agent: ReturnType<typeof getAgent>,
): string {
  const event = body.hook_event_name ?? "unknown";
  const timestamp = Date.now();
  // Antigravity CLI's approval-dialog tracking (no-op for other agents).
  noteAgyHookEvent(sessionId, body as { hook_event_name?: string });

  // Prompt delivery receipt — sessions spawned with a starting prompt are
  // tracked until UserPromptSubmit (or turn activity) confirms delivery.
  notePromptHookEvent(
    sessionId,
    event,
    typeof body.source === "string" ? body.source : undefined,
  );

  // Hand-off delivery receipt — if a queued message was just injected into this
  // (manual-queue) agent's PTY, a UserPromptSubmit confirms it was submitted, so
  // dequeue it now (and inject the next, for a send-all). Keyed on the same
  // sessionId; a no-op unless an injection is in flight.
  noteHandoffDelivery(sessionId, event);

  // ── Update agent status ────────────────────────────────────────────
  // Compaction is handled here (not deriveStatus) so it stays correct no
  // matter what order the compaction hooks arrive in. CC fires PreCompact,
  // the summarizer's SubagentStop, SessionStart(source=compact) and
  // PostCompact within ~90ms as async fire-and-forget curls — delivery order
  // is non-deterministic, so the previous single-order assumption stranded
  // agents at "compacting" for ~2 of 6 orderings. See ADR-053.
  const prev = getAgentState(sessionId);
  const isCompactResolve =
    event === "PostCompact" ||
    (event === "SessionStart" && body.source === "compact");

  if (event === "PreCompact") {
    // Enter "compacting" only from an actively-working state (allowlist). A
    // /compact at rest (idle/stopped/ready) or before any state exists
    // (unknown) has no live turn to interrupt, and a duplicate PreCompact while
    // already "compacting" must not overwrite the saved baseline with the
    // spinner state itself — all of these are no-ops here, so nothing strands.
    if (COMPACT_ENTER_FROM.has(prev.status)) {
      agentStates.set(sessionId, {
        ...prev,
        ...CLEAR_TOOL,
        status: "compacting",
        preCompactStatus: prev.status,
        lastEvent: event,
        updatedAt: timestamp,
      });
      emitStatusDelta(sessionId);
    }
  } else if (isCompactResolve) {
    // Idempotent "compaction resolved" signal. SessionStart(source=compact)
    // and PostCompact both land here; whichever arrives first restores the
    // baseline and clears it, so the second is a no-op — order can't strand us.
    // Act only while a compaction is in flight: mid-window ("compacting"), a
    // saved baseline awaiting restore, or a cold "unknown" store (resume auto-
    // compact — restoredStatus() maps its missing baseline to "ready", so there
    // is no spurious "compacting" flash). Any other state is already resolved.
    const compactionInFlight =
      prev.status === "compacting" ||
      prev.status === "unknown" ||
      prev.preCompactStatus !== undefined;
    if (compactionInFlight) {
      agentStates.set(sessionId, {
        ...prev,
        ...CLEAR_TOOL,
        status: restoredStatus(prev.preCompactStatus),
        preCompactStatus: undefined,
        lastEvent: event,
        updatedAt: timestamp,
      });
      emitStatusDelta(sessionId);
    }
    // else: already resolved by the sibling signal → no-op.
  } else if (
    prev.status === "compacting" &&
    (event === "SubagentStart" || event === "SubagentStop")
  ) {
    // The compaction summarizer runs as a subagent; its Start/Stop fire inside
    // the compaction window. Ignore them so the spinner stays stable until a
    // resolve signal — otherwise it flickers to orchestrating/working.
  } else {
    // Generic path — derive status + sticky-idle guard (unchanged behavior).
    // Genuine-activity events advance lastActivityAt (Terry's "upgrade resets
    // every session to now" fix: recency must survive restarts, so ONLY real
    // work updates it — never lifecycle). Stop-shaped events force the
    // debounced flush so a finished turn's timestamp always persists.
    if (ACTIVITY_EVENTS.has(event)) {
      const flushed = markActivity(sessionId as UUID, Date.now(), {
        flush: event === "Stop" || event === "SubagentStop",
      });
      // Push the recency to live dashboards WHEN it persists — one delta per
      // TURN BOUNDARY (Stop/SubagentStop force a flush; a subagent fan-out
      // emits one per child) plus the debounced ≥30s mid-turn cadence; an
      // unchanged value never re-flushes or re-emits. Agent polls are
      // suspended while the socket is up, so without this a connected
      // client's ages freeze at page-load values (review catch).
      if (flushed) {
        emitAgentDelta({
          type: "agent.updated",
          id: flushed.id,
          patch: { lastActivityAt: flushed.lastActivityAt },
          version: flushed.version,
        });
      }
    }

    if (
      event === "PreToolUse" &&
      body.tool_name !== "SendUserMessage" &&
      body.tool_name !== "Brief"
    ) {
      observeTool(sessionId, "call", body.tool_name);
    } else if (event === "PostToolUseFailure") {
      observeTool(sessionId, "failure", body.tool_name);
    }

    const statusUpdate = deriveStatus(body);
    if (statusUpdate.status) {
      // Guard: idle and stopped are "sticky" states — only specific events
      // can transition out. Late-arriving PostToolUse etc. are dropped.
      const isSticky = prev.status === "idle" || prev.status === "stopped";
      if (isSticky && !IDLE_EXIT_EVENTS.has(event)) {
        // Drop the transition — the agent is done with this turn.
      } else {
        if (
          statusUpdate.status === "needs_input" ||
          statusUpdate.status === "error"
        ) {
          console.log(
            `[hooks] ${sessionId.slice(0, 8)} ${prev.status} → ${statusUpdate.status}` +
              ` (event=${event}, notification_type=${body.notification_type ?? "none"})`,
          );
        }
        agentStates.set(sessionId, {
          ...prev,
          ...statusUpdate,
          // Any non-compaction status change ends the compaction interlude —
          // clear the baseline so it can't leak into a later cycle.
          preCompactStatus: undefined,
          lastEvent: event,
          updatedAt: timestamp,
        });
        emitStatusDelta(sessionId);
      }
    }
  }

  // ── The CLI's own permission mode (Claude Code reports it per hook) ──
  // What the agent is ACTUALLY running, which the record can't know: a live
  // Shift+Tab, or a settings default. A new process (SessionStart) starts
  // unknown: SessionStart carries no mode, so the first prompt/tool tells.
  if (agent?.provider === "claude-code" || (agent && !agent.provider)) {
    const cur = agentStates.get(sessionId);
    const live =
      event === "SessionStart" && body.source !== "compact"
        ? undefined
        : (claudeLiveMode(body.permission_mode) ?? cur?.livePermission);
    if (cur && cur.livePermission !== live) {
      agentStates.set(sessionId, { ...cur, livePermission: live });
      emitStatusDelta(sessionId);
    }
  }

  // Store notification-worthy events
  if (NOTIFY_EVENTS.has(event)) {
    appendNotification(sessionId, {
      event,
      message: typeof body.message === "string" ? body.message : undefined,
      timestamp,
      read: false,
    });
  }

  // Intercept SendUserMessage from --brief mode (PreToolUse only to avoid
  // duplicate notifications — PostToolUse carries the same payload)
  if (
    event === "PreToolUse" &&
    (body.tool_name === "SendUserMessage" || body.tool_name === "Brief")
  ) {
    const msg = body.tool_input?.message;
    if (typeof msg === "string" && msg.length > 0) {
      appendNotification(sessionId, {
        event: "SendUserMessage",
        message: msg,
        timestamp,
        read: false,
        proactive: body.tool_input?.status === "proactive" || undefined,
      });

      if (body.tool_input?.status === "proactive") {
        console.log(
          `[hooks] ${sessionId.slice(0, 8)} proactive: ${msg.slice(0, 80)}`,
        );
      }
    } else {
      console.warn(
        `[hooks] ${sessionId.slice(0, 8)} SendUserMessage with missing/empty message` +
          ` (keys: ${body.tool_input ? Object.keys(body.tool_input).join(",") : "none"})`,
      );
    }
  }

  return event;
}

export const hooksIngestRouter = new Hono();

// Receive hook events from agent sessions (any provider).
// Providers may emit native event names (e.g. Gemini's "BeforeTool") — the
// provider's optional normalizeEvent() translates them to CC-shaped vocabulary
// before deriveStatus consumes them. CC has no translator (identity).
hooksIngestRouter.post("/:sessionId", async (c) => {
  const sessionId = c.req.param("sessionId");

  // Per-agent identity (ADR-055 PR B): a hook post must carry the token minted
  // for THIS session. The socket already restricts ingest to same-user on-box
  // processes; this additionally stops one agent forging status/notifications
  // for another agent's session. Fail-closed — an unknown session has no minted
  // token (verifyAgentToken returns false), so a stale hook from a dead session
  // is rejected rather than mutating state under a defunct id.
  if (!verifyAgentToken(sessionId, c.req.header("X-Agent-Token"))) {
    console.warn(
      `[hooks] ${sessionId.slice(0, 8)} rejected — missing or invalid per-agent token`,
    );
    return c.json({ error: "Invalid agent credential" }, 401);
  }

  let rawBody: Record<string, unknown>;
  try {
    rawBody = await c.req.json();
  } catch (err) {
    console.warn(
      `[hooks] ${sessionId.slice(0, 8)} invalid JSON from hook relay:`,
      err instanceof Error ? err.message : err,
    );
    return c.json({ error: "Invalid JSON" }, 400);
  }

  // Translate provider-native event names to CC vocabulary if the provider
  // supplies a normalizer. Skip translation when the session is unknown —
  // silently coercing a stale hook to "claude-code" would mistranslate a
  // straggling Gemini event from a session that already exited.
  const agent = getAgent(sessionId);
  let body: HookEvent;
  if (!agent) {
    console.debug(
      `[hooks] ${sessionId.slice(0, 8)} hook for unknown session — passing through without translation (raw=${String(rawBody.hook_event_name)})`,
    );
    body = rawBody as HookEvent;
  } else {
    const provider = getProvider(agent.provider ?? "claude-code");
    // Global hooks + a conversation id learned after spawn (Antigravity CLI):
    // keep only the agent's own conversation (ADR-170).
    if (provider.conversationOf) {
      const conv = provider.conversationOf(rawBody);
      // Only a start event can bind, so the folder check (a realpath per
      // workspace) is skipped for every other event.
      const inAgentWorkdir =
        conv.isStart && sameDirAny(agent.workingDirectory, conv.workspaces);
      const decision = bindConversation({
        bound: agent.providerThreadId,
        conversationId: conv.id,
        isStart: conv.isStart,
        inAgentWorkdir,
      });
      if (decision.kind === "drop") {
        console.debug(
          `[hooks] ${sessionId.slice(0, 8)} provider=${provider.name} dropped ${rawEventName(rawBody)}: ${decision.reason}`,
        );
        if (conv.isStart && conv.id && !agent.providerThreadId)
          bindingNoticeOnce(
            agent.id,
            "workspace",
            `${agent.name}: ${provider.displayName} reported its workspace as ${[...new Set(conv.workspaces)].join(", ") || "(none)"}, but the agent's folder is ${agent.workingDirectory}, so autonomOS can't tell its conversation is this agent's. Its status won't update, and messages to it will be typed into its terminal.`,
          );
        return c.json({ ok: true, event: "dropped", sessionId });
      }
      if (decision.kind === "bind") {
        // A child agy the agent started itself inherits the gate and fires a
        // SessionStart in the same folder: it must not take the agent over.
        const ppid = Number(c.req.header("x-hook-ppid"));
        const own = await isOwnAgyHook(
          agent.id,
          Number.isInteger(ppid) && ppid > 1 ? ppid : undefined,
        );
        if (own === false) {
          console.warn(
            `[hooks] ${sessionId.slice(0, 8)} ignored conversation ${decision.conversationId}: started by another agy process, not the agent's own`,
          );
          bindingNoticeOnce(
            agent.id,
            `child:${decision.conversationId}`,
            `${agent.name} started another ${provider.displayName} process (conversation ${decision.conversationId}). autonomOS ignores its events and keeps following the agent's own conversation.`,
          );
          return c.json({ ok: true, event: "dropped", sessionId });
        }
        if (own === null)
          console.debug(
            `[hooks] ${sessionId.slice(0, 8)} couldn't tell which agy started ${decision.conversationId} (no pid, or the process table was unreadable); binding`,
          );
        const was = getAgent(agent.id)?.providerThreadId;
        console.log(
          `[hooks] ${sessionId.slice(0, 8)} bound to ${provider.displayName} conversation ${decision.conversationId}` +
            (was ? ` (was ${was})` : ""),
        );
        patchAgent(agent.id, { providerThreadId: decision.conversationId });
        if (was && was !== decision.conversationId)
          pushSystemNotification(
            agent.id,
            `${agent.name} started a new ${provider.displayName} conversation in its terminal (${decision.conversationId}). autonomOS now follows it, and a restart resumes it instead of ${was}.`,
          );
      }
    }
    const normalized = provider.normalizeEvent?.(rawBody);
    if (normalized === null) {
      // Provider explicitly dropped this event (logged with reason at
      // provider level). Echo at the route level for sessionId correlation.
      console.debug(
        `[hooks] ${sessionId.slice(0, 8)} provider=${provider.name} dropped event: ${rawEventName(rawBody)}`,
      );
      return c.json({ ok: true, event: "dropped", sessionId });
    }
    body = (normalized ?? rawBody) as HookEvent;
  }
  const event = ingestHookEvent(sessionId, body, agent);
  return c.json({ ok: true, event, sessionId });
});

// ── Read surface (public listener, token-gated) ──────────────────────
//
// Deliberately BULK-only: the dashboard consumes the status map and the
// notification feed. The per-session GETs were removed as caller-less — and
// a per-session status could not report a missing agent anyway, since an
// unknown id returned the `DEFAULT_AGENT_STATE` sentinel rather than a 404.
//
// PR C renamed the mounts: `GET /api/agent-status` (status map) and
// `/api/notifications` (feed + read-marking) — names that say what they
// serve instead of how it's produced. The one-release `/api/hooks` read
// alias that shared these handlers was removed after its window (ADR-084).

// Bulk notifications across all sessions (for notification panel)
const notificationFeedHandler = (c: Context) => {
  const allAgents = listAgents();
  const sessionNames = new Map(allAgents.map((a) => [a.id, a.name]));

  const all: Array<
    SessionNotification & { sessionId: string; sessionName: string }
  > = [];
  let totalUnread = 0;
  const unreadBySession: Record<string, number> = {};

  for (const sessionId of notificationSessionIds()) {
    // The same true count the sidebar badge reads, NOT the retained unread
    // items: those top out at the retention cap.
    const unread = getUnreadCount(sessionId);
    if (unread > 0) unreadBySession[sessionId] = unread;
    totalUnread += unread;
    const items = notifications.get(sessionId) ?? [];
    const name =
      sessionId === SERVER_NOTICE_KEY
        ? "autonomOS"
        : (sessionNames.get(sessionId) ?? sessionId.slice(0, 8));
    for (const n of items) {
      // Show every USER-FACING notification — agent messages (SendUserMessage /
      // codex AgentMessage), SystemWarnings, Notifications, and PermissionRequests
      // (a permission ask must never be a phantom count with an empty panel). The
      // SAME predicate gates getUnreadCount, so this panel and the sidebar badge
      // can't disagree (F3). Only a raw turn-end Stop is withheld as activity.
      if (!isUserFacingNotification(n)) continue;
      all.push({ ...n, sessionId, sessionName: name });
    }
  }

  // Newest first
  all.sort((a, b) => b.timestamp - a.timestamp);

  const shown = all.slice(0, 100);
  const payload: NotificationFeed = {
    notifications: shown,
    totalUnread,
    unreadNotShown: totalUnread - shown.filter((n) => !n.read).length,
    unreadBySession,
  };
  return c.json(payload);
};

// Mark all notifications as read for a session
const markReadHandler = (c: Context) => {
  const sessionId = c.req.param("sessionId");
  // Unreachable from either mount (both declare :sessionId) — this narrows
  // the generic Context type these shared handlers use.
  if (!sessionId) return c.json({ error: "sessionId required" }, 400);
  markRead(sessionId);
  return c.json({ ok: true });
};

// Bulk status for all sessions (efficient single call from sidebar)
const statusMapHandler = (c: Context) => {
  // Annotated with the WIRE type so a field rename here breaks the build
  // instead of blanking every sidebar status icon at runtime.
  const result: AgentStatusMap = {};
  for (const [id, state] of agentStates) {
    result[id] = { status: state, unread: getUnreadCount(id) };
  }
  return c.json(result);
};

/** `GET /api/agent-status` — the bulk activity-status map. */
export const agentStatusRouter = new Hono();
agentStatusRouter.get("/", statusMapHandler);

/** `/api/notifications` — feed + read-marking. */
export const notificationsRouter = new Hono();
notificationsRouter.get("/", notificationFeedHandler);
notificationsRouter.post("/:sessionId/read", markReadHandler);
