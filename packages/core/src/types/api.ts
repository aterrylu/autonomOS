/**
 * REST wire types — the single declaration for shapes that cross the
 * dashboard ↔ server HTTP boundary (consolidation ADR-078).
 *
 * Before this module the dashboard re-declared these by hand (even `Agent`
 * lived as an inline anonymous type in store.ts), so a server-side field
 * rename type-checked clean on both sides while breaking at runtime. Server
 * route handlers and the dashboard api/ client both import from here; a
 * shape change now surfaces as a compile error on whichever side lags.
 *
 * NOT here: the channel-server's types (it must not import @autonomos/core —
 * bundling constraint), and provider-internal shapes that never cross HTTP.
 */

import type { AgentStatus, Provider } from "./agent";
import type { PermissionSource } from "./permissionResolution";
import type { PermissionMode } from "./permissions";
import type { ProviderCapabilities } from "./provider";
import type {
  RuntimePermission,
  RuntimePermissionCheck,
} from "./runtimePermissions";

// ── Agent activity status (the hooks read surface) ────────────────

/** Live activity state derived from the hook relay (distinct from the Agent
 * RECORD's lifecycle `status` — running/exited). */
export type AgentActivityStatus =
  | "unknown"
  | "ready"
  | "working"
  | "tool_running"
  | "idle"
  | "needs_input"
  | "error"
  | "compacting"
  | "orchestrating"
  | "stopped";

export interface AgentActivityState {
  status: AgentActivityStatus;
  currentTool?: string;
  toolDetail?: string;
  lastEvent: string;
  updatedAt: number;
  /** See routes/hooks.ts compaction handling (ADR-053). */
  preCompactStatus?: AgentActivityStatus;
  /** The permission mode the CLI ITSELF last reported, in the runtime's own
   *  values (Claude Code: hook `permission_mode`, `default` → `manual`).
   *  It can differ from the record: a live Shift+Tab, or a settings default.
   *  Absent until the agent's first prompt or tool event after a (re)start
   *  (Claude Code's SessionStart doesn't carry it). */
  livePermission?: string;
}

/** `GET /api/hooks` — bulk statuses + unread counts, keyed by agent id. */
export type AgentStatusMap = Record<
  string,
  { status: AgentActivityState; unread: number }
>;

// ── Notifications feed ────────────────────────────────────────────

export interface FeedNotification {
  event: string;
  message?: string;
  timestamp: number;
  read: boolean;
  proactive?: boolean;
  id?: string;
  sessionId: string;
  sessionName: string;
}

/** `GET /api/hooks/notifications` */
export interface NotificationFeed {
  notifications: FeedNotification[];
  /** TRUE unread count across sessions, including notifications no longer
   *  retained (each session keeps only its most recent ones). */
  totalUnread: number;
  /** How many of `totalUnread` are not in `notifications` (older than what is
   *  retained, or past the feed's page). Absent from older servers. */
  unreadNotShown?: number;
  /** True unread count per session, for every session with any — including
   *  ones with no row in `notifications`, so "Mark all read" can reach them.
   *  Absent from older servers. */
  unreadBySession?: Record<string, number>;
}

// ── Agent tree (`GET /api/agents/tree`) ───────────────────────────

export interface AgentTreeNode {
  id: string;
  /** Legacy alias of `id` kept for pre-merger dashboard compatibility. */
  claudeSessionId: string;
  name: string;
  template?: string;
  project?: string;
  status: AgentStatus;
  provider: Provider;
  /** Legacy projection; absent when inexact (see Agent.permissionMode). */
  permissionMode?: PermissionMode;
  /** The agent's permission in its runtime's own values (ADR-115) — what the
   *  Org Chart inspector shows. Absent from an older server. */
  permission?: RuntimePermission;
  /** Which rule chose `permission` (ADR-168). Absent when unknown: an older
   *  server, a record written before ADR-168, or a record corrected to what
   *  its conversation actually runs. */
  permissionSource?: PermissionSource;
  children: AgentTreeNode[];
}

// ── Host / providers / settings ───────────────────────────────────

/** `GET /api/host` (auth-exempt liveness + build identity). */
export interface HostInfo {
  hostname: string;
  dashboard: { build: string | null; builtAt: string | null } | null;
}

/** `GET /api/providers` entry. */
export interface ProviderInfo {
  name: string;
  displayName: string;
  installed: boolean;
  version: string | null;
  recommended: boolean;
  capabilities: ProviderCapabilities;
  /** Drift probe verdict for the installed CLI's permission options. */
  permissionCheck?: RuntimePermissionCheck;
}

/** `GET /api/settings` — the MASKED projection (never raw credentials). */
export interface MaskedSettings {
  claudeSessionKey: string | null;
  autoDetectClaudeAccount: boolean;
  channels: string[];
  autoTrust: boolean;
  /** Passive release check for the update badge (#323); default on. */
  updateCheck: boolean;
  customEnvVars: Record<string, string>;
  /**
   * Extra env keys an env preset may set, beyond the built-in allowlist
   * (ADR-144). Operator-only: settings aren't reachable with an agent token.
   */
  envPresetExtraKeys: string[];
  statusLine: { enabled: boolean };
  /**
   * Each runtime's default permission, in its own canonical values (ADR-115) —
   * EFFECTIVE (the operator's saved choice, else the built-in default), always
   * one entry per runtime. Applies to every spawn that names no permission,
   * including agent-initiated ones.
   */
  runtimeDefaults: Record<Provider, RuntimePermission>;
  /** Recent changes to those defaults, newest last — through the dashboard or
   *  out-of-band (settings.json edited directly). ADR-138. */
  runtimeDefaultsLog?: Array<{
    at: number;
    runtime: Provider;
    from: string;
    to: string;
    neverAsks: boolean;
    source: "api" | "out-of-band";
  }>;
}

