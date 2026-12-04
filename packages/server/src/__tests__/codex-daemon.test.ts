import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  completePermission,
  defaultRuntimePermission,
  PERMISSION_MODES,
  type PermissionMode,
  permissionFromLegacyMode,
  type ResolvedSpawnOptions,
} from "@autonomos/core";
import {
  _resetConfigDirForTesting,
  _setConfigDirForTesting,
} from "../configDir.js";
import { codexProvider } from "../providers/codex.js";
import {
  _resetServerStateForTesting,
  setAuthToken,
  setServerPort,
} from "../serverState.js";

/**
 * Codex per-agent DAEMON topology (A1). The provider splits a Codex spawn into:
 *   - buildSidecar(): the `codex app-server --listen ws://…` daemon (system
 *     prompt + MCP + approval config live here)
 *   - buildArgs(): the visible `codex --remote ws://…` TUI (thin client)
 * The runtime sets options.sidecarEndpoint between the two so both reference the
 * same ws:// endpoint.
 */

let tmpDir: string;

function baseOptions(
  overrides: Partial<ResolvedSpawnOptions> = {},
): ResolvedSpawnOptions {
  return {
    permission: defaultRuntimePermission("codex"),
    workingDirectory: "/work",
    cwd: "/work",
    sessionId: "11111111-1111-4111-8111-111111111111",
    agentName: "CodexAgent",
    providerSessionId: "22222222-2222-4222-8222-222222222222",
    injectChannelServer: false,
    channelServerScript: "/tmp/channel-server.mjs",
    serverPort: "53917",
    socketPath: "/tmp/aos-test/control.sock",
    apiUrl: "http://localhost:53917",

    ...overrides,
  };
}

const ENDPOINT = "ws://127.0.0.1:54321";

