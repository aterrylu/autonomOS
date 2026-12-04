import type { Agent } from "@autonomos/core";
import { beforeEach, describe, expect, it } from "vitest";
import { applyAgentsSnapshot, useStore } from "./store";

/**
 * The Org Chart inspector falls back to the session record for an agent's
 * permission and its source (ADR-168). applyAgentsSnapshot skips a snapshot
 * it judges "unchanged" by a hand-picked field list, so a field missing from
 * that list freezes at its page-load value (see store.gitBranch.test.ts).
 */
function agent(over: Partial<Agent>): Agent {
  return {
    id: "a-1",
    name: "worker",
    workingDirectory: "/tmp/proj",
    status: "running",
    provider: "claude-code",
    providerSessionId: "a-1",
    permission: {
      runtime: "claude-code",
      values: { "permission-mode": "auto" },
    },
    permissionSource: "operator-default",
    startedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    version: 1,
    managerId: null,
    ...over,
  } as Agent;
}

beforeEach(() => {
  useStore.setState({ sessions: [], exitedSessions: [] });
});

describe("permission + permissionSource → SessionInfo", () => {
  it("carries both onto the session", () => {
    applyAgentsSnapshot([agent({})]);
    const s = useStore.getState().sessions[0];
    expect(s?.permissionSource).toBe("operator-default");
    expect(s?.permission?.values["permission-mode"]).toBe("auto");
  });

  it("does NOT freeze the source when ONLY the source changes", () => {
    applyAgentsSnapshot([agent({})]);
    applyAgentsSnapshot([agent({ permissionSource: "explicit" })]);
    expect(useStore.getState().sessions[0]?.permissionSource).toBe("explicit");
  });

  it("does NOT freeze the permission when ONLY its value changes", () => {
    applyAgentsSnapshot([agent({})]);
    applyAgentsSnapshot([
      agent({
        permission: {
          runtime: "claude-code",
          values: { "permission-mode": "plan" },
        },
      }),
    ]);
    expect(
      useStore.getState().sessions[0]?.permission?.values["permission-mode"],
    ).toBe("plan");
  });
});
