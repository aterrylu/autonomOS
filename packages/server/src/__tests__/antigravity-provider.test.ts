// Must stay the first import: isolates HOME before shared.ts reads it.
import "./helpers/isolated-home-first.js";

/**
 * Antigravity CLI provider (ADR-170). Everything agy-specific that can be
 * checked without agy: the global plugin's gate and its silence, install
 * idempotence and ownership, conversation binding, the hook vocabulary, the
 * `--settings` argv, the resume pre-flight and the OSC 9 scanner.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  defaultRuntimePermission,
  type ResolvedSpawnOptions,
} from "@autonomos/core";
import { bindConversation } from "../agents/conversationBinding.js";
import { createOsc9Scanner } from "../agents/oscNotifications.js";
import {
  agyConversationsDir,
  agySettings,
  antigravityProvider,
} from "../providers/antigravity.js";
import {
  AGY_HOOK_EVENTS,
  AGY_PLUGIN_VERSION,
  agyConfigDir,
  agyPluginDir,
  ensureAntigravityPlugin,
  removeAntigravityPlugin,
} from "../providers/antigravityPlugin.js";
import { agySettingValue } from "../runtimeProbe.js";
import { setInternalSocketPath, setServerPort } from "../serverState.js";

// buildEnv reads the control plane's addresses (never dialed here).
setServerPort(53918);
setInternalSocketPath("/tmp/aos-test/control.sock");

const ID = "8d0c5d4e-5b1f-4f0e-9a51-2a8e4b3c1f00";
const CONV = "c0ffee00-1111-4222-8333-444455556666";
const scratch = mkdtempSync(join(tmpdir(), "aos-agy-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const freshHome = () => {
  const h = join(scratch, `h${n++}`);
  mkdirSync(h);
  return h;
};

const opts = (o: Partial<ResolvedSpawnOptions> = {}) =>
  ({
    workingDirectory: "/w/a",
    cwd: "/w/a",
    sessionId: ID,
    agentName: "a",
    providerSessionId: ID,
    injectChannelServer: false,
    channelServerScript: "/x",
    serverPort: "1",
    socketPath: "/x",
    apiUrl: "http://x",
    permission: defaultRuntimePermission("antigravity"),
    ...o,
  }) as ResolvedSpawnOptions;

// ── The plugin's relay: gated, and SILENT ─────────────────────────────────

/** Run relay.sh as agy would: event JSON on stdin, our env (or none). */
function runRelay(
  relay: string,
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    const child = execFile(
      "/bin/sh",
      [relay],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } },
      (err, stdout, stderr) =>
        resolve({
          stdout,
          stderr,
          code:
            err && typeof (err as { code?: unknown }).code === "number"
              ? (err as { code: number }).code
              : 0,
        }),
    );
    child.stdin?.end(JSON.stringify({ hookEventName: "Stop" }));
  });
}

/** A live hook endpoint that answers with a body, like ours does: whatever
 *  reaches it is recorded, and curl prints the body unless it's swallowed. */
