/**
 * The permission guard matrix (ADR-168): EVERY spawn path × EVERY permission
 * source, through the real spawnAgent, with a fake Claude-like provider (a real
 * PTY running `sleep`) registered AS claude-code so the real table applies.
 *
 * Each source carries its own Claude Code value, so a path that DROPS a source
 * (the operator's default, a template, an explicit request) lands on a
 * different value and fails, and so does one that ranks two sources wrong.
 * Each case checks three things that must agree: the argv the provider was
 * handed, the record (`permission` + `permissionSource`), and the spawn's
 * source log line.
 *
 * Paths: the dashboard/REST route, the HTTP MCP `create_agent`, the channel
 * server's `create_agent` (its real body builder → the REST route), forks and
 * adopts on each, and every record-driven resume (/attach, resume by id,
 * restart, the boot resume sweep).
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type {
  AgentProvider,
  PermissionSource,
  ResolvedSpawnOptions,
  UUID,
} from "@autonomos/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isolateHome } from "./helpers/isolate-home.js";

// Isolate BEFORE any server import (all dynamic, below): the fake spreads
// claudeCodeProvider, so spawns run the real prepareSpawn pre-trust on $HOME.
const isolated = isolateHome("aos-perm-matrix");

const CONFIG_DIR = `/tmp/aos-perm-matrix-${randomUUID()}`;
process.env.AUTONOMOS_CONFIG_DIR = CONFIG_DIR;

const { setServerPort, setAuthToken, setInternalSocketPath } = await import(
  "../serverState.js"
);
setServerPort(53927);
setAuthToken("test-token-perm-matrix-abcdef");
setInternalSocketPath(
  join(tmpdir(), `aos-pm-${randomUUID().slice(0, 8)}.sock`),
);
const { spawnAgent, killAttachment, restartAgent, resumeActiveAgents } =
  await import("../agents/runtime.js");
const { _setProviderForTesting, getProvider } = await import(
  "../providers/index.js"
);
const { claudeCodeProvider } = await import("../providers/claude-code.js");
const { agentsRouter } = await import("../routes/agents.js");
const { _createMcpServerForTesting } = await import("../mcp.js");
const { createAgentRequestBody } = await import(
  "../channel-server/createAgentBody.js"
);
const { saveTemplate } = await import("../templates.js");
const { getNotifications } = await import("../routes/hooks.js");
const { updateSettings } = await import("../settings.js");
const {
  buildAgent,
  insertAgent,
  getAgent,
  markExited,
  patchAgent,
  _resetCacheForTesting,
} = await import("../agents/store.js");
const {
  PERMISSION_SOURCES,
  RUNTIME_PERMISSIONS,
  completePermission,
  toAgentTreeNode,
} = await import("@autonomos/core");
const { getAgentList } = await import("../gateway/router.js");
const { listAgents: getAgentListAll } = await import("../agents/store.js");
const { getAgentToken, mintAgentToken } = await import(
  "../agentCredentials.js"
);
const { createAgentApi } = await import("../routes/agentApi.js");
const { runAsAgent } = await import("../callerContext.js");
const { SERVER_NOTICE_KEY } = await import("../routes/hooks.js");

const cwd = mkdtempSync(join(tmpdir(), "aos-perm-matrix-"));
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

// ── One distinct Claude Code value per source ────────────────────────────────

const OPERATOR_DEFAULT = "auto";
/** Sources a spawn can still produce. `template-legacy` is HISTORICAL (Q1,
 *  ADR-168): no spawn produces it, but records that hold it must load. */
type FreshSource = Exclude<PermissionSource, "record" | "template-legacy">;
/** What each fresh-spawn source must RUN. All different, so a swap shows. */
const EXPECT: Record<FreshSource, string> = {
  "built-in": "manual", // Claude Code's own default (DEFAULT_RUNTIME_VALUES)
  "operator-default": OPERATOR_DEFAULT,
  template: "plan", // tmpl-canon's canonical pin
  explicit: "dontAsk", // permission: "dontAsk"
  "explicit-legacy": "acceptEdits", // permissionMode: "auto" (what it always ran)
};