describe("codex daemon topology", () => {
  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "autonomos-codex-daemon-"));
    _setConfigDirForTesting(tmpDir);
    setServerPort(53917);
    setAuthToken("test-token-1234567890abcdef");
  });

  after(() => {
    _resetServerStateForTesting();
    _resetConfigDirForTesting();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("buildSidecar", () => {
    it("returns null when no sidecarEndpoint is set (runtime hasn't picked a port)", () => {
      assert.equal(codexProvider.buildSidecar?.(baseOptions()), null);
    });

    it("describes the app-server daemon listening on the runtime's endpoint", () => {
      const spec = codexProvider.buildSidecar?.(
        baseOptions({ sidecarEndpoint: ENDPOINT }),
      );
      assert.ok(spec, "expected a sidecar spec");
      assert.deepEqual(spec.args.slice(0, 3), [
        "app-server",
        "--listen",
        ENDPOINT,
      ]);
      // Readiness is detected from the daemon's "listening on" banner.
      assert.equal(spec.readyNeedle, "listening on");
      // System prompt rides on the daemon so every thread inherits it.
      const instrIdx = spec.args.indexOf("-c");
      assert.ok(
        spec.args.some((a) => a.startsWith("instructions=")),
        "daemon should carry -c instructions=",
      );
      assert.ok(instrIdx >= 0);
    });

    it("attaches the MCP channel server to the DAEMON when injectChannelServer", () => {
      const spec = codexProvider.buildSidecar?.(
        baseOptions({ sidecarEndpoint: ENDPOINT, injectChannelServer: true }),
      );
      assert.ok(spec);
      const joined = spec.args.join(" ");
      assert.match(joined, /mcp_servers\.autonomos\.command="node"/);
      assert.match(joined, /mcp_servers\.autonomos\.env\.AUTONOMOS_SESSION_ID/);
      // The operator token is never on the daemon's argv (audit V3).
      assert.doesNotMatch(joined, /AUTONOMOS_TOKEN/);
      assert.ok(!joined.includes("test-token-1234567890abcdef"));
    });

    it("omits MCP config when injectChannelServer is false", () => {
      const spec = codexProvider.buildSidecar?.(
        baseOptions({ sidecarEndpoint: ENDPOINT, injectChannelServer: false }),
      );
      assert.ok(spec);
      assert.doesNotMatch(spec.args.join(" "), /mcp_servers/);
    });

    it("pre-approves our MCP tools mode-aware on the DAEMON (approve for bypass, writes for ask/plan/auto)", () => {
      // Without this, Codex's `auto` default prompts once per session for the
      // un-annotated tool set. The mode-aware value mirrors the autonomy the
      // permission mode already grants: an autonomous agent never prompts; a
      // supervised (ask/plan) agent still prompts for MUTATING tools but not
      // for the readOnlyHint-annotated read-only ones (auto-approved by "writes").
      const expected: Record<PermissionMode, string> = {
        bypass: "approve",
        // Codex's auto review isn't wired up: auto is clamped to Ask on BOTH axes (ADR-104),
        // so "behaves like Ask" is true for MCP tools too — never wider.
        auto: "writes",
        ask: "writes",
        plan: "writes",
      };
      for (const permissionMode of PERMISSION_MODES) {
        const spec = codexProvider.buildSidecar?.(
          baseOptions({
            sidecarEndpoint: ENDPOINT,
            injectChannelServer: true,
            permission: permissionFromLegacyMode("codex", permissionMode),
          }),
        );
        assert.ok(spec);
        assert.match(
          spec.args.join(" "),
          new RegExp(
            `mcp_servers\\.autonomos\\.default_tools_approval_mode="${expected[permissionMode]}"`,
          ),
          `mode '${permissionMode}' should map to '${expected[permissionMode]}'`,
        );
      }
    });

    it("omits the MCP approval mode when injectChannelServer is false", () => {
      // The approval mode is meaningless without our MCP server attached — it
      // must ride the same injectChannelServer gate as the rest of the config.
      const spec = codexProvider.buildSidecar?.(
        baseOptions({
          sidecarEndpoint: ENDPOINT,
          injectChannelServer: false,
          permission: permissionFromLegacyMode("codex", "ask"),
        }),
      );
      assert.ok(spec);
      assert.doesNotMatch(spec.args.join(" "), /default_tools_approval_mode/);
    });

    it("ALWAYS disables the OS sandbox on the daemon (no bubblewrap), all modes", () => {
      for (const permissionMode of PERMISSION_MODES) {
        const spec = codexProvider.buildSidecar?.(
          baseOptions({
            sidecarEndpoint: ENDPOINT,
            permission: permissionFromLegacyMode("codex", permissionMode),
          }),
        );
        assert.ok(spec);
        assert.match(spec.args.join(" "), /sandbox_mode="danger-full-access"/);
      }
    });

    it("maps permissionMode → approval_policy on the daemon (always set)", () => {
      // Codex's plan mode / auto review aren't wired up — both clamp to ask's policy
      // (on-request). codex 0.15x accepts only on-request | never; "on-failure"
      // was removed and silently coerced, so auto never really was on-failure.
      const cases: Record<PermissionMode, string> = {
        ask: "on-request",
        auto: "on-request",
        plan: "on-request",
        bypass: "never",
      };
      for (const [permissionMode, policy] of Object.entries(cases)) {
        const spec = codexProvider.buildSidecar?.(
          baseOptions({
            sidecarEndpoint: ENDPOINT,
            permission: permissionFromLegacyMode(
              "codex",
              permissionMode as PermissionMode,
            ),
          }),
        );
        assert.match(
          spec?.args.join(" ") ?? "",
          new RegExp(`approval_policy="${policy}"`),
          `expected ${permissionMode} → approval_policy="${policy}"`,
        );
      }
    });

    it("canonical values reach the daemon in Codex's own keys (ADR-115)", () => {
      const cfg = (v: Record<string, string>) =>
        (
          codexProvider.buildSidecar?.(
            baseOptions({
              sidecarEndpoint: ENDPOINT,
              permission: completePermission("codex", v),
            }),
          )?.args ?? []
        ).join(" ");
      const ws = cfg({ sandbox_mode: "workspace-write" });
      assert.match(ws, /sandbox_mode="workspace-write"/);
      assert.doesNotMatch(ws, /danger-full-access/);
      assert.match(
        cfg({ approvals_reviewer: "auto_review" }),
        /approvals_reviewer="auto_review"/,
      );
    });

    it("MCP tools are pre-approved iff approval_policy=never — the sandbox doesn't change that", () => {
      const mcp = (v: Record<string, string>) =>
        (
          codexProvider.buildSidecar?.(
            baseOptions({
              sidecarEndpoint: ENDPOINT,
              injectChannelServer: true,
              permission: completePermission("codex", v),
            }),
          )?.args ?? []
        )
          .join(" ")
          .match(/default_tools_approval_mode="(\w+)"/)?.[1];
      assert.equal(mcp({}), "writes");
      assert.equal(mcp({ approval_policy: "never" }), "approve");
      assert.equal(
        mcp({ approval_policy: "never", sandbox_mode: "read-only" }),
        "approve",
      );
      assert.equal(mcp({ approvals_reviewer: "auto_review" }), "writes");
    });

    it("the provider never warns about a legacy mode — the runtime's notice does, in Codex's values", () => {
      const warnings: string[] = [];
      const orig = console.warn;
      console.warn = (msg?: unknown) => {
        warnings.push(String(msg));
      };
      try {
        for (const mode of ["ask", "auto", "plan", "bypass"] as const) {
          codexProvider.buildSidecar?.(
            baseOptions({
              sidecarEndpoint: ENDPOINT,
              permission: permissionFromLegacyMode("codex", mode),
            }),
          );
        }
      } finally {
        console.warn = orig;
      }
      assert.deepEqual(warnings, []);
    });
  });

  describe("buildArgs", () => {
    it("autonomous TUI bypasses approvals AND sandbox (the CC --dangerously-skip-permissions equivalent)", () => {
      const args = codexProvider.buildArgs(
        baseOptions({
          sidecarEndpoint: ENDPOINT,
          permission: permissionFromLegacyMode("codex", "bypass"),
        }),
      );
      assert.deepEqual(args, [
        "--remote",
        ENDPOINT,
        "-c",
        "check_for_update_on_startup=false",
        "-c",
        'tui.alternate_screen="never"',
        "--dangerously-bypass-approvals-and-sandbox",
      ]);
    });

    it("the default (today's ask) drops the sandbox but keeps approval prompts, reviewer explicit", () => {
      const args = codexProvider.buildArgs(
        baseOptions({
          sidecarEndpoint: ENDPOINT,
          permission: permissionFromLegacyMode("codex", "ask"),
        }),
      );
      assert.deepEqual(args, [
        "--remote",
        ENDPOINT,
        "-c",
        "check_for_update_on_startup=false",
        "-c",
        'tui.alternate_screen="never"',
        "-s",
        "danger-full-access",
        "-c",
        'approval_policy="on-request"',
        "-c",
        'approvals_reviewer="user"',
      ]);
      assert.ok(!args.includes("--dangerously-bypass-approvals-and-sandbox"));
    });

    it("legacy auto runs exactly what it always ran: ask's on-request, sandbox off", () => {
      const args = codexProvider.buildArgs(
        baseOptions({
          sidecarEndpoint: ENDPOINT,
          permission: permissionFromLegacyMode("codex", "auto"),
        }),
      );
      assert.deepEqual(args, [
        "--remote",
        ENDPOINT,
        "-c",
        "check_for_update_on_startup=false",
        "-c",
        'tui.alternate_screen="never"',
        "-s",
        "danger-full-access",
        "-c",
        'approval_policy="on-request"',
        "-c",
        'approvals_reviewer="user"',
      ]);
    });

    it("RESUMES the prior conversation when a threadId was captured — with NO permission overrides", () => {
      const args = codexProvider.buildArgs(
        baseOptions({
          sidecarEndpoint: ENDPOINT,
          permission: permissionFromLegacyMode("codex", "bypass"),
          providerThreadId: "thread-abc-123",
        }),
      );
      // `codex resume <id> --remote <ep>` reattaches the persisted conversation.
      // NO -s / approval_policy / bypass flag: codex 0.154 rejects any
      // permission override on a remote resume ("Permission overrides are not
      // supported when resuming a remote task", exit 1 — every Codex agent died
      // on every restart). This test used to pin the bypass flag here, i.e. it
      // pinned the bug. A resumed thread keeps its creation-time policy.
      assert.deepEqual(args, [
        "resume",
        "thread-abc-123",
        "--remote",
        ENDPOINT,
        "-c",
        "check_for_update_on_startup=false",
        "-c",
        'tui.alternate_screen="never"',
      ]);
    });

    it("runs the TUI INLINE on every path (fresh, resume, legacy): the transcript lives in xterm scrollback", () => {
      // Codex 0.159 defaults to the alternate screen, where xterm turns the
      // wheel into ↑/↓ (prompt history) and the transcript can't be scrolled.
      for (const opts of [
        baseOptions({
          sidecarEndpoint: ENDPOINT,
          permission: permissionFromLegacyMode("codex", "ask"),
        }),
        baseOptions({
          sidecarEndpoint: ENDPOINT,
          permission: permissionFromLegacyMode("codex", "bypass"),
          providerThreadId: "thread-abc-123",
        }),
        baseOptions({ permission: permissionFromLegacyMode("codex", "ask") }),
      ]) {
        const args = codexProvider.buildArgs(opts);
        const i = args.indexOf('tui.alternate_screen="never"');
        assert.ok(i > 0 && args[i - 1] === "-c", JSON.stringify(args));
        assert.ok(
          !args.includes("--no-alt-screen"),
          "a flag would break an older codex",
        );
      }
    });

    for (const mode of ["ask", "auto", "plan", "bypass"] as const) {
      it(`resume carries no permission override in ${mode} mode`, () => {
        const args = codexProvider.buildArgs(
          baseOptions({
            sidecarEndpoint: ENDPOINT,
            permission: permissionFromLegacyMode("codex", mode),
            providerThreadId: "thread-xyz",
          }),
        );
        assert.ok(!args.includes("-s"), "no sandbox override");
        assert.ok(
          !args.some((a) => a.startsWith("approval_policy=")),
          "no approval override",
        );
        assert.ok(
          !args.includes("--dangerously-bypass-approvals-and-sandbox"),
          "no bypass override",
        );
      });
    }

    it("a FRESH spawn still sets the thread's permissions (overrides stay on create)", () => {
      const ask = codexProvider.buildArgs(
        baseOptions({
          sidecarEndpoint: ENDPOINT,
          permission: permissionFromLegacyMode("codex", "ask"),
        }),
      );
      assert.ok(ask.includes("-s") && ask.includes("danger-full-access"));
      assert.ok(ask.includes('approval_policy="on-request"'));
      const bypass = codexProvider.buildArgs(
        baseOptions({
          sidecarEndpoint: ENDPOINT,
          permission: permissionFromLegacyMode("codex", "bypass"),
        }),
      );
      assert.ok(bypass.includes("--dangerously-bypass-approvals-and-sandbox"));
    });

    it("does NOT use the resume form on a first spawn (no threadId yet)", () => {
      const args = codexProvider.buildArgs(
        baseOptions({
          sidecarEndpoint: ENDPOINT,
          permission: permissionFromLegacyMode("codex", "bypass"),
        }),
      );
      assert.ok(!args.includes("resume"));
      assert.equal(args[0], "--remote");
    });

    it("appends the starting prompt after the TUI flags", () => {
      const args = codexProvider.buildArgs(
        baseOptions({
          sidecarEndpoint: ENDPOINT,
          permission: permissionFromLegacyMode("codex", "bypass"),
          prompt: "do the thing",
        }),
      );
      assert.equal(args[0], "--remote");
      assert.equal(args[1], ENDPOINT);
      assert.equal(args[args.length - 1], "do the thing");
    });

    it("the TUI --remote endpoint matches the daemon --listen endpoint", () => {
      const opts = baseOptions({ sidecarEndpoint: ENDPOINT });
      const spec = codexProvider.buildSidecar?.(opts);
      const args = codexProvider.buildArgs(opts);
      const listenIdx = spec?.args.indexOf("--listen") ?? -1;
      const remoteIdx = args.indexOf("--remote");
      assert.ok(spec && listenIdx >= 0 && remoteIdx >= 0);
      assert.equal(spec.args[listenIdx + 1], args[remoteIdx + 1]);
    });

    it("falls back to the legacy in-process form when there is no sidecar", () => {
      const args = codexProvider.buildArgs(baseOptions());
      assert.ok(
        args.includes("--cd"),
        "legacy path still sets --cd for the in-process TUI",
      );
      assert.ok(!args.includes("--remote"));
    });

    it("suppresses the codex update popup on EVERY interactive spawn path", () => {
      // Accepting codex's in-pane self-update swaps the binary + restarts the
      // process, which our PTY sees as an exit → the session dies. The
      // suppression flag must ride every TUI path so a future buildArgs refactor
      // can't silently drop it on one. Asserts it's a real `-c` override, not a
      // stray token.
      const suppressesUpdate = (args: string[]): boolean => {
        const i = args.indexOf("check_for_update_on_startup=false");
        return i > 0 && args[i - 1] === "-c";
      };
      // fresh --remote (first spawn, no threadId)
      assert.ok(
        suppressesUpdate(
          codexProvider.buildArgs(baseOptions({ sidecarEndpoint: ENDPOINT })),
        ),
        "fresh --remote must suppress the update popup",
      );
      // resume --remote (respawn with a captured thread)
      assert.ok(
        suppressesUpdate(
          codexProvider.buildArgs(
            baseOptions({
              sidecarEndpoint: ENDPOINT,
              providerThreadId: "thread-abc-123",
            }),
          ),
        ),
        "resume --remote must suppress the update popup",
      );
      // legacy in-process TUI (no sidecar)
      assert.ok(
        suppressesUpdate(codexProvider.buildArgs(baseOptions())),
        "legacy in-process TUI must suppress the update popup",
      );
    });
  });

  describe("capabilities", () => {
    it("declares native terminal-preserving inbound", () => {
      assert.equal(codexProvider.capabilities.messaging.inbound, true);
      assert.equal(
        codexProvider.capabilities.messaging.inboundMethod,
        "channels",
      );
    });
  });
});
