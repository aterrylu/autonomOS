/**
 * AgentProvider — abstraction over agent CLI backends.
 *
 * A provider knows how to resolve its binary, build CLI args and env vars,
 * and handle provider-specific startup quirks. It does NOT manage sessions,
 * PTYs, or lifecycle — that's the job of sessions.ts.
 *
 * Claude Code is the first implementation. Codex CLI and Gemini CLI follow.
 */

import type { RuntimePermission } from "./runtimePermissions";

/** Minimal PTY interface for the startup watcher (avoids node-pty dependency in core) */
export interface PtyHandle {
  write(data: string): void;
  onData(callback: (data: string) => void): { dispose(): void };
}

export interface AgentProvider {
  /** Provider identifier (e.g. "claude-code", "codex", "gemini-cli") */
  readonly name: string;

  /** Human-readable display name (e.g. "Claude Code", "Codex CLI") */
  readonly displayName: string;

  /**
   * Resolve the absolute path to the provider's binary.
   * Throws if not installed.
   */
  resolveBinary(): string;

  /**
   * Build the CLI arguments for spawning a session.
   * Translates generic SpawnOptions into provider-specific flags.
   */
  buildArgs(options: ResolvedSpawnOptions): string[];

  /**
   * Build the environment variables for the spawned process.
   * Includes autonomOS identification vars + provider-specific overrides.
   */
  buildEnv(sessionId: string, agentName: string): Record<string, string>;

  /**
   * Optional: describe a sidecar daemon to start BEFORE the visible PTY.
   *
   * Some providers run a backend daemon behind the terminal (Codex's
   * `app-server`, attached via `codex --remote`). The runtime picks a free
   * loopback port, sets `options.sidecarEndpoint`, calls this to get the
   * daemon's argv, starts it, waits for `readyNeedle`, and only then spawns the
   * PTY (whose buildArgs can reference `options.sidecarEndpoint`). The daemon is
   * disposed when the PTY exits. The daemon binary is `resolveBinary()`.
   *
   * Return null to spawn no sidecar (legacy in-process behavior).
   */
  buildSidecar?(options: ResolvedSpawnOptions): SidecarSpec | null;

  /**
   * Optional: attach a watcher to the PTY that handles provider-specific
   * startup prompts (e.g. CC's trust/channels prompts, Codex's sandbox warnings).
   * Called immediately after PTY spawn. The watcher should self-dispose.
   *
   * `onSettled`, when given, MUST be called exactly once when the watcher
   * reaches ANY terminal state — all dialogs handled, gave up, hard timeout,
   * or a PTY write failure (a silently dead PTY settles via the hard
   * timeout). The runtime uses it to start the prompt-delivery receipt
   * windows (which are meaningless while a startup dialog may still be
   * blocking the TUI); a watcher that never settles would leave that receipt
   * on its fallback timer.
   */
  attachStartupWatcher?(
    pty: PtyHandle,
    options: ResolvedSpawnOptions,
    onSettled?: () => void,
  ): void;

  /**
   * Optional: startup screens worth telling the operator about, whatever the
   * Auto-Trust setting. The runtime scans the PTY's early output (ANSI
   * stripped, whitespace removed on both sides) and pushes `message` as a
   * dashboard notice the first time `needle` appears. Use the CLI's exact
   * on-screen text, verified against a real render. Observability only —
   * nothing is typed into the PTY.
   */
  startupNotices?: ReadonlyArray<{ needle: string; message: string }>;

  /**
   * Optional: side-effect setup BEFORE the PTY process is spawned, called only
   * when the auto-trust setting is enabled. The motivating case is claude-code
   * pre-trusting the working directory in CC's own config so the trust dialog
   * never renders — dismissing it with keystrokes proved race-prone (the
   * ≥2.1.26x dialog defaults to "No, exit", and an Ink remount can reset the
   * selection between keys). MUST be best-effort: implementations swallow
   * their own errors; a failure here must never block a spawn — the startup
   * watcher remains the fallback for whatever still renders.
   *
   * `env` is the CHILD's fully-layered environment (base env + global
   * customEnvVars + per-agent preset), not the server's process.env — the
   * layers can legally relocate provider config (e.g. CLAUDE_CONFIG_DIR),
   * and setup must act on what the child will actually read.
   *
   * The result reports what setup established (see {@link WorkdirTrust});
   * the runtime copies it onto the options before the startup watcher attaches.
   */
  prepareSpawn?(
    options: ResolvedSpawnOptions,
    env: Record<string, string>,
  ): PrepareSpawnResult;