async function withHookEndpoint(
  fn: (sock: string, got: string[]) => Promise<void>,
): Promise<void> {
  const sock = join(scratch, `s${n++}.sock`);
  const got: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      got.push(
        `${req.url} ${req.headers["x-agent-token"]} ppid=${req.headers["x-hook-ppid"]} ${body}`,
      );
      res.setHeader("content-type", "application/json");
      res.end('{"ok":true,"event":"Stop"}');
    });
  });
  await new Promise<void>((r) => server.listen(sock, r));
  try {
    await fn(sock, got);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

describe("relay.sh", () => {
  it("relays our own agent's events and prints NOTHING (agy reads `{}` on stdout as a deny)", async () => {
    const home = freshHome();
    ensureAntigravityPlugin(home);
    const relay = join(agyPluginDir(home), "relay.sh");
    await withHookEndpoint(async (sock, got) => {
      const r = await runRelay(relay, {
        AUTONOMOS_SESSION_ID: ID,
        AUTONOMOS_AGY_SESSION: ID,
        AUTONOMOS_AGENT_TOKEN: "tok",
        AUTONOMOS_INTERNAL_SOCKET: sock,
      });
      assert.equal(got.length, 1, "the event reached the hook endpoint");
      assert.match(got[0], new RegExp(`^/api/hooks/${ID} tok `));
      // Its parent's pid (here: this test process), for the binding check.
      assert.match(got[0], new RegExp(` ppid=${process.pid} `));
      assert.equal(r.stdout, "", "stdout must stay empty");
      assert.equal(r.code, 0);
    });
  });

  it("is inert in an agy autonomOS didn't start, and for another agent's id", async () => {
    const home = freshHome();
    ensureAntigravityPlugin(home);
    const relay = join(agyPluginDir(home), "relay.sh");
    await withHookEndpoint(async (sock, got) => {
      for (const env of <Record<string, string>[]>[
        {},
        { AUTONOMOS_SESSION_ID: ID },
        { AUTONOMOS_SESSION_ID: ID, AUTONOMOS_AGY_SESSION: "someone-else" },
      ]) {
        const r = await runRelay(relay, {
          ...env,
          AUTONOMOS_INTERNAL_SOCKET: sock,
        });
        assert.deepEqual(
          r,
          { stdout: "", stderr: "", code: 0 },
          JSON.stringify(env),
        );
      }
      assert.deepEqual(got, [], "nothing may reach the endpoint");
    });
  });
});

// ── Install, upgrade, ownership, removal ──────────────────────────────────

describe("ensureAntigravityPlugin", () => {
  it("installs every hook event, enables itself, then is a no-op", () => {
    const home = freshHome();
    const first = ensureAntigravityPlugin(home);
    assert.equal(first.kind, "installed");
    const dir = agyPluginDir(home);
    const hooks = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf-8"));
    assert.deepEqual(
      Object.keys(hooks.autonomos).sort(),
      [...AGY_HOOK_EVENTS].sort(),
    );
    assert.equal(statSync(join(dir, "relay.sh")).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, "hooks.json")).mode & 0o777, 0o600);
    const config = JSON.parse(
      readFileSync(join(agyConfigDir(home), "config.json"), "utf-8"),
    );
    assert.equal(config.plugins.autonomos.enabled, true);
    assert.equal(ensureAntigravityPlugin(home).kind, "current");
  });

  it("keeps the user's other plugins and settings in config.json", () => {
    const home = freshHome();
    mkdirSync(agyConfigDir(home), { recursive: true });
    const path = join(agyConfigDir(home), "config.json");
    writeFileSync(
      path,
      JSON.stringify({ theme: "dark", plugins: { other: { enabled: true } } }),
    );
    ensureAntigravityPlugin(home);
    const config = JSON.parse(readFileSync(path, "utf-8"));
    assert.equal(config.theme, "dark");
    assert.deepEqual(config.plugins.other, { enabled: true });
    assert.equal(config.plugins.autonomos.enabled, true);
  });

  it("an explicit disable is the user's choice: left off, and reported", () => {
    const home = freshHome();
    mkdirSync(agyConfigDir(home), { recursive: true });
    const path = join(agyConfigDir(home), "config.json");
    writeFileSync(
      path,
      JSON.stringify({ plugins: { autonomos: { enabled: false } } }),
    );
    assert.equal(ensureAntigravityPlugin(home).kind, "disabled");
    assert.equal(
      JSON.parse(readFileSync(path, "utf-8")).plugins.autonomos.enabled,
      false,
    );
  });

  it("never touches a folder of that name it didn't create", () => {
    const home = freshHome();
    const dir = agyPluginDir(home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plugin.json"), '{"name":"mine"}');
    assert.equal(ensureAntigravityPlugin(home).kind, "foreign");
    assert.equal(
      readFileSync(join(dir, "plugin.json"), "utf-8"),
      '{"name":"mine"}',
    );
    assert.throws(
      () => removeAntigravityPlugin(home),
      /not created by autonomOS/,
    );
    assert.ok(existsSync(join(dir, "plugin.json")));
  });

  it("repairs a hand-edited file of ours", () => {
    const home = freshHome();
    ensureAntigravityPlugin(home);
    const relay = join(agyPluginDir(home), "relay.sh");
    writeFileSync(relay, "echo '{}'\n");
    assert.equal(ensureAntigravityPlugin(home).kind, "installed");
    assert.doesNotMatch(readFileSync(relay, "utf-8"), /^echo/m);
  });

  it("removal deletes the folder and only our config entry", () => {
    const home = freshHome();
    ensureAntigravityPlugin(home);
    const path = join(agyConfigDir(home), "config.json");
    const config = JSON.parse(readFileSync(path, "utf-8"));
    config.plugins.other = { enabled: true };
    writeFileSync(path, JSON.stringify(config));
    assert.equal(removeAntigravityPlugin(home), true);
    assert.equal(existsSync(agyPluginDir(home)), false);
    const after = JSON.parse(readFileSync(path, "utf-8"));
    assert.equal(after.plugins.autonomos, undefined);
    assert.deepEqual(after.plugins.other, { enabled: true });
  });

  it("an install interrupted halfway is still ours: the next spawn repairs it", () => {
    const home = freshHome();
    const dir = agyPluginDir(home);
    // The first install dies writing relay.sh (a full disk, a kill). Patch
    // the CJS fs object; syncBuiltinESMExports carries it to the named import.
    const fs = createRequire(import.meta.url)(
      "node:fs",
    ) as typeof import("node:fs");
    const real = fs.writeFileSync;
    fs.writeFileSync = ((
      path: import("node:fs").PathOrFileDescriptor,
      ...rest: never[]
    ) => {
      if (String(path).includes("relay.sh")) throw new Error("ENOSPC (test)");
      return (real as (...a: unknown[]) => void)(path, ...rest);
    }) as typeof fs.writeFileSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => ensureAntigravityPlugin(home), /ENOSPC/);
    } finally {
      fs.writeFileSync = real;
      syncBuiltinESMExports();
    }
    assert.ok(existsSync(dir), "precondition: a partial folder was left");
    const again = ensureAntigravityPlugin(home);
    assert.equal(again.kind, "installed", "not mistaken for a foreign folder");
    assert.match(readFileSync(join(dir, "relay.sh"), "utf-8"), /^#!\/bin\/sh/);
  });

  it("an empty folder (an install that died before its first write) is ours", () => {
    const home = freshHome();
    mkdirSync(agyPluginDir(home), { recursive: true });
    assert.equal(ensureAntigravityPlugin(home).kind, "installed");
  });

  it("another server's in-flight tmp file never collides with ours", () => {
    const home = freshHome();
    ensureAntigravityPlugin(home);
    const dir = agyPluginDir(home);
    writeFileSync(join(dir, "hooks.json"), "{}\n"); // forces a rewrite
    // The old fixed name: another server mid-write holds it.
    mkdirSync(join(dir, "hooks.json.autonomos-tmp"));
    assert.equal(ensureAntigravityPlugin(home).kind, "installed");
    assert.ok(existsSync(join(dir, "hooks.json")));
    assert.deepEqual(
      readdirSync(dir).filter(
        (f) => f.endsWith(".autonomos-tmp") && f !== "hooks.json.autonomos-tmp",
      ),
      [],
      "no tmp file of ours left behind",
    );
  });

  it("an older server never downgrades a newer plugin", () => {
    const home = freshHome();
    ensureAntigravityPlugin(home);
    const dir = agyPluginDir(home);
    const manifest = join(dir, "autonomos-managed.json");
    const m = JSON.parse(readFileSync(manifest, "utf-8"));
    m.version = AGY_PLUGIN_VERSION + 1;
    writeFileSync(manifest, JSON.stringify(m));
    writeFileSync(join(dir, "relay.sh"), "#!/bin/sh\n# from a newer server\n");
    const r = ensureAntigravityPlugin(home);
    assert.deepEqual(r, {
      kind: "newer",
      dir,
      version: AGY_PLUGIN_VERSION + 1,
    });
    assert.match(
      readFileSync(join(dir, "relay.sh"), "utf-8"),
      /from a newer server/,
    );
    assert.equal(
      JSON.parse(readFileSync(manifest, "utf-8")).version,
      AGY_PLUGIN_VERSION + 1,
    );
  });

  it("an unreadable config.json is named in the error and left unchanged", () => {
    const home = freshHome();
    mkdirSync(agyConfigDir(home), { recursive: true });
    const path = join(agyConfigDir(home), "config.json");
    writeFileSync(path, "{ not json");
    assert.throws(
      () => ensureAntigravityPlugin(home),
      (e: Error) => e.message.includes(path),
    );
    assert.equal(readFileSync(path, "utf-8"), "{ not json");
  });

  it("a non-object plugins value is refused, never clobbered", () => {
    const home = freshHome();
    mkdirSync(agyConfigDir(home), { recursive: true });
    const path = join(agyConfigDir(home), "config.json");
    const raw = JSON.stringify({ plugins: "user-value" });
    writeFileSync(path, raw);
    assert.throws(
      () => ensureAntigravityPlugin(home),
      (e: Error) =>
        e.message.includes(path) && /isn't an object/.test(e.message),
    );
    assert.equal(readFileSync(path, "utf-8"), raw);
    assert.throws(
      () => removeAntigravityPlugin(home),
      (e: Error) =>
        e.message.includes(path) && /isn't an object/.test(e.message),
      "a clear error, not a TypeError from `in`",
    );
    assert.equal(readFileSync(path, "utf-8"), raw);
  });
});