export type ChannelStatus = "ok" | "disabled" | "not-installed" | "unknown";

/** `GET /api/channels/status` entry. */
export interface ChannelStatusEntry {
  id: string;
  label: string;
  icon: string;
  status: ChannelStatus;
  /** Actionable command the user can run to reach "ok". */
  fix: string | null;
}

// ── Usage queue (`GET /api/usage-queue`) ──────────────────────────

export interface UsageCapStatus {
  capped: boolean;
  resetsAt: string | null;
  /** Label of the capping window (e.g. "5h", "Sonnet 7d") — ADR-075. */
  window: string | null;
}

export interface UsageQueueSnapshot {
  armed: string[];
  caps: Record<string, UsageCapStatus>;
}

// ── Projects (`GET /api/projects`) ────────────────────────────────

export interface ProjectSession {
  sessionId: string;
  /** Which agent backend owns the session — drives the provider icon on the
   *  row. Set by the discovery layer: "claude-code" for ~/.claude sessions,
   *  "codex" for ~/.codex rollouts, "gemini-cli" for Gemini. */
  provider: string;
  /** Display title: the resolved title (SDK customTitle → JSONL title cache →
   *  first prompt) with the raw SDK summary as the final fallback. */
  summary: string;
  lastModified: number;
  gitBranch?: string;
  firstPrompt?: string;
  /** True if this session is managed by autonomOS (has an agent record). */
  isAutonomosAgent?: boolean;
  /** Lifecycle status for autonomOS agents. */
  autonomosStatus?: "running" | "exited";
  /** How the session originated — set by the Codex discovery layer to classify
   *  autonomOS-spawned ("autonomos") vs external terminal ("external") vs
   *  headless ("headless"). Optional; the CC listing omits it. */
  originator?: string;
  /** Template used to spawn this agent. */
  template?: string;
  /** Manager display name in the org chart (resolved from managerId). */
  manager?: string;
  /** Project scope. */
  project?: string;
  /** The directory the session ran in (a worktree's own path, even when the
   *  project is its repo). Absent only when no runtime recorded one. */
  cwd?: string;
  /** Whether `cwd` still exists (merged worktrees are deleted by wt-sync). */
  cwdExists?: boolean;
  /** Started without a person at the keyboard: a Claude Code SDK run
   *  (`entrypoint` sdk-py/sdk-cli) or `codex exec`. */
  headless?: boolean;
  /** For an automated run, what started it, raw: Claude Code's SDK
   *  `entrypoint` (`sdk-py`, `sdk-cli`, …) or `codex-exec`. Absent for
   *  interactive sessions; the UI falls back to a generic tag. */
  startedVia?: string;
}

/** "repo": a git repository (worktrees fold into their main repo); "dir": a
 *  plain directory; "temp": a throwaway location (/tmp, scratchpads, a
 *  session with no directory at all) — the UI folds these into "Other". */
export type ProjectKind = "repo" | "dir" | "temp";

export interface ProjectInfo {
  /** The repo root for kind "repo", else the directory. The group's key. */
  path: string;
  /** basename(path) — same-named groups are told apart by the UI, not here. */
  name: string;
  kind: ProjectKind;
  /** How the repo was identified: live git, a root learned while the dir
   *  existed, or the worktree-manager naming convention (a deleted worktree). */
  repoResolvedBy?: "git" | "learned" | "convention";
  sessions: ProjectSession[];
  lastActive: number;
  /** visible = interactive in an existing dir; headless = automated runs;
   *  removed = interactive in a directory that no longer exists. */
  counts: { visible: number; headless: number; removed: number };
}

// ── Agent message log (GET /api/agents/:id/messages) ──────────────

/** One agent-to-agent message the gateway accepted, as the Org Chart
 *  inspector reads it. `text` is sanitized (ANSI + markdown stripped) and
 *  capped server-side; render it as text, never HTML. */
export interface LoggedMessage {
  id: string;
  from: string | null;
  fromName: string;
  to: string;
  toName: string;
  /** Sanitized, capped at FULL_MAX. */
  text: string;
  ts: number;
}

export interface PeerCount {
  id: string | null;
  name: string;
  sent: number;
  received: number;
}

export interface AgentMessageStats {
  sent: number;
  received: number;
  /** Busiest first. */
  peers: PeerCount[];
  /** Newest first. */
  recent: LoggedMessage[];
}

// ── Agent analytics (GET /api/agents/:id/analytics) ───────────────

/** Counted per agent since `since` (the server start) — in memory, never
 *  estimated. `support` says which fields this agent's runtime can report;
 *  anything unsupported must render as "n/a", not as a zero. */
export interface AgentAnalytics {
  since: number;
  startedAt: number | null;
  status: { current: string; since: number } | null;
  turns: number;
  waits: { count: number; totalMs: number; waitingSince: number | null };
  tools: Array<{ name: string; count: number }>;
  toolCalls: number;
  failedTools: number;
  lastTool: { name: string; at: number } | null;
  restarts: number;
  crashes: number;
  lastExitCode: number | null;
  /** Contiguous status segments over the last 24h, oldest first. */
  activity: Array<{ from: number; to: number; status: string }>;
  branch: string | null;
  support: { tools: boolean; needsInput: boolean; failedTools: boolean };
}
