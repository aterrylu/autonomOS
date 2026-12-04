// @vitest-environment jsdom
/**
 * Push bridge: while the /ws/agents socket is live it must (1) suspend the
 * agents/tree/status polls, (2) translate socket snapshots through the SAME
 * apply paths the polls used, and (3) hand back to polling the moment the
 * socket drops. The tree derivation must match the server's buildAgentTree.
 */
import type { Agent } from "@autonomos/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Controllable fake socket — the bridge only uses subscribe/getSnapshot.
const fakeSocket = {
  snapshot: {
    connected: false,
    agents: null as Map<string, Agent> | null,
    statuses: new Map<string, { state: { status: string }; unread: number }>(),
  },
  listeners: new Set<() => void>(),
  subscribe(l: () => void) {
    fakeSocket.listeners.add(l);
    return () => fakeSocket.listeners.delete(l);
  },
  getSnapshot() {
    return fakeSocket.snapshot;
  },
  emit() {
    for (const l of fakeSocket.listeners) l();
  },
};

vi.mock("./api/agentsSocket", () => ({ agentsSocket: fakeSocket }));

const pollStub = () => ({
  subscribe: vi.fn(() => () => {}),
  getSnapshot: vi.fn(() => ({ data: null, error: null })),
  refresh: vi.fn(async () => {}),
  setSuspended: vi.fn(),
  inject: vi.fn(),
});
vi.mock("./api/polls", () => ({
  agentsPoll: pollStub(),
  treePoll: pollStub(),
  orgTreePoll: pollStub(),
  statusPoll: pollStub(),
}));

vi.mock("./store", () => ({
  applyAgentsSnapshot: vi.fn(),
  applyStatusSnapshot: vi.fn(),
}));

const { agentsPoll, orgTreePoll, statusPoll, treePoll } = await import(
  "./api/polls"
);
const { applyAgentsSnapshot, applyStatusSnapshot } = await import("./store");
const { startPushBridge } = await import("./pushBridge");
const { buildAgentTreeNodes } = await import("@autonomos/core");

function agent(partial: Partial<Agent> & { id: string }): Agent {
  return {
    schemaVersion: 1,
    name: partial.id,
    managerId: null,
    workingDirectory: "/tmp",
    permission: {
      runtime: "claude-code",
      values: { "permission-mode": "manual" },
    },
    status: "running",
    provider: "claude-code",
    providerSessionId: partial.id,
    startedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    version: 1,
    ...partial,
  } as Agent;
}

let stop: (() => void) | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  fakeSocket.snapshot = { connected: false, agents: null, statuses: new Map() };
});
afterEach(() => {
  stop?.();
  stop = null;
});

describe("buildAgentTreeNodes (the shared core algorithm both sides call)", () => {
  it("running-only filter, children under visible managers, orphans promoted", () => {
    const lead = agent({ id: "lead" });
    const worker = agent({ id: "worker", managerId: "lead" });
    const orphan = agent({ id: "orphan", managerId: "dead-mgr" });
    const exited = agent({ id: "gone", status: "exited" });
    const tree = buildAgentTreeNodes([lead, worker, orphan, exited]);
    expect(tree.map((n) => n.id)).toEqual(["lead", "orphan"]);
    expect(tree[0].children.map((n) => n.id)).toEqual(["worker"]);
    // Field parity with the /tree route's mapNode.
    expect(tree[0]).toMatchObject({
      id: "lead",
      claudeSessionId: "lead",
      name: "lead",
      status: "running",
      provider: "claude-code",
      permissionMode: "ask",
    });
  });

  it("a child of an EXITED manager becomes a root (manager filtered out)", () => {
    const mgr = agent({ id: "mgr", status: "exited" });
    const child = agent({ id: "child", managerId: "mgr" });
    const tree = buildAgentTreeNodes([mgr, child]);
    expect(tree.map((n) => n.id)).toEqual(["child"]);
  });
});

