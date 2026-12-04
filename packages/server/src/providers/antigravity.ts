/**
 * Antigravity CLI provider (`agy`, Google's successor to Gemini CLI for
 * individual accounts). ADR-167. Everything below was measured on agy 1.5.23.
 *
 * How it differs from gemini-cli:
 * - Hooks + MCP come from ONE global plugin in the user's agy config
 *   (antigravityPlugin.ts): agy refuses `hooks`/`mcpServers` in `--settings`.
 *   The plugin is inert unless this spawn's env says it's ours.
 * - Everything else is per process through `--settings` (a JSON object of
 *   settings.json keys, never saved): trust, permissions, rendering.
 * - No way to preset a conversation id: the agent learns it at the first
 *   SessionStart (agents/conversationBinding.ts) and stores it as
 *   `providerThreadId`; a respawn resumes it with `--conversation <id>`.
 * - System prompt prepended to the prompt (no append flag; `--agent` would
 *   REPLACE agy's own system prompt and drop its edit/run tools).
 */

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentProvider, ResolvedSpawnOptions } from "@autonomos/core";
import { CHANNEL_SERVER_SCRIPT, STATUSLINE_SCRIPT } from "../scriptPaths.js";
import { getSettings } from "../settings.js";
import { agyInboundFlags, prepareAgyInbound } from "./agyInbound.js";
import { ensureAntigravityPlugin } from "./antigravityPlugin.js";
import {
  buildBaseEnv,
  buildSystemPrompt,
  commonBinaryCandidates,
  effectivePermission,
  resolveBinaryFromCandidates,
  shQuote,
} from "./shared.js";

/**
 * agy's hook event → the Claude-Code-shaped event the status machine reads.
 * PreInvocation fires before EVERY model call of a turn; only the first
 * (`invocationNum` 0) is the user's prompt being submitted.
 */
const AGY_TO_CC_EVENT: Record<string, string> = {
  SessionStart: "SessionStart",
  PreToolUse: "PreToolUse",
  PostToolUse: "PostToolUse",
  Stop: "Stop",
};

/** agy events we drop on purpose (everything else unmapped is drift). */
const INTENTIONAL_DROPS = new Set(["PostInvocation"]);

const binaryCache = { path: null as string | null };

/** The settings agy reads for this spawn, as one `--settings` JSON object. */
export function agySettings(
  options: ResolvedSpawnOptions,
  autoTrust: boolean,
  statusLine: boolean,
): Record<string, unknown> {
  const p = effectivePermission("antigravity", options).values;
  const settings: Record<string, unknown> = {
    // agy's docs: `agentMode: ""` selects default. Unset would NOT: since
    // 1.5.7 an unset agentMode starts in `auto` where auto is available.
    agentMode: p.agentMode === "default" ? "" : p.agentMode,
    toolPermission: p.toolPermission,
    // Inline, whatever the user's own setting: the whole TUI on the alternate
    // screen leaves xterm.js no scrollback for the wheel (ADR-135).
    altScreenMode: "default",
    // agy wipes the scrollback on every resize by default, which strands a
    // pane scrolled into the history (the ADR-087 class).
    clearScrollbackOnResize: false,
    // OSC 9 "needs tool confirmation" / "ready for input": the only signal
    // agy gives while an approval dialog is open (no hook fires).
    notifications: true,
  };
  // An env preset that sets GEMINI_API_KEY means "this agent uses an API
  // key": agy needs modelProvider for that, which env can't carry (agy
  // ignores the key alone). Only the PRESET's key counts: one inherited from
  // the operator's shell must not quietly move agents off their Google login.
  if (options.presetEnv?.GEMINI_API_KEY) settings.modelProvider = "gemini";
  // Process-scoped trust: no dialog, and settings.json is not written.
  if (autoTrust) settings.trustedWorkspaces = [options.cwd];
  if (statusLine) {
    // agy's statusline payload is Claude-Code-shaped (session_id, model,
    // context_window), so the same renderer works.
    settings.statusLine = {
      type: "command",
      command: `node ${shQuote(STATUSLINE_SCRIPT)}`,
    };
  }
  return settings;
}