  /**
   * Optional: does a RESUMABLE session actually exist on disk for these options?
   *
   * The runtime calls this on the resume path BEFORE building args. When it
   * returns false, the runtime spawns a FRESH session (reusing the same
   * providerSessionId) instead of emitting the provider's resume flags —
   * preventing a doomed resume from crashing the agent and dropping it out of
   * the dashboard.
   *
   * Motivating case: Claude Code writes its session JSONL lazily (on the first
   * turn, not at session creation), so an agent that hasn't conversed yet has
   * no `--resume` target. Codex does NOT implement this hook — it resumes by
   * THREAD, not session, and has its own pre-flight (`hasResumableThread`)
   * which deliberately does not arm the onExit force-fresh net (ADR-100).
   *
   * Providers that omit this hook are treated as "always resumable" — the
   * runtime keeps its prior unconditional resume behavior for them.
   *
   * `env` is the CHILD's final environment (base + customEnvVars + env
   * preset), so a provider can look where the spawned process will actually
   * store its sessions (e.g. a preset-relocated CLAUDE_CONFIG_DIR).
   */
  /**
   * Optional: can this provider ADOPT a session started outside autonomOS
   * (resume it by the CLI's own id into a new managed record)? Separate from
   * `hasResumableSession`: a resume pre-flight alone is not a working adopt
   * path. Claude Code only, until Codex/Gemini adopt lands.
   */
  adoptsExternalSession?: boolean;

  hasResumableSession?(
    options: ResolvedSpawnOptions,
    env?: Record<string, string | undefined>,
  ): boolean;

  /**
   * Optional: THREAD-resume pre-flight for providers that resume by
   * `providerThreadId` (Codex). Return false when the thread has nothing saved
   * to resume — the runtime then clears the thread and spawns a fresh one
   * instead of a doomed resume. Codex writes its rollout lazily (first turn), so
   * a never-prompted agent's thread id points at a session that was never saved
   * ("No saved session found" on resume).
   *
   * Distinct from `hasResumableSession` ON PURPOSE: that hook also arms the
   * onExit force-fresh safety net, which for Codex would clear a REAL
   * conversation on any environmental resume crash (ADR-100). This one only
   * decides fresh-vs-resume up front.
   *
   * `env` is the AGENT's effective env (a preset may set its own CODEX_HOME).
   * Return false ONLY when positively sure nothing was saved; THROW when you
   * can't tell — the runtime then resumes (fails open), because a false "not
   * saved" would sever a real conversation.
   */
  hasResumableThread?(
    options: ResolvedSpawnOptions,
    env: Record<string, string | undefined>,
  ): boolean;

  /**
   * Optional: the permission a RESUMED thread actually runs, when it disagrees
   * with the record (`record`). A resumed Codex thread keeps its creation-time
   * approval/sandbox policy, so a record that says otherwise is corrected (and
   * the user told). Undefined = the record is consistent (or can't tell).
   */
  resumedThreadPermission?(
    options: ResolvedSpawnOptions,
    env: Record<string, string | undefined>,
    record: RuntimePermission,
  ): RuntimePermission | undefined;

  /**
   * Optional: true when changing permission `from` -> `to` CANNOT take effect
   * on a RESUMED conversation. Codex persists a thread's approval/sandbox
   * policy and rejects permission overrides on a remote resume, so the thread
   * keeps what it started with; the runtime then keeps the record on what the
   * process actually runs and tells the user.
   */
  resumeCannotApplyChange?(
    from: RuntimePermission,
    to: RuntimePermission,
  ): boolean;

  /**
   * Optional: install or check an integration that lives in the user's OWN
   * CLI config rather than in per-process flags (Antigravity CLI's global
   * plugin, ADR-170). Called on every spawn, after the env is final and before
   * the PTY starts. Returns notices for the operator (empty when nothing
   * changed). May throw: the runtime reports it and spawns anyway, since the
   * agent still works, only without status and autonomOS tools.
   */
  prepareIntegration?(
    env: Record<string, string>,
  ): string[] | Promise<string[]>;