/** The request each source is reached by. Explicit requests also name a
 *  template, so precedence is tested, not just presence. */
interface Req {
  template?: string;
  permission?: string;
  permissionMode?: string;
}
const REQUEST: Record<FreshSource, Req> = {
  "built-in": {},
  "operator-default": {},
  template: { template: "tmpl-canon" },
  explicit: { permission: "dontAsk", template: "tmpl-canon" },
  "explicit-legacy": { permissionMode: "auto", template: "tmpl-canon" },
};

function setOperatorDefault(on: boolean) {
  updateSettings({
    runtimeDefaults: on
      ? { "claude-code": { "permission-mode": OPERATOR_DEFAULT } }
      : undefined,
  });
}

// ── Surfaces: how a caller reaches spawnAgent ────────────────────────────────

/** Extra spawn-shaping fields: fork parent, or a session id to adopt/resume. */
interface Target {
  forkFrom?: UUID;
  resumeSessionId?: string;
  resumeAgentId?: UUID;
}

/** What the create_agent caller is told: the new record (ADR-168 PR C). */
interface CallerResult {
  id: string;
  permission?: { values: Record<string, string> };
  permissionSource?: string;
}

async function viaRest(req: Req, t: Target = {}) {
  const res = await agentsRouter.request("/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      workingDirectory: cwd,
      provider: "claude-code",
      ...req,
      forkFromAgentId: t.forkFrom,
      resumeSessionId: t.resumeSessionId,
      resumeAgentId: t.resumeAgentId,
    }),
  });
  assert.ok(
    res.status < 300,
    `REST: ${res.status} ${await res.clone().text()}`,
  );
  return (await res.json()) as CallerResult;
}

let mcp: Client;
async function viaMcp(req: Req, t: Target = {}) {
  const r = (await mcp.callTool({
    name: "create_agent",
    arguments: {
      workingDirectory: cwd,
      provider: "claude-code",
      ...req,
      forkFrom: t.forkFrom,
      resumeSessionId: t.resumeSessionId ?? t.resumeAgentId,
    },
  })) as { isError?: boolean; content: Array<{ text: string }> };
  assert.ok(!r.isError, `MCP: ${r.content[0]?.text}`);
  return JSON.parse(r.content[0].text) as CallerResult;
}

async function viaChannel(req: Req, t: Target = {}) {
  // The channel server is a subprocess that POSTs this body to /api/agents:
  // drive its REAL builder, then the REST route it calls.
  const body = createAgentRequestBody(
    {
      workingDirectory: cwd,
      provider: "claude-code",
      ...req,
      forkFrom: t.forkFrom,
      resumeSessionId: t.resumeSessionId ?? t.resumeAgentId,
    },
    undefined,
  );
  const res = await agentsRouter.request("/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.ok(
    res.status < 300,
    `channel→REST: ${res.status} ${await res.clone().text()}`,
  );
  // The channel server relays this JSON to the calling agent verbatim.
  return (await res.json()) as CallerResult;
}

const SURFACES = {
  "REST POST /api/agents (dashboard)": viaRest,
  "HTTP MCP create_agent": viaMcp,
  "channel-server create_agent": viaChannel,
} as const;

/** Every place that SHOWS an agent's permission reports the same value and
 *  source the spawn decided: the create_agent result, list_agents, the
 *  org-chart tree node, and the statusline's /self (ADR-168 PR C). */