/** agy's conversation store for a HOME. */
export function agyConversationsDir(home: string): string {
  return join(home, ".gemini", "antigravity-cli", "conversations");
}

export const antigravityProvider: AgentProvider = {
  name: "antigravity",
  displayName: "Antigravity CLI",

  capabilities: {
    hooks: { eventCount: 6, perSession: false, requiresSetup: true },
    liveStatus: { supported: true, method: "hooks" },
    mcp: { supported: true, perSession: false },
    systemPrompt: { supported: true, method: "prepend-to-prompt" },
    // Inbound through agy's own language server, with a paste fallback
    // (gateway/agyControl.ts).
    messaging: {
      outbound: true,
      inbound: true,
      inboundMethod: "local-api",
    },
    presetSessionId: false,
    sessionResume: true,
    sessionFork: false,
    agentNaming: false,
  },

  startupNotices: [
    {
      // agy 1.5.23 with no saved sign-in and no API key.
      needle: "Authentication required",
      message:
        "Antigravity CLI is waiting for you to sign in. Open its terminal and finish the Google sign-in there, or run `agy` once in your own terminal to sign in.",
    },
    {
      // Only renders with Auto-Trust off (otherwise trustedWorkspaces skips it).
      needle: "Do you trust the contents of this project?",
      message:
        "Antigravity CLI is asking whether to trust this folder. Answer in its terminal, or turn on Auto-Trust in Settings to skip this.",
    },
  ],

  // No hook fires while agy's approval dialog is open; with
  // `notifications: true` it writes this OSC 9 instead (agy 1.5.23, raw PTY).
  osc9Events: [
    {
      text: "Antigravity CLI needs tool confirmation",
      event: {
        hook_event_name: "Notification",
        notification_type: "permission_prompt",
        message: "Antigravity CLI needs tool confirmation",
      },
    },
  ],

  resolveBinary(): string {
    return resolveBinaryFromCandidates(
      "agy",
      commonBinaryCandidates("agy"),
      binaryCache,
    );
  },

  /**
   * Is the conversation saved? `agy --conversation <unknown id>` silently
   * opens a BLANK session (measured), so resuming blind would look like a
   * resume while losing the history. Each conversation is one SQLite file.
   * False only when positively absent; throws when it can't tell.
   */
  hasResumableThread(
    options: ResolvedSpawnOptions,
    env: Record<string, string | undefined>,
  ): boolean {
    if (!options.providerThreadId) return false;
    const dir = agyConversationsDir(env.HOME || homedir());
    if (!existsSync(dir)) return false;
    return readdirSync(dir).includes(`${options.providerThreadId}.db`);
  },

  buildArgs(options: ResolvedSpawnOptions): string[] {
    const settings = getSettings();
    const args = [
      "--settings",
      JSON.stringify(
        agySettings(
          options,
          settings.autoTrust !== false,
          settings.statusLine?.enabled !== false,
        ),
      ),
    ];
    // This spawn's inbound token + log file (minted in prepareIntegration).
    args.push(...agyInboundFlags(options.sessionId));
    if (options.providerThreadId) {
      args.push("--conversation", options.providerThreadId);
    }
    if (options.prompt) {
      const systemContext = buildSystemPrompt(
        options.systemPrompt,
        options.appendSystemPrompt,
      );
      args.push("-i", `${systemContext}\n\n---\n\n${options.prompt}`);
    }
    return args;
  },

  buildEnv(sessionId: string, agentName: string): Record<string, string> {
    const env = buildBaseEnv(sessionId, agentName);
    // The plugin's gate: its relay and MCP launcher act only when this equals
    // AUTONOMOS_SESSION_ID. An agy the user starts has neither.
    env.AUTONOMOS_AGY_SESSION = sessionId;
    // What the channel server needs. Carried by the AGENT's env rather than
    // the plugin files, so the files stay identical across autonomOS servers.
    // agy passes its env to MCP servers unfiltered (measured, incl. *TOKEN*).
    env.AUTONOMOS_SERVER_URL = `ws+unix://${env.AUTONOMOS_INTERNAL_SOCKET}:/ws/gateway`;
    env.AUTONOMOS_API_URL = env.AUTONOMOS_SERVER;
    env.AUTONOMOS_CHANNEL_SERVER_SCRIPT = CHANNEL_SERVER_SCRIPT;
    return env;
  },

  prepareIntegration(env: Record<string, string>): string[] {
    // Inbound first: it never throws for a missing plugin, and a message
    // queued across a restart needs this process's token.
    const notices = env.AUTONOMOS_SESSION_ID
      ? prepareAgyInbound(env.AUTONOMOS_SESSION_ID, this.resolveBinary())
      : [];
    const home = env.HOME || homedir();
    const outcome = ensureAntigravityPlugin(home);
    return [...notices, ...pluginNotices(outcome)];
  },

  conversationOf(raw: Record<string, unknown>) {
    return conversationFacts(raw);
  },

  normalizeEvent(raw: Record<string, unknown>): Record<string, unknown> | null {
    return normalizeAgyEvent(raw);
  },
};