// ── Conversation binding ──────────────────────────────────────────────────

describe("bindConversation", () => {
  it("binds the first SessionStart in the agent's folder", () => {
    assert.deepEqual(
      bindConversation({
        bound: undefined,
        conversationId: CONV,
        isStart: true,
        inAgentWorkdir: true,
      }),
      { kind: "bind", conversationId: CONV },
    );
  });
  it("accepts its own conversation, from any event", () => {
    assert.equal(
      bindConversation({
        bound: CONV,
        conversationId: CONV,
        isStart: false,
        inAgentWorkdir: false,
      }).kind,
      "accept",
    );
  });
  it("drops a subagent or a stranger: a different id that isn't a start here", () => {
    for (const f of [
      { isStart: false, inAgentWorkdir: true },
      { isStart: true, inAgentWorkdir: false },
    ]) {
      assert.equal(
        bindConversation({ bound: CONV, conversationId: "other", ...f }).kind,
        "drop",
      );
    }
  });
  it("rebinds after /clear (a new SessionStart in the agent's folder)", () => {
    assert.deepEqual(
      bindConversation({
        bound: CONV,
        conversationId: "new",
        isStart: true,
        inAgentWorkdir: true,
      }),
      { kind: "bind", conversationId: "new" },
    );
  });
  it("drops an event with no id at all", () => {
    assert.equal(
      bindConversation({
        bound: CONV,
        conversationId: undefined,
        isStart: true,
        inAgentWorkdir: true,
      }).kind,
      "drop",
    );
  });
});