async function assertEveryReaderSees(
  where: string,
  told: CallerResult,
  value: string,
  source: PermissionSource,
) {
  assert.equal(
    told.permission?.values["permission-mode"],
    value,
    `${where}: result value`,
  );
  assert.equal(told.permissionSource, source, `${where}: result source`);
  const listed = (await getAgentList()).find((a) => a.sessionId === told.id);
  assert.ok(listed, `${where}: list_agents shows the new agent`);
  assert.equal(listed.permission, value, `${where}: list_agents value`);
  assert.equal(listed.permissionSource, source, `${where}: list_agents source`);
  const rec = getAgent(told.id as UUID);
  assert.ok(rec);
  assert.equal(
    toAgentTreeNode(rec).permissionSource,
    source,
    `${where}: tree node source`,
  );
  const self = (await (
    await agentsRouter.request(`/${told.id}/self`, {
      // /self authenticates with the agent's OWN token, minted at spawn.
      headers: { "X-Agent-Token": getAgentToken(told.id) ?? "" },
    })
  ).json()) as { permission: string; permissionSource: string };
  assert.equal(self.permission, value, `${where}: /self value`);
  assert.equal(self.permissionSource, source, `${where}: /self source`);
}

// ── Recording what happened ──────────────────────────────────────────────────

let logLines: string[] = [];
const realLog = console.log;

function lastSpawn(where: string) {
  const ran = seen.at(-1);
  assert.ok(ran, `${where}: nothing spawned`);
  ids.push(ran.sessionId as UUID);
  return ran;
}

function assertOutcome(
  where: string,
  value: string,
  source: PermissionSource,
  recordSource: PermissionSource | undefined,
) {
  const ran = lastSpawn(where);
  assert.equal(
    ran.permission?.values["permission-mode"],
    value,
    `${where}: argv must run ${value} (${source})`,
  );
  const rec = getAgent(ran.sessionId as UUID);
  assert.equal(
    rec?.permission?.values["permission-mode"],
    value,
    `${where}: the record must say ${value}`,
  );
  assert.equal(
    rec?.permissionSource,
    recordSource,
    `${where}: the record's source must be ${recordSource}`,
  );
  const line = logLines
    .filter((l) => l.includes(`(${ran.sessionId.slice(0, 8)}): permission `))
    .at(-1);
  assert.ok(line, `${where}: the spawn logs its permission source`);
  assert.ok(
    line.includes(`source=${source}`),
    `${where}: log says source=${source}: ${line}`,
  );
}

const ids: UUID[] = [];
function seed(
  value: string,
  source: PermissionSource | undefined,
  { running = false } = {},
): UUID {
  const id = randomUUID() as UUID;
  ids.push(id);
  insertAgent(
    buildAgent({
      id,
      name: `pm-${value}-${id.slice(0, 4)}`,
      workingDirectory: cwd,
      provider: "claude-code",
      providerSessionId: id,
      permission: completePermission("claude-code", {
        "permission-mode": value,
      }),
      permissionSource: source,
      status: "running",
    }),
  );
  if (!running) markExited(id, "user_killed");
  return id;
}

before(async () => {
  saveTemplate("tmpl-canon", {
    role: "canon",
    description: "canonical pin",
    systemPrompt: "x",
    permissions: { "claude-code": { "permission-mode": "plan" } },
  } as never);
  saveTemplate("tmpl-legacy", {
    role: "legacy",
    description: "legacy mode",
    systemPrompt: "x",
    permissionMode: "bypass",
  } as never);
  saveTemplate("tmpl-both", {
    role: "both",
    description: "legacy mode AND a canonical pin",
    systemPrompt: "x",
    permissionMode: "bypass",
    permissions: { "claude-code": { "permission-mode": "plan" } },
  } as never);
  const server = _createMcpServerForTesting();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  mcp = new Client({ name: "perm-matrix", version: "1.0.0" });
  await mcp.connect(ct);
});
beforeEach(() => {
  _setProviderForTesting("claude-code", fake);
  setOperatorDefault(true);
  seen = [];
  logLines = [];
  console.log = (...a: unknown[]) => {
    logLines.push(a.map(String).join(" "));
  };
});
afterEach(() => {
  console.log = realLog;
  for (const id of ids.splice(0)) killAttachment(id);
});
after(async () => {
  console.log = realLog;
  await mcp?.close();
  _setProviderForTesting("claude-code", realClaude);
  _resetCacheForTesting();
  rmSync(cwd, { recursive: true, force: true });
  rmSync(CONFIG_DIR, { recursive: true, force: true });
  isolated.restore();
});

