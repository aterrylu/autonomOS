/**
 * A record-driven resume keeps EVERY Claude Code permission value — the argv
 * and the record — through the real spawnAgent, with a fake Claude-like
 * provider (a real PTY running `sleep`) registered AS claude-code so the real
 * permission table applies.
 *
 * The bug this pins: `POST /:id/attach` (the dashboard's Resume) forwarded the
 * record's LEGACY `permissionMode`. That projection was the NEAREST legacy mode,
 * and Claude Code `auto` has none, so it projected to `ask`; spawnAgent must
 * treat a forwarded mode as the caller's explicit choice, so Resume relaunched
 * an `auto` agent as manual and rewrote its record. The suite that guarded
 * resumes only used `bypass`, which round-trips the legacy vocabulary
 * losslessly — so it could not see it. Hence: every value, every path.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import type {
  AgentProvider,
  ResolvedSpawnOptions,
  RuntimePermission,
  UUID,
} from "@autonomos/core";
import { isolateHome } from "./helpers/isolate-home.js";

// Isolate BEFORE any server import: the fake spreads claudeCodeProvider, so
// spawns run the real prepareSpawn pre-trust against $HOME.
const isolated = isolateHome("aos-perm-resume");
const CONFIG_DIR = `/tmp/aos-perm-resume-${randomUUID()}`;
process.env.AUTONOMOS_CONFIG_DIR = CONFIG_DIR;

const { setServerPort, setAuthToken, setInternalSocketPath } = await import(
  "../serverState.js"
);
setServerPort(53923);
setAuthToken("test-token-perm-resume-abcdef");
setInternalSocketPath(
  join(tmpdir(), `aos-pr-${randomUUID().slice(0, 8)}.sock`),
);
const { spawnAgent, killAttachment, restartAgent, resumeActiveAgents } =
  await import("../agents/runtime.js");
const { _setProviderForTesting, getProvider } = await import(
  "../providers/index.js"
);
const { claudeCodeProvider } = await import("../providers/claude-code.js");
const { agentsRouter } = await import("../routes/agents.js");
const { buildAgent, insertAgent, getAgent, markExited, _resetCacheForTesting } =
  await import("../agents/store.js");
const {
  RUNTIME_PERMISSIONS,
  completePermission,
  legacyModeOf,
  permissionFromLegacyMode,
  samePermission,
} = await import("@autonomos/core");

const cwd = mkdtempSync(join(tmpdir(), "aos-perm-resume-"));
let seen: ResolvedSpawnOptions[] = [];
const realClaude = getProvider("claude-code");
const fake: AgentProvider = {
  ...claudeCodeProvider,
  displayName: "FakeClaude",
  resolveBinary: () => "/bin/sh",
  buildArgs: (r: ResolvedSpawnOptions) => {
    seen.push({ ...r });
    return ["-c", "sleep 30"];
  },
  attachStartupWatcher: undefined,
  hasResumableSession: () => true,
};

/** Every value Claude Code's own permission table lists. */
const CC_VALUES = RUNTIME_PERMISSIONS["claude-code"].axes[0].values.map(
  (v) => v.value,
);

const ids: UUID[] = [];
function seed(value: string, { running = false } = {}): UUID {
  const id = randomUUID() as UUID;
  ids.push(id);
  insertAgent(
    buildAgent({
      id,
      name: `pr-${value}-${id.slice(0, 4)}`,
      workingDirectory: cwd,
      provider: "claude-code",
      providerSessionId: id,
      permission: completePermission("claude-code", {
        "permission-mode": value,
      }),
      status: "running",
    }),
  );
  if (!running) markExited(id, "user_killed");
  return id;
}

/** The legacy field anything reports must be safe to SEND BACK: absent, or a
 *  mode that spawns exactly the agent's own setting. */
function assertEchoSafe(
  legacy: unknown,
  permission: RuntimePermission,
  where: string,
) {
  if (legacy === undefined) return;
  assert.ok(
    samePermission(
      permissionFromLegacyMode("claude-code", legacy as never),
      permission,
    ),
    `${where}: reports permissionMode=${JSON.stringify(legacy)} for ${permission.values["permission-mode"]} — sending it back would re-level the agent`,
  );
}

function assertKept(id: UUID, value: string, path: string) {
  const want = completePermission("claude-code", { "permission-mode": value });
  const ran = seen.at(-1);
  assert.ok(ran, `${path}: the resume actually spawned`);
  assert.equal(
    ran.permission?.values["permission-mode"],
    value,
    `${path}: a ${value} agent must RESUME as ${value}`,
  );
  const rec = getAgent(id);
  assert.equal(
    rec?.permission?.values["permission-mode"],
    value,
    `${path}: the record must still say ${value}`,
  );
  assertEchoSafe(legacyModeOf(rec ?? {}), want, `${path} record`);
}

beforeEach(() => {
  _setProviderForTesting("claude-code", fake);
  seen = [];
});
afterEach(() => {
  for (const id of ids.splice(0)) killAttachment(id);
});
after(() => {
  _setProviderForTesting("claude-code", realClaude);
  _resetCacheForTesting();
  rmSync(cwd, { recursive: true, force: true });
  rmSync(CONFIG_DIR, { recursive: true, force: true });
  isolated.restore();
});

describe("record-driven resumes keep every Claude Code permission value", () => {
  it("covers the whole table (guards against a vacuous loop)", () => {
    for (const v of ["manual", "acceptEdits", "auto", "plan", "dontAsk"])
      assert.ok(CC_VALUES.includes(v), `table lists ${v}`);
  });

  for (const value of CC_VALUES) {
    it(`${value}: POST /:id/attach (the dashboard's Resume)`, async () => {
      const id = seed(value);
      const res = await agentsRouter.request(`/${id}/attach`, {
        method: "POST",
      });
      assert.equal(res.status, 200, await res.clone().text());
      assertKept(id, value, "/attach");
      const body = (await res.json()) as { permissionMode?: unknown };
      assertEchoSafe(
        body.permissionMode,
        completePermission("claude-code", { "permission-mode": value }),
        "/attach response",
      );
    });

    it(`${value}: body-less resume by id (REST/MCP resumeAgentId)`, async () => {
      const id = seed(value);
      await spawnAgent({ workingDirectory: cwd, resumeAgentId: id });
      assertKept(id, value, "resumeAgentId");
    });

    it(`${value}: POST /:id/restart`, async () => {
      const id = seed(value, { running: true });
      await spawnAgent({ workingDirectory: cwd, resumeAgentId: id });
      seen = [];
      await restartAgent(id);
      assertKept(id, value, "restart");
    });

    it(`${value}: server-restart resume sweep`, async () => {
      const id = seed(value, { running: true });
      const rec = getAgent(id);
      assert.ok(rec);
      await resumeActiveAgents([rec]);
      assertKept(id, value, "resume sweep");
    });
  }
});
