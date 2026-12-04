/**
 * `permissionMode` is no longer STORED (ADR-168): the API derives it at its
 * one boundary, `enrichAgent`, so every REST reader keeps the field it always
 * had (echo-safe, ADR-167). CI's integration suite (permission-mode-resume)
 * caught the drop; this pins it where the local gate runs too.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { after, describe, it } from "node:test";
import type { UUID } from "@autonomos/core";

// UNCONDITIONAL: workers inherit AUTONOMOS_CONFIG_DIR=<real dir> (#350).
const configDir = `/tmp/aos-api-perm-${randomUUID()}`;
process.env.AUTONOMOS_CONFIG_DIR = configDir;

const { completePermission } = await import("@autonomos/core");
const { buildAgent, insertAgent } = await import("../agents/store.js");
const { agentsRouter } = await import("../routes/agents.js");

after(() => rmSync(configDir, { recursive: true, force: true }));

function seed(permissionMode: string) {
  const id = randomUUID() as UUID;
  insertAgent(
    buildAgent({
      id,
      name: `api-perm-${id.slice(0, 6)}`,
      workingDirectory: "/tmp",
      provider: "claude-code",
      providerSessionId: id,
      permission: completePermission("claude-code", {
        "permission-mode": permissionMode,
      }),
      status: "exited",
    }),
  );
  return id;
}

describe("REST agent records carry the derived permissionMode", () => {
  it("GET /api/agents/:id and the list report it; a mode with no legacy slot reports none", async () => {
    const bypass = seed("bypassPermissions");
    const dontAsk = seed("dontAsk"); // no legacy mode spawns exactly this
    const one = (await (await agentsRouter.request(`/${bypass}`)).json()) as {
      permissionMode?: string;
    };
    assert.equal(one.permissionMode, "bypass");
    const all = (await (await agentsRouter.request("/")).json()) as Array<{
      id: string;
      permissionMode?: string;
    }>;
    assert.equal(all.find((a) => a.id === bypass)?.permissionMode, "bypass");
    const none = all.find((a) => a.id === dontAsk);
    assert.ok(none, "the list includes the dontAsk agent");
    assert.equal(none.permissionMode, undefined);
  });
});