// ── The matrix ───────────────────────────────────────────────────────────────

const FRESH_SOURCES = Object.keys(EXPECT) as Array<keyof typeof EXPECT>;

describe("the matrix is complete (guards against a vacuous loop)", () => {
  it("every live source has a fresh-spawn case; `record` and the historical `template-legacy` have recorded-source cases", () => {
    assert.deepEqual(
      [...FRESH_SOURCES, "record", "template-legacy"].sort(),
      [...PERMISSION_SOURCES].sort(),
    );
  });
  it("every source's value is distinct and in Claude Code's table", () => {
    const values = Object.values(EXPECT);
    assert.equal(new Set(values).size, values.length);
    const table = RUNTIME_PERMISSIONS["claude-code"].axes[0].values.map(
      (v) => v.value,
    );
    for (const v of values) assert.ok(table.includes(v), v);
  });
});

for (const [surface, run] of Object.entries(SURFACES)) {
  describe(`${surface}: fresh spawn × every source`, () => {
    for (const source of FRESH_SOURCES) {
      it(`${source} → ${EXPECT[source]}`, async () => {
        setOperatorDefault(source !== "built-in");
        const told = await run(REQUEST[source]);
        assertOutcome(`${surface} fresh`, EXPECT[source], source, source);
        await assertEveryReaderSees(surface, told, EXPECT[source], source);
      });
    }
  });

  describe(`${surface}: fork × every source (a fork never inherits its parent)`, () => {
    for (const source of FRESH_SOURCES) {
      it(`${source} → ${EXPECT[source]}`, async () => {
        setOperatorDefault(source !== "built-in");
        // The parent runs something NO source here produces on its own row.
        const parentValue = EXPECT[source] === "manual" ? "plan" : "manual";
        const parent = seed(parentValue, "explicit", { running: true });
        await run(REQUEST[source], { forkFrom: parent });
        assertOutcome(`${surface} fork`, EXPECT[source], source, source);
      });
    }
  });

  describe(`${surface}: adopt an external session × every source`, () => {
    for (const source of FRESH_SOURCES) {
      it(`${source} → ${EXPECT[source]}`, async () => {
        setOperatorDefault(source !== "built-in");
        await run(REQUEST[source], { resumeSessionId: randomUUID() });
        assertOutcome(`${surface} adopt`, EXPECT[source], source, source);
      });
    }
  });

  describe(`${surface}: Q1 — a template's legacy permissionMode no longer decides`, () => {
    for (const operatorDefault of [true, false]) {
      const want = operatorDefault ? OPERATOR_DEFAULT : "manual";
      const source = operatorDefault ? "operator-default" : "built-in";
      it(`template permissionMode "bypass" → ${want} (${source}), and the spawn says why`, async () => {
        setOperatorDefault(operatorDefault);
        await run({ template: "tmpl-legacy" });
        assertOutcome(`${surface} legacy template`, want, source, source);
        const id = seen.at(-1)?.sessionId as string;
        const said = getNotifications(id).map((n) => n.message ?? "");
        assert.ok(
          said.some(
            (m) =>
              m.includes('template "tmpl-legacy"') &&
              m.includes('deprecated permissionMode "bypass"'),
          ),
          `${surface}: the spawn tells the operator the legacy mode was ignored: ${JSON.stringify(said)}`,
        );
      });
    }
    it("a template that ALSO has a canonical pin uses the pin, with no notice", async () => {
      await run({ template: "tmpl-both" });
      assertOutcome(
        `${surface} pinned template`,
        "plan",
        "template",
        "template",
      );
      const id = seen.at(-1)?.sessionId as string;
      assert.ok(
        !getNotifications(id).some((m) =>
          (m.message ?? "").includes("deprecated permissionMode"),
        ),
      );
    });
  });

  describe(`${surface}: resume an existing record`, () => {
    it("says nothing → the record stands (and keeps its own source), even with a template named", async () => {
      // Recorded value differs from the operator default AND the template.
      const id = seed("acceptEdits", "operator-default");
      await run({ template: "tmpl-canon" }, { resumeAgentId: id });
      assertOutcome(
        `${surface} resume`,
        "acceptEdits",
        "record",
        "operator-default",
      );
    });
    it("explicit → the request wins and becomes the record's source", async () => {
      const id = seed("acceptEdits", "operator-default");
      await run({ permission: "dontAsk" }, { resumeAgentId: id });
      assertOutcome(`${surface} resume`, "dontAsk", "explicit", "explicit");
    });
    it("explicit-legacy → what it always ran", async () => {
      const id = seed("acceptEdits", "operator-default");
      await run({ permissionMode: "ask" }, { resumeAgentId: id });
      assertOutcome(
        `${surface} resume`,
        "manual",
        "explicit-legacy",
        "explicit-legacy",
      );
    });
  });
}