// ── Hook vocabulary (agy 1.5.23 payloads) ─────────────────────────────────

describe("normalizeEvent", () => {
  const norm = (raw: Record<string, unknown>) =>
    antigravityProvider.normalizeEvent?.(raw);

  it("only the turn's first PreInvocation is the prompt arriving", () => {
    assert.equal(
      norm({ hookEventName: "PreInvocation", invocationNum: 0 })
        ?.hook_event_name,
      "UserPromptSubmit",
    );
    assert.equal(
      norm({ hookEventName: "PreInvocation", invocationNum: 3 }),
      null,
    );
  });
  it("maps a tool call onto the fields the tool chip reads", () => {
    const e = norm({
      hookEventName: "PreToolUse",
      toolCall: { name: "run_command", args: { CommandLine: "ls -la" } },
    });
    assert.equal(e?.hook_event_name, "PreToolUse");
    assert.equal(e?.tool_name, "run_command");
    assert.ok(e);
    assert.equal((e.tool_input as { command?: string }).command, "ls -la");
    const w = norm({
      hookEventName: "PreToolUse",
      toolCall: { name: "write_to_file", args: { TargetFile: "/w/a/x.ts" } },
    });
    assert.ok(w);
    assert.equal(
      (w.tool_input as { file_path?: string }).file_path,
      "/w/a/x.ts",
    );
  });
  it("a PostToolUse with an error is a failure", () => {
    assert.equal(
      norm({ hookEventName: "PostToolUse", error: "exit 1" })?.hook_event_name,
      "PostToolUseFailure",
    );
    assert.equal(
      norm({ hookEventName: "PostToolUse", error: "" })?.hook_event_name,
      "PostToolUse",
    );
  });
  it("drops PostInvocation and anything unknown or malformed", () => {
    assert.equal(norm({ hookEventName: "PostInvocation" }), null);
    assert.equal(norm({ hookEventName: "SomethingNew" }), null);
    assert.equal(norm({}), null);
  });
  it("conversationOf reads the id, the start, and every workspace", () => {
    const c = antigravityProvider.conversationOf?.({
      hookEventName: "SessionStart",
      conversationId: CONV,
      cwd: "/w/a",
      workspacePaths: ["/w/a", "/w/b", 7],
    });
    assert.deepEqual(c, {
      id: CONV,
      isStart: true,
      workspaces: ["/w/a", "/w/b", "/w/a"],
    });
  });
});

// ── --settings and argv ───────────────────────────────────────────────────

