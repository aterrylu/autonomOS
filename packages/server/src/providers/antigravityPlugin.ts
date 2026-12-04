/**
 * The autonomOS plugin for Antigravity CLI (agy), ADR-167.
 *
 * agy loads hooks and MCP servers only from files: `--settings` refuses
 * `hooks`/`mcpServers`/`plugins`, `--add-dir` makes OUR directory the agent's
 * command cwd (agy sorts workspaces alphabetically), and `--agent` replaces
 * agy's system prompt. So autonomOS installs ONE global plugin into the
 * user's agy config: `~/.gemini/config/plugins/autonomos/` (measured on agy
 * 1.5.23).
 *
 * Because it is global, every agy the user runs loads it too, so the plugin is
 * built to be INERT outside an autonomOS spawn:
 *   - the hook relay and the MCP launcher act only when AUTONOMOS_AGY_SESSION
 *     equals AUTONOMOS_SESSION_ID — both set only by our spawn (buildEnv);
 *   - the relay prints NOTHING, ever: agy treats a PreToolUse hook that prints
 *     `{}` (or any JSON without a decision) as a DENY, so an echoed curl
 *     response would block every tool call;
 *   - the files hold nothing instance-specific (socket, port, script path, all
 *     come from the agent's env), so two autonomOS servers on one machine
 *     (dev and prod, a QA instance) install byte-identical files and never
 *     fight over them.
 *
 * Installing is deliberate and visible: it happens when an agy agent is first
 * spawned, is logged, and reported once as a dashboard notice. It is
 * idempotent (unchanged files are not rewritten), versioned (a newer server
 * upgrades the files), never touches another plugin, and never overwrites a
 * directory it didn't create. `removeAntigravityPlugin` undoes it.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { HOOK_CMD } from "./shared.js";

/** Bump when any generated file changes. */
export const AGY_PLUGIN_VERSION = 1;
export const AGY_PLUGIN_NAME = "autonomos";
/** Our ownership marker. A plugin dir without it is not ours to touch. */
const MANIFEST = "autonomos-managed.json";

/** The agy hook events we relay (agy's own names, measured on 1.5.23). */
export const AGY_HOOK_EVENTS = [
  "SessionStart",
  "PreInvocation",
  "PostInvocation",
  "PreToolUse",
  "PostToolUse",
  "Stop",
] as const;

/** Events agy matches by tool name; they take `{matcher, hooks}` entries. */
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse"]);

/** agy's config root for a HOME (`--gemini_dir` is not used). */
export function agyConfigDir(home: string): string {
  return join(home, ".gemini", "config");
}

export function agyPluginDir(home: string): string {
  return join(agyConfigDir(home), "plugins", AGY_PLUGIN_NAME);
}

/**
 * The relay. Gate first: outside an autonomOS spawn it drains stdin and exits
 * 0 with no output, which agy reads as "no opinion". Inside one it POSTs the
 * payload over the internal socket (HOOK_CMD) with curl's output discarded.
 * Exit 0 always: a non-zero hook can block agy's turn.
 */
export function relayScript(): string {
  return [
    "#!/bin/sh",
    `# autonomOS hook relay for Antigravity CLI (managed file, plugin v${AGY_PLUGIN_VERSION}).`,
    "# Prints NOTHING: agy treats a PreToolUse hook that prints {} as a deny.",
    "# Inert unless this agy was spawned by autonomOS. Remove the whole plugin",
    `# directory to uninstall; autonomOS recreates it on its next agy spawn.`,
    'if [ -z "$AUTONOMOS_AGY_SESSION" ] || [ "$AUTONOMOS_AGY_SESSION" != "$AUTONOMOS_SESSION_ID" ]; then',
    "  cat >/dev/null 2>&1",
    "  exit 0",
    "fi",
    `${HOOK_CMD} >/dev/null 2>&1`,
    "exit 0",
    "",
  ].join("\n");
}

/**
 * The MCP launcher. Inside an autonomOS spawn it runs the channel server named
 * by the agent's env. Anywhere else it answers as an empty MCP server (no
 * tools), so the user's own agy shows nothing broken.
 */
export function mcpGateScript(): string {
  return `// autonomOS MCP launcher for Antigravity CLI (managed file, plugin v${AGY_PLUGIN_VERSION}).
// Runs the autonomOS channel server only inside an autonomOS-spawned agy;
// anywhere else it is an empty MCP server with no tools.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const e = process.env;
const ours =
  e.AUTONOMOS_AGY_SESSION &&
  e.AUTONOMOS_AGY_SESSION === e.AUTONOMOS_SESSION_ID &&
  e.AUTONOMOS_CHANNEL_SERVER_SCRIPT;

if (ours) {
  const child = spawn(process.execPath, [e.AUTONOMOS_CHANNEL_SERVER_SCRIPT], {
    stdio: "inherit",
  });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(sig, () => child.kill(sig));
  }
  child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
} else {
  const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
  createInterface({ input: process.stdin }).on("line", (line) => {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    if (req?.id === undefined) return; // a notification: nothing to answer
    if (req.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: req.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "autonomos", version: "inactive" },
        },
      });
    } else if (req.method === "tools/list") {
      send({ jsonrpc: "2.0", id: req.id, result: { tools: [] } });
    } else if (req.method === "ping") {
      send({ jsonrpc: "2.0", id: req.id, result: {} });
    } else {
      send({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: "autonomOS is not active here" },
      });
    }
  });
}
`;
}