describe("record-driven respawns: the record stands, whatever the defaults say", () => {
  // Every recorded value the operator default is NOT, each with a source.
  const RECORDED: Array<[string, PermissionSource | undefined]> = [
    ["manual", "built-in"],
    ["plan", "template"],
    ["bypassPermissions", "template-legacy"],
    ["dontAsk", "explicit"],
    ["acceptEdits", "explicit-legacy"],
    ["acceptEdits", undefined], // a record written before permissionSource
  ];
  for (const [value, source] of RECORDED) {
    const label = `${value} (from ${source ?? "an older record"})`;
    it(`${label}: POST /:id/attach (the dashboard's Resume)`, async () => {
      const id = seed(value, source);
      const res = await agentsRouter.request(`/${id}/attach`, {
        method: "POST",
      });
      assert.equal(res.status, 200, await res.clone().text());
      assertOutcome("/attach", value, "record", source);
    });
    it(`${label}: restart`, async () => {
      const id = seed(value, source, { running: true });
      await spawnAgent({ workingDirectory: cwd, resumeAgentId: id });
      seen = [];
      await restartAgent(id);
      assertOutcome("restart", value, "record", source);
    });
    it(`${label}: the boot resume sweep`, async () => {
      const id = seed(value, source, { running: true });
      const rec = getAgent(id);
      assert.ok(rec);
      await resumeActiveAgents([rec]);
      assertOutcome("resume sweep", value, "record", source);
    });
  }
});

describe("a resumed conversation that runs something else corrects the record — and its source", () => {
  it("the corrected record names NO source (never 'from your default' for a value no default said)", async () => {
    const id = randomUUID() as UUID;
    ids.push(id);
    insertAgent(
      buildAgent({
        id,
        name: `pm-thread-${id.slice(0, 4)}`,
        workingDirectory: cwd,
        provider: "claude-code",
        providerSessionId: id,
        permission: completePermission("claude-code", {
          "permission-mode": "acceptEdits",
        }),
        permissionSource: "operator-default",
        status: "running",
      }),
    );
    patchAgent(id, { providerThreadId: "thread-1" });
    markExited(id, "user_killed");
    // The conversation itself reports what it runs (Codex's resumed-thread
    // read-back); here it disagrees with the record.
    _setProviderForTesting("claude-code", {
      ...fake,
      resumedThreadPermission: () =>
        completePermission("claude-code", { "permission-mode": "dontAsk" }),
    });
    const res = await agentsRouter.request(`/${id}/attach`, { method: "POST" });
    assert.equal(res.status, 200, await res.clone().text());
    assertOutcome("corrected resume", "dontAsk", "record", undefined);
  });
});

// ── ADR-169: an AGENT may not start anything wider than the operator default ──