describe("agySettings / buildArgs", () => {
  it('pins default as "" (unset means auto since agy 1.5.7)', () => {
    const s = agySettings(opts(), true, false);
    assert.equal(s.agentMode, "");
    assert.equal(s.toolPermission, "request-review");
    assert.deepEqual(s.trustedWorkspaces, ["/w/a"]);
    assert.equal(s.notifications, true);
    assert.equal(s.altScreenMode, "default");
    assert.equal(s.statusLine, undefined);
  });
  it("bypass maps to always-proceed, plan to plan", () => {
    const bypass = agySettings(
      opts({
        permission: {
          runtime: "antigravity",
          values: { agentMode: "default", toolPermission: "always-proceed" },
        },
      }),
      false,
      false,
    );
    assert.equal(bypass.toolPermission, "always-proceed");
    assert.equal(
      bypass.trustedWorkspaces,
      undefined,
      "no Auto-Trust, no trust",
    );
    const plan = agySettings(
      opts({
        permission: {
          runtime: "antigravity",
          values: { agentMode: "plan", toolPermission: "request-review" },
        },
      }),
      false,
      false,
    );
    assert.equal(plan.agentMode, "plan");
  });
  it("only a PRESET's GEMINI_API_KEY selects API-key mode", () => {
    assert.equal(agySettings(opts(), false, false).modelProvider, undefined);
    assert.equal(
      agySettings(opts({ presetEnv: { GEMINI_API_KEY: "k" } }), false, false)
        .modelProvider,
      "gemini",
    );
  });
  it("resumes the bound conversation and prepends the system prompt", () => {
    const args = antigravityProvider.buildArgs(
      opts({
        providerThreadId: CONV,
        prompt: "do it",
        systemPrompt: "you are a",
      }),
    );
    assert.equal(args[0], "--settings");
    JSON.parse(args[1]);
    assert.equal(args[args.indexOf("--conversation") + 1], CONV);
    const prompt = args[args.indexOf("-i") + 1];
    assert.match(prompt, /you are a[\s\S]*\n---\n\ndo it$/);
  });
  it("the probe writes our default the way agy accepts it", () => {
    assert.equal(agySettingValue("agentMode", "default"), "");
    assert.equal(agySettingValue("agentMode", "plan"), "plan");
    assert.equal(agySettingValue("toolPermission", "default"), "default");
  });
  it("the plugin gate is in the agent's env", () => {
    const env = antigravityProvider.buildEnv(ID, "a");
    assert.equal(env.AUTONOMOS_AGY_SESSION, ID);
    assert.equal(env.AUTONOMOS_SESSION_ID, ID);
  });
});

describe("hasResumableThread", () => {
  it("is true only when the conversation's .db exists under the child's HOME", () => {
    const home = freshHome();
    const has = () =>
      antigravityProvider.hasResumableThread?.(
        opts({ providerThreadId: CONV }),
        {
          HOME: home,
        },
      );
    assert.equal(has(), false);
    mkdirSync(agyConversationsDir(home), { recursive: true });
    assert.equal(has(), false);
    writeFileSync(join(agyConversationsDir(home), `${CONV}.db`), "");
    assert.equal(has(), true);
  });
});

// ── OSC 9 ─────────────────────────────────────────────────────────────────

describe("createOsc9Scanner", () => {
  const MSG = "Antigravity CLI needs tool confirmation";
  const collect = (chunks: string[]) => {
    const out: string[] = [];
    const feed = createOsc9Scanner((t) => out.push(t));
    for (const c of chunks) feed(c);
    return out;
  };
  it("reads BEL- and ST-terminated sequences", () => {
    assert.deepEqual(collect([`x\x1b]9;${MSG}\x07y\x1b]9;b\x1b\\`]), [
      MSG,
      "b",
    ]);
  });
  it("survives every split point, and reports each sequence once", () => {
    const whole = `abc\x1b]9;${MSG}\x07def`;
    for (let i = 1; i < whole.length; i++) {
      assert.deepEqual(
        collect([whole.slice(0, i), whole.slice(i)]),
        [MSG],
        `split at ${i}`,
      );
    }
  });
  it("ignores other OSCs and bounds an unterminated tail", () => {
    assert.deepEqual(collect(["\x1b]0;title\x07", "\x1b]777;x\x07"]), []);
    const feed = createOsc9Scanner(() => assert.fail("no complete OSC 9"));
    feed(`\x1b]9;${"z".repeat(5000)}`);
    feed("\x07");
  });
  it("the provider maps its needs-confirmation text to a permission prompt", () => {
    const m = antigravityProvider.osc9Events?.find((o) => o.text === MSG);
    assert.equal(m?.event.notification_type, "permission_prompt");
  });
});