  /**
   * Optional: OSC 9 desktop notifications the CLI writes to its terminal that
   * mean something no hook reports, each mapped to a Claude-Code-shaped event
   * the status machine already understands. Matched against the whole OSC 9
   * text, exactly as a real render showed it.
   */
  readonly osc9Events?: ReadonlyArray<{
    text: string;
    event: Readonly<Record<string, unknown>>;
  }>;

  /**
   * Optional: for a runtime whose hooks are global and whose conversation id
   * is learned after spawn (Antigravity CLI), read a raw hook event's
   * conversation facts. The hook route then accepts only events of the
   * conversation the agent is bound to (agents/conversationBinding.ts) and
   * stores that id as `providerThreadId`.
   */
  conversationOf?(raw: Record<string, unknown>): {
    id: string | undefined;
    /** This event starts a conversation (may bind or rebind the agent). */
    isStart: boolean;
    /** Directories the event says it ran in. */
    workspaces: string[];
  };

  /**
   * Optional: translate a native hook event into CC-shaped vocabulary so the
   * shared status derivation can consume it. Return null to drop the event
   * (e.g. streaming chunks with no lifecycle meaning). The returned object
   * must use CC event names (PreToolUse, PostToolUse, UserPromptSubmit, Stop,
   * SessionStart, SessionEnd, Notification, PermissionRequest, PreCompact,
   * PostCompact, SubagentStart, SubagentStop, PostToolUseFailure).
   */
  normalizeEvent?(raw: Record<string, unknown>): Record<string, unknown> | null;

  /**
   * Provider capabilities — what this backend supports.
   * Used by the dashboard to show feature availability.
   */
  readonly capabilities: ProviderCapabilities;
}

/**
 * SidecarSpec — describes a backend daemon the runtime starts before the PTY.
 * The daemon binary is the provider's `resolveBinary()`; only the argv and the
 * readiness signal differ per provider.
 */
export interface SidecarSpec {
  /** argv for the daemon (e.g. ["app-server", "--listen", "ws://127.0.0.1:PORT", ...]) */
  args: string[];
  /** Substring on the daemon's stdout/stderr that signals it is listening. */
  readyNeedle: string;
  /** Max ms to wait for readiness before failing the spawn. Default 12000. */
  readyTimeoutMs?: number;
}

/** What a provider can and can't do */
export interface ProviderCapabilities {
  /** Hook event count and whether hooks need one-time setup */
  hooks: {
    eventCount: number;
    /** True if hooks are injected per-session via flags/env (no setup needed) */
    perSession: boolean;
    /** True if a one-time install is required (e.g. Codex hooks.json) */
    requiresSetup: boolean;
  };
  /** Live busy/idle status reporting. Decoupled from `hooks` because not every
   *  provider sources status from a hook relay — Codex derives status from its
   *  app-server event stream, so it reports live status with zero hook events. */
  liveStatus: {
    supported: boolean;
    /** Where status comes from when supported. */
    method: "hooks" | "event-stream" | "none";
  };
  /** MCP channel server injection */
  mcp: {
    supported: boolean;
    /** True if MCP config is injected per-session via flags/env */
    perSession: boolean;
  };
  /** System prompt / context injection */
  systemPrompt: {
    supported: boolean;
    /** How the prompt is injected */
    method: "flag" | "prepend-to-prompt" | "none";
  };
  /** Inter-agent messaging */
  messaging: {
    /** Agent can call send() to message other agents */
    outbound: boolean;
    /** Agent can receive messages from other agents */
    inbound: boolean;
    /**
     * How inbound delivery works.
     * - "channels": live delivery via the agent's own MCP channel-server socket (Claude Code, Codex).
     * - "manual-queue": the agent has no live inbound path, so a message is QUEUED
     *   for human hand-delivery (injected into the PTY on a trigger, confirmed by a
     *   UserPromptSubmit hook). `inbound` stays false — it cannot receive live — but
     *   the router accepts-and-queues instead of failing loud (Gemini). See handoffQueue.ts.
     * - "pty-injection": reserved; no provider currently uses it.
     * - "none": no inbound path at all — the router fails loud.
     */
    /** `local-api`: the CLI's own local server (Antigravity CLI's language
     *  server, ADR-170), with a paste fallback. */
    inboundMethod:
      | "channels"
      | "manual-queue"
      | "pty-injection"
      | "local-api"
      | "none";
  };
  /** Can pre-set session ID at spawn time */
  presetSessionId: boolean;
  /** Can resume a previous session */
  sessionResume: boolean;
  /** Can fork a session */
  sessionFork: boolean;
  /** Can set agent display name at spawn time */
  agentNaming: boolean;
}