describe("ADR-169: agent-initiated permission is capped at the operator's default", () => {
  // A REAL agent caller: the channel server's route, through the agent API
  // (per-agent token → runAsAgent), exactly as run.ts mounts it.
  const AGENT = "cccccccc-3333-4333-8333-cccccccccccc";
  const agentApi = createAgentApi();
  const asAgent = () => ({
    "X-Agent-Session": AGENT,
    "X-Agent-Token": mintAgentToken(AGENT),
    "content-type": "application/json",
  });
  const agentCreate = (body: Record<string, unknown>) =>
    agentApi.request("/agents", {
      method: "POST",
      headers: asAgent(),
      body: JSON.stringify(
        createAgentRequestBody(
          { workingDirectory: cwd, provider: "claude-code", ...body },
          undefined,
        ),
      ),
    });
  const mcpCreate = async (args: Record<string, unknown>) =>
    (await mcp.callTool({
      name: "create_agent",
      arguments: { workingDirectory: cwd, provider: "claude-code", ...args },
    })) as { isError?: boolean; content: Array<{ text: string }> };
  const operatorCreate = (body: Record<string, unknown>) =>
    agentsRouter.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workingDirectory: cwd,
        provider: "claude-code",
        ...body,
      }),
    });
  const bell = () =>
    getNotifications(SERVER_NOTICE_KEY)
      .map((n) => n.message ?? "")
      .filter((m) => m.includes("more autonomy than your default"));
  const recordIds = () => new Set(listedIds());
  function listedIds(): string[] {
    return (getAgentListAll() as Array<{ id: string }>).map((a) => a.id);
  }

  it("an agent asking for MORE than the default is refused, names why, writes nothing, and tells the operator", async () => {
    const before = recordIds();
    const bellBefore = bell().length;
    const res = await agentCreate({ permission: "bypassPermissions" });
    assert.equal(res.status, 403, await res.clone().text());
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /bypassPermissions/);
    assert.match(body.error, /wider than your default \(auto/);
    assert.deepEqual(recordIds(), before, "no record is written");
    assert.equal(bell().length, bellBefore + 1, "one bell notice");
  });

  it("the HTTP MCP is agent-initiated too (default-deny)", async () => {
    const r = await mcpCreate({ permission: "bypassPermissions" });
    assert.ok(r.isError, "refused");
    assert.match(r.content[0].text, /wider than your default/);
  });

  it("equal or stricter is allowed for an agent", async () => {
    for (const v of ["auto", "acceptEdits", "plan"]) {
      const res = await agentCreate({ permission: v });
      assert.equal(res.status, 201, `${v}: ${await res.clone().text()}`);
      ids.push(((await res.json()) as { id: UUID }).id);
    }
  });

  it("the operator (dashboard / REST) can still pick anything", async () => {
    const res = await operatorCreate({ permission: "bypassPermissions" });
    assert.equal(res.status, 201, await res.clone().text());
    ids.push(((await res.json()) as { id: UUID }).id);
  });

  it("with no operator default, the ceiling is the built-in default", async () => {
    setOperatorDefault(false);
    const res = await agentCreate({ permission: "acceptEdits" });
    assert.equal(res.status, 403, await res.clone().text());
    assert.match(
      ((await res.json()) as { error: string }).error,
      /wider than the built-in default \(manual/,
    );
  });

  it("a template pin counts as the agent's request (agents can write templates)", async () => {
    saveTemplate("tmpl-wide", {
      role: "wide",
      description: "operator-pinned bypass",
      systemPrompt: "x",
      permissions: {
        "claude-code": { "permission-mode": "bypassPermissions" },
      },
    } as never);
    const res = await agentCreate({ template: "tmpl-wide" });
    assert.equal(res.status, 403, await res.clone().text());
    const op = await operatorCreate({ template: "tmpl-wide" });
    assert.equal(op.status, 201, "the operator may use it");
    ids.push(((await op.json()) as { id: UUID }).id);
  });

  it("an agent can't revive a WIDER record through create_agent's resume; the operator can", async () => {
    const wide = seed("bypassPermissions", "explicit");
    const res = await agentCreate({ resumeSessionId: wide });
    assert.equal(res.status, 403, await res.clone().text());
    assert.match(((await res.json()) as { error: string }).error, /resuming/);
    assert.equal(getAgent(wide)?.status, "exited", "not revived");
    const op = await agentsRouter.request(`/${wide}/attach`, {
      method: "POST",
    });
    assert.equal(op.status, 200, await op.clone().text());
  });

  it("the FINAL value is capped too: a resumed conversation that runs wider than its record, or keeps a wider setting it can't change, is refused", async () => {
    // (1) Correction: the record is within the ceiling, but the resumed
    // conversation itself reports bypass. Without the second check the
    // record would be "corrected" to bypass and the agent revived wider.
    const corrected = seed("acceptEdits", "explicit");
    patchAgent(corrected, { providerThreadId: "thread-wide" });
    _setProviderForTesting("claude-code", {
      ...fake,
      resumedThreadPermission: () =>
        completePermission("claude-code", {
          "permission-mode": "bypassPermissions",
        }),
    });
    try {
      const res = await agentCreate({ resumeSessionId: corrected });
      assert.equal(res.status, 403, await res.clone().text());
      assert.equal(getAgent(corrected)?.status, "exited", "not revived");
      assert.equal(
        getAgent(corrected)?.permission?.values["permission-mode"],
        "acceptEdits",
        "record untouched",
      );
    } finally {
      _setProviderForTesting("claude-code", fake);
    }

    // (2) Lock: the agent asks for something STRICTER on a bypass record,
    // which passes the first check, but the runtime can't apply a change to
    // a resumed conversation, so the process would keep bypass.
    const locked = seed("bypassPermissions", "explicit");
    patchAgent(locked, { providerThreadId: "thread-locked" });
    _setProviderForTesting("claude-code", {
      ...fake,
      resumeCannotApplyChange: () => true,
    });
    try {
      const res = await agentCreate({
        resumeSessionId: locked,
        permission: "manual",
      });
      assert.equal(res.status, 403, await res.clone().text());
      assert.equal(getAgent(locked)?.status, "exited", "not revived");
    } finally {
      _setProviderForTesting("claude-code", fake);
    }
  });

  it("a record-driven respawn armed inside an agent's request runs as the SERVER, not the agent", async () => {
    // A restart (or a crash-net retry timer) inherits the request's context
    // unless respawnAgent leaves it: it must not be refused as the agent.
    const wide = seed("bypassPermissions", "explicit", { running: true });
    await spawnAgent({ resumeAgentId: wide, workingDirectory: cwd });
    await runAsAgent({ kind: "agent", sessionId: AGENT }, () =>
      restartAgent(wide),
    );
    assert.equal(
      getAgent(wide)?.permission?.values["permission-mode"],
      "bypassPermissions",
    );
    assert.equal(getAgent(wide)?.status, "running");
  });

  it("create_template: an agent can't pin wider than the default (REST via agent API, and MCP); the operator can", async () => {
    const pins = { "claude-code": "bypassPermissions" };
    const viaAgent = await agentApi.request("/templates", {
      method: "POST",
      headers: asAgent(),
      body: JSON.stringify({
        name: "agent-wide",
        role: "r",
        description: "d",
        systemPrompt: "s",
        permissions: pins,
      }),
    });
    assert.equal(viaAgent.status, 403, await viaAgent.clone().text());
    const viaMcp = (await mcp.callTool({
      name: "create_template",
      arguments: {
        name: "mcp-wide",
        role: "r",
        description: "d",
        systemPrompt: "s",
        permissions: pins,
      },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(viaMcp.isError, viaMcp.content[0]?.text);
    const narrower = await agentApi.request("/templates", {
      method: "POST",
      headers: asAgent(),
      body: JSON.stringify({
        name: "agent-narrow",
        role: "r",
        description: "d",
        systemPrompt: "s",
        permissions: { "claude-code": "plan" },
      }),
    });
    assert.equal(narrower.status, 200, await narrower.clone().text());
    const { templateRouter } = await import("../routes/templates.js");
    const op = await templateRouter.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "operator-wide",
        role: "r",
        description: "d",
        systemPrompt: "s",
        permissions: pins,
      }),
    });
    assert.equal(op.status, 200, await op.clone().text());
  });
});