/** Every file the plugin consists of, by name. Pure. */
export function agyPluginFiles(pluginDir: string): Record<string, string> {
  const relay = join(pluginDir, "relay.sh");
  const entry = { type: "command", command: relay, timeout: 5 };
  const hooks = Object.fromEntries(
    AGY_HOOK_EVENTS.map((e) => [
      e,
      TOOL_EVENTS.has(e) ? [{ matcher: "*", hooks: [entry] }] : [entry],
    ]),
  );
  return {
    "plugin.json": `${JSON.stringify({ name: AGY_PLUGIN_NAME }, null, 2)}\n`,
    "hooks.json": `${JSON.stringify({ [AGY_PLUGIN_NAME]: hooks }, null, 2)}\n`,
    "mcp_config.json": `${JSON.stringify(
      {
        mcpServers: {
          [AGY_PLUGIN_NAME]: {
            command: "node",
            args: [join(pluginDir, "mcp-gate.mjs")],
          },
        },
      },
      null,
      2,
    )}\n`,
    "relay.sh": relayScript(),
    "mcp-gate.mjs": mcpGateScript(),
    [MANIFEST]: `${JSON.stringify(
      {
        managedBy: "autonomOS",
        version: AGY_PLUGIN_VERSION,
        note: "Installed by autonomOS so its Antigravity CLI agents report status and get autonomOS tools. Inert in agy sessions autonomOS didn't start. Delete this directory to remove it.",
      },
      null,
      2,
    )}\n`,
  };
}

export type PluginInstallOutcome =
  /** Files already current: nothing written. */
  | { kind: "current"; dir: string }
  /** Files written (first install or an upgrade). */
  | { kind: "installed"; dir: string; from?: number }
  /** A plugin named autonomos exists that we didn't create: left alone. */
  | { kind: "foreign"; dir: string }
  /** The user disabled the plugin in agy's config: left disabled. */
  | { kind: "disabled"; dir: string };

function writeAtomic(path: string, content: string, mode: number): void {
  const tmp = `${path}.autonomos-tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, path);
}

function readManifestVersion(dir: string): number | undefined {
  try {
    const m = JSON.parse(readFileSync(join(dir, MANIFEST), "utf-8"));
    return m?.managedBy === "autonomOS" && typeof m.version === "number"
      ? m.version
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn the plugin on in agy's `config.json` only if the user never decided:
 * an explicit `enabled: false` is the user's choice and wins. Every other key
 * (other plugins, other settings) is preserved as read.
 */
function ensureEnabled(home: string): "enabled" | "disabled" {
  const path = join(agyConfigDir(home), "config.json");
  let config: Record<string, unknown> = {};
  if (existsSync(path)) {
    const raw = readFileSync(path, "utf-8");
    // Unparseable: never rewrite a file we can't read back faithfully.
    config = JSON.parse(raw) as Record<string, unknown>;
  }
  const plugins =
    config.plugins && typeof config.plugins === "object"
      ? (config.plugins as Record<string, unknown>)
      : {};
  const ours = plugins[AGY_PLUGIN_NAME] as { enabled?: unknown } | undefined;
  if (ours && ours.enabled === false) return "disabled";
  if (ours && ours.enabled === true) return "enabled";
  const next = {
    ...config,
    plugins: { ...plugins, [AGY_PLUGIN_NAME]: { ...ours, enabled: true } },
  };
  mkdirSync(agyConfigDir(home), { recursive: true });
  writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`, 0o600);
  return "enabled";
}

/**
 * Install or upgrade the plugin under `home`. Idempotent. Throws on an I/O
 * error (the caller reports it and spawns without status/MCP).
 */
export function ensureAntigravityPlugin(home: string): PluginInstallOutcome {
  const dir = agyPluginDir(home);
  const had = existsSync(dir);
  const from = had ? readManifestVersion(dir) : undefined;
  if (had && from === undefined) return { kind: "foreign", dir };

  const files = agyPluginFiles(dir);
  let wrote = false;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    let current: string | undefined;
    try {
      current = readFileSync(path, "utf-8");
    } catch {
      current = undefined;
    }
    if (current === content) continue;
    writeAtomic(path, content, name === "relay.sh" ? 0o700 : 0o600);
    wrote = true;
  }
  if (ensureEnabled(home) === "disabled") return { kind: "disabled", dir };
  return wrote ? { kind: "installed", dir, from } : { kind: "current", dir };
}

/**
 * Remove the plugin (and only our entry in agy's config.json). Refuses a
 * directory we didn't create. Returns false when nothing of ours was there.
 */
export function removeAntigravityPlugin(home: string): boolean {
  const dir = agyPluginDir(home);
  let removed = false;
  if (existsSync(dir)) {
    if (readManifestVersion(dir) === undefined) {
      throw new Error(
        `${dir} was not created by autonomOS; leaving it in place`,
      );
    }
    rmSync(dir, { recursive: true, force: true });
    removed = true;
  }
  const path = join(agyConfigDir(home), "config.json");
  if (existsSync(path)) {
    const config = JSON.parse(readFileSync(path, "utf-8")) as Record<
      string,
      unknown
    >;
    const plugins = config.plugins as Record<string, unknown> | undefined;
    if (plugins && AGY_PLUGIN_NAME in plugins) {
      const { [AGY_PLUGIN_NAME]: _ours, ...rest } = plugins;
      writeAtomic(
        path,
        `${JSON.stringify({ ...config, plugins: rest }, null, 2)}\n`,
        0o600,
      );
      removed = true;
    }
  }
  return removed;
}