/**
 * SpawnOptions — generic options for creating an agent session.
 * Provider-agnostic. The provider's buildArgs() translates these
 * into CLI-specific flags.
 */
export interface SpawnOptions {
  workingDirectory: string;
  prompt?: string;
  /** Display name for the session */
  name?: string;
  /** Provider session ID to resume */
  resumeSessionId?: string;
  /** Provider session ID to fork from — child inherits parent's context */
  forkFrom?: string;
  /** The agent's permission setting in the runtime's own canonical values
   *  (ADR-115). What the provider builds its argv from. */
  permission?: RuntimePermission;
  /** Replace the default system prompt entirely */
  systemPrompt?: string;
  /** Append to the default system prompt */
  appendSystemPrompt?: string;
  cols?: number;
  rows?: number;
  /** Template used to spawn this agent (e.g. "team-lead") */
  template?: string;
  /** Manager agent name for org chart (e.g. "CEO@company") */
  manager?: string;
  /** Project scope (e.g. "autonomOS") */
  project?: string;
  /** Which provider to use (default: "claude-code") */
  provider?: string;
}

/**
 * What pre-spawn setup established about the working directory's trust, so the
 * startup watcher knows whether the provider's trust dialog can still render.
 *   - "trusted": the provider's config now marks this folder trusted (already
 *     did, or prepareSpawn just wrote it) — the dialog should not appear.
 *   - "declined": the config holds an explicit "no" for this folder, kept as
 *     is — the dialog WILL render.
 *   - "unknown": no config yet, unreadable, or the write failed.
 */
export type WorkdirTrust = "trusted" | "declined" | "unknown";

export interface PrepareSpawnResult {
  workdirTrust?: WorkdirTrust;
}

/**
 * ResolvedSpawnOptions — SpawnOptions after the orchestrator has resolved
 * defaults, generated IDs, and computed derived values. Passed to buildArgs().
 */
export interface ResolvedSpawnOptions extends SpawnOptions {
  /** The resolved permission (ADR-168) — always set; providers build argv
   *  from it and nothing else. */
  permission: RuntimePermission;
  /** Pre-generated session ID (autonomOS internal) */
  sessionId: string;
  /** Resolved agent display name */
  agentName: string;
  /** Resolved working directory (~ expanded) */
  cwd: string;
  /** Provider session ID (for resume/fork tracking) */
  providerSessionId: string;
  /** Whether the autonomOS channel server MCP should be injected */
  injectChannelServer: boolean;
  /** Absolute path to the channel server script */
  channelServerScript: string;
  /** autonomOS server port (public listener) */
  serverPort: string;
  /**
   * Filesystem path of the internal control socket (ADR-055 PR B). The agent's
   * channel server dials the gateway as `ws+unix://<socketPath>:/ws/gateway`.
   */
  socketPath: string;
  /**
   * Public REST base (`http://localhost:<serverPort>`) for the channel server's
   * create_agent/kill_agent/schedules calls, which stay on the public listener.
   * Decoupled from the gateway WS URL (ADR-055 PR B), which is now a socket.
   */
  apiUrl: string;
  /**
   * ws:// endpoint of the provider's sidecar daemon, set by the runtime before
   * buildSidecar/buildArgs when the provider declares buildSidecar. The daemon
   * listens here (`--listen`) and the PTY/gateway connect here (`--remote`).
   */
  sidecarEndpoint?: string;

  /**
   * The persisted conversation id to resume, for runtimes that learn it after
   * spawn: Codex's thread (`codex resume <threadId> --remote` instead of a
   * fresh, empty thread) and Antigravity CLI's conversation
   * (`agy --conversation <id>`). Undefined on first spawn.
   */
  providerThreadId?: string;

  /**
   * Exactly the vars this agent's env preset injected (ADR-067), set by the
   * runtime before buildArgs. Lets a provider tell a deliberate per-agent
   * choice (a preset's GEMINI_API_KEY) from one merely inherited from the
   * operator's environment. Undefined without a preset.
   */
  presetEnv?: Readonly<Record<string, string>>;

  /**
   * Set by the runtime from prepareSpawn's result, before the startup watcher
   * attaches. Undefined when prepareSpawn didn't run (auto-trust off) or the
   * provider has none.
   */
  workdirTrust?: WorkdirTrust;
}