describe("ADR-169: the deprecated permissionMode is still accepted, and the caller is told", () => {
  it("HTTP MCP: accepted (spawns what it always ran) with a deprecation notice", async () => {
    const r = (await mcp.callTool({
      name: "create_agent",
      arguments: {
        workingDirectory: cwd,
        provider: "claude-code",
        permissionMode: "auto",
      },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(!r.isError, r.content[0]?.text);
    const rec = JSON.parse(r.content[0].text) as { id: UUID };
    ids.push(rec.id);
    assert.equal(
      getAgent(rec.id)?.permission?.values["permission-mode"],
      "acceptEdits",
    );
    assert.match(r.content[1]?.text ?? "", /permissionMode` is deprecated/);
  });

  it("HTTP MCP: an invalid legacy value is still rejected (zod no longer checks it)", async () => {
    const r = (await mcp.callTool({
      name: "create_agent",
      arguments: {
        workingDirectory: cwd,
        provider: "claude-code",
        permissionMode: "yolo",
      },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(r.isError);
    assert.match(r.content[0].text, /Invalid permissionMode "yolo"/);
  });

  it("REST (the channel server's path): accepted with a `notice`; no notice without it", async () => {
    const withLegacy = await agentsRouter.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workingDirectory: cwd,
        provider: "claude-code",
        permissionMode: "auto",
      }),
    });
    assert.equal(withLegacy.status, 201, await withLegacy.clone().text());
    const a = (await withLegacy.json()) as { id: UUID; notice?: string };
    ids.push(a.id);
    assert.match(a.notice ?? "", /permissionMode` is deprecated/);
    const plain = await agentsRouter.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workingDirectory: cwd, provider: "claude-code" }),
    });
    const b = (await plain.json()) as { id: UUID; notice?: string };
    ids.push(b.id);
    assert.equal(b.notice, undefined);
  });

  it("MCP create_template: a legacy permissionMode is reported, not saved", async () => {
    const r = (await mcp.callTool({
      name: "create_template",
      arguments: {
        name: "legacy-probe",
        role: "r",
        description: "d",
        systemPrompt: "s",
        permissionMode: "plan",
      },
    })) as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(!r.isError, r.content[0]?.text);
    assert.match(r.content[0].text, /permissionMode/);
  });
});