describe("startPushBridge", () => {
  it("does nothing while the socket has no reconcile (open ≠ live)", () => {
    fakeSocket.snapshot = {
      connected: true,
      agents: null,
      statuses: new Map(),
    };
    stop = startPushBridge();
    expect(agentsPoll.setSuspended).not.toHaveBeenCalledWith(true);
    expect(applyAgentsSnapshot).not.toHaveBeenCalled();
  });

  it("live snapshot suspends all three polls and feeds store + poll snapshots", () => {
    const a = agent({ id: "a1" });
    fakeSocket.snapshot = {
      connected: true,
      agents: new Map([[a.id, a]]),
      statuses: new Map([["a1", { state: { status: "working" }, unread: 2 }]]),
    };
    stop = startPushBridge();
    expect(agentsPoll.setSuspended).toHaveBeenCalledWith(true);
    expect(treePoll.setSuspended).toHaveBeenCalledWith(true);
    expect(statusPoll.setSuspended).toHaveBeenCalledWith(true);
    expect(applyAgentsSnapshot).toHaveBeenCalledWith([a]);
    // WS `state` field → REST map `status` field translation.
    expect(applyStatusSnapshot).toHaveBeenCalledWith({
      a1: { status: { status: "working" }, unread: 2 },
    });
    expect(agentsPoll.inject).toHaveBeenCalledWith([a]);
    expect(treePoll.inject).toHaveBeenCalledWith(buildAgentTreeNodes([a]));
    expect(orgTreePoll.setSuspended).toHaveBeenCalledWith(true);
    expect(orgTreePoll.inject).toHaveBeenCalledWith(
      buildAgentTreeNodes([a], { includeExited: true }),
    );
  });

  it("org tree keeps an EXITED manager with its reports; the plain tree promotes them", () => {
    const mgr = agent({ id: "mgr", status: "exited" } as Partial<Agent> & {
      id: string;
    });
    const rep = agent({ id: "rep", managerId: "mgr" } as Partial<Agent> & {
      id: string;
    });
    fakeSocket.snapshot = {
      connected: true,
      agents: new Map([
        [mgr.id, mgr],
        [rep.id, rep],
      ]),
      statuses: new Map(),
    };
    stop = startPushBridge();
    const org = vi.mocked(orgTreePoll.inject).mock.calls.at(-1)?.[0];
    const plain = vi.mocked(treePoll.inject).mock.calls.at(-1)?.[0];
    // Precondition: the fixture really is exited-manager + running report.
    expect(mgr.status).toBe("exited");
    expect(org?.map((n) => n.id)).toEqual(["mgr"]);
    expect(org?.[0].children.map((n) => n.id)).toEqual(["rep"]);
    expect(plain?.map((n) => n.id)).toEqual(["rep"]);
  });

  it("a statuses-only frame (same agents map by REFERENCE) skips the agents/tree re-derive", () => {
    const a = agent({ id: "a1" });
    const agents = new Map([[a.id, a]]);
    fakeSocket.snapshot = {
      connected: true,
      agents,
      statuses: new Map(),
    };
    stop = startPushBridge();
    expect(applyAgentsSnapshot).toHaveBeenCalledTimes(1);

    // agent.status deltas commit a NEW statuses map but keep `agents` by
    // reference — the high-frequency frame must not re-stringify the fleet.
    fakeSocket.snapshot = {
      connected: true,
      agents,
      statuses: new Map([["a1", { state: { status: "working" }, unread: 0 }]]),
    };
    fakeSocket.emit();
    expect(applyAgentsSnapshot).toHaveBeenCalledTimes(1); // unchanged
    expect(treePoll.inject).toHaveBeenCalledTimes(1); // unchanged
    expect(applyStatusSnapshot).toHaveBeenCalledTimes(2); // statuses flowed
  });

  it("socket drop resumes polling (degrade, never below)", () => {
    const a = agent({ id: "a1" });
    fakeSocket.snapshot = {
      connected: true,
      agents: new Map([[a.id, a]]),
      statuses: new Map(),
    };
    stop = startPushBridge();
    fakeSocket.snapshot = { ...fakeSocket.snapshot, connected: false };
    fakeSocket.emit();
    expect(agentsPoll.setSuspended).toHaveBeenLastCalledWith(false);
    expect(treePoll.setSuspended).toHaveBeenLastCalledWith(false);
    expect(orgTreePoll.setSuspended).toHaveBeenLastCalledWith(false);
    expect(statusPoll.setSuspended).toHaveBeenLastCalledWith(false);
  });

  it("stop() unsuspends and unsubscribes", () => {
    const a = agent({ id: "a1" });
    fakeSocket.snapshot = {
      connected: true,
      agents: new Map([[a.id, a]]),
      statuses: new Map(),
    };
    stop = startPushBridge();
    stop();
    stop = null;
    expect(agentsPoll.setSuspended).toHaveBeenLastCalledWith(false);
    expect(fakeSocket.listeners.size).toBe(0);
  });
});