function pluginNotices(
  outcome: ReturnType<typeof ensureAntigravityPlugin>,
): string[] {
  switch (outcome.kind) {
    case "installed":
      console.log(
        `[antigravity] ${outcome.from === undefined ? "installed" : `upgraded (v${outcome.from} →)`} the autonomOS plugin at ${outcome.dir}`,
      );
      return [
        `Installed the autonomOS plugin for Antigravity CLI at ${outcome.dir}. It lets agy agents report status and use autonomOS tools, and does nothing in agy sessions autonomOS didn't start. To remove it, delete that folder.`,
      ];
    case "foreign":
      return [
        `${outcome.dir} exists but wasn't created by autonomOS, so it was left alone. This Antigravity CLI agent runs without status updates or autonomOS tools; move that folder away and respawn to fix it.`,
      ];
    case "disabled":
      return [
        "The autonomOS plugin is disabled in your Antigravity CLI config (agy plugin disable autonomos), so this agent runs without status updates or autonomOS tools. Run `agy plugin enable autonomos` and respawn to turn it back on.",
      ];
    default:
      return [];
  }
}

function conversationFacts(raw: Record<string, unknown>) {
  const id = raw.conversationId;
  const ws = raw.workspacePaths;
  return {
    id: typeof id === "string" && id ? id : undefined,
    isStart: raw.hookEventName === "SessionStart",
    workspaces: [
      ...(Array.isArray(ws)
        ? ws.filter((w): w is string => typeof w === "string")
        : []),
      ...(typeof raw.cwd === "string" ? [raw.cwd] : []),
    ],
  };
}

function normalizeAgyEvent(
  raw: Record<string, unknown>,
): Record<string, unknown> | null {
  const native = raw.hookEventName;
  if (typeof native !== "string") {
    console.warn(
      "[antigravity] dropping malformed hook event (no hookEventName)",
    );
    return null;
  }
  if (native === "PreInvocation") {
    // Only the turn's first model call is the prompt arriving.
    return raw.invocationNum === 0
      ? { ...raw, hook_event_name: "UserPromptSubmit" }
      : null;
  }
  const mapped = AGY_TO_CC_EVENT[native];
  if (!mapped) {
    if (!INTENTIONAL_DROPS.has(native)) {
      console.warn(
        `[antigravity] dropping unknown hook event: ${native} (possible vocabulary drift — update AGY_TO_CC_EVENT)`,
      );
    }
    return null;
  }
  const out: Record<string, unknown> = { ...raw, hook_event_name: mapped };
  const call = raw.toolCall as { name?: unknown; args?: unknown } | undefined;
  if (call && typeof call === "object") {
    out.tool_name = call.name;
    // agy's own argument names → the fields the tool chip reads.
    const args =
      call.args && typeof call.args === "object"
        ? (call.args as Record<string, unknown>)
        : {};
    const path = args.TargetFile ?? args.AbsolutePath ?? args.FilePath;
    out.tool_input = {
      ...args,
      ...(typeof args.CommandLine === "string"
        ? { command: args.CommandLine }
        : {}),
      ...(typeof path === "string" ? { file_path: path } : {}),
    };
  }
  if (native === "PostToolUse" && typeof raw.error === "string" && raw.error) {
    out.hook_event_name = "PostToolUseFailure";
  }
  return out;
}

export function _resetBinaryCacheForTesting(): void {
  binaryCache.path = null;
}