describe("spawn responses carry the derived permissionMode (enrichAgent at every response, nox #599)", () => {
  it("POST /api/agents, MCP create_agent and /attach all return it", async () => {
    const posted = await agentsRouter.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workingDirectory: cwd,
        provider: "claude-code",
        permission: "bypassPermissions",
      }),
    });
    assert.equal(posted.status, 201, await posted.clone().text());
    const p = (await posted.json()) as { id: UUID; permissionMode?: string };
    ids.push(p.id);
    assert.equal(p.permissionMode, "bypass", "POST response");

    const r = (await mcp.callTool({
      name: "create_agent",
      arguments: {
        workingDirectory: cwd,
        provider: "claude-code",
        // The HTTP MCP is agent-initiated (ADR-169), so it stays within the
        // ceiling; plan projects exactly to the legacy "plan".
        permission: "plan",
      },
    })) as { content: Array<{ text: string }> };
    const m = JSON.parse(r.content[0].text) as {
      id: UUID;
      permissionMode?: string;
    };
    ids.push(m.id);
    assert.equal(m.permissionMode, "plan", "MCP create_agent result");

    const exited = seed("bypassPermissions", "explicit");
    const att = await agentsRouter.request(`/${exited}/attach`, {
      method: "POST",
    });
    assert.equal(att.status, 200, await att.clone().text());
    assert.equal(
      ((await att.json()) as { permissionMode?: string }).permissionMode,
      "bypass",
      "/attach response",
    );
  });
});
