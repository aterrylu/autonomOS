import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatAgentLine } from "../channel-server/agentListLine.js";

const base = {
  sessionId: "s",
  name: "worker",
  uri: "agent://worker",
  status: "running",
};

describe("channel list_agents line (what a spawned agent reads)", () => {
  it("names the permission and which rule chose it (ADR-168)", () => {
    assert.equal(
      formatAgentLine({
        ...base,
        permission: "auto",
        permissionSource: "operator-default",
      }),
      "worker (agent://worker) — running — auto (from operator-default)",
    );
  });

  it("omits the source when unknown, and falls back to the legacy mode from an older server", () => {
    assert.equal(
      formatAgentLine({ ...base, permission: "plan" }),
      "worker (agent://worker) — running — plan",
    );
    assert.equal(
      formatAgentLine({ ...base, permissionMode: "bypass" }),
      "worker (agent://worker) — running — bypass",
    );
  });
});
