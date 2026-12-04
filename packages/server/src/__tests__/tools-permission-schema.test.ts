/**
 * The deprecated `permissionMode` is advertised by NEITHER MCP transport
 * (ADR-169), while both still ACCEPT it on the wire.
 *
 * Until ADR-169 this file kept a hand-copied ask/auto/plan/bypass enum in
 * `mcp/tools.ts` honest against core (tools.ts can't import @autonomos/core:
 * it is bundled into channel-server/dist.mjs). The field is no longer
 * published at all, so the copy is gone and what needs pinning is the
 * absence, on BOTH transports: the channel server's JSON Schema (tools.ts)
 * and the HTTP server's `tools/list`, generated from the zod shapes. A field
 * that reappears on one side only is the drift class this used to catch.
 *
 * Acceptance (the value still spawns exactly what it always ran, with a
 * deprecation notice) is pinned where spawns are driven:
 * permission-source-matrix.test.ts, explicit-legacy rows on every surface.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// UNCONDITIONAL: workers inherit AUTONOMOS_CONFIG_DIR=<real dir> (#350), and
// mcp.ts pulls in the agent store.
const configDir = `/tmp/aos-tools-perm-${randomUUID()}`;
process.env.AUTONOMOS_CONFIG_DIR = configDir;

const { TOOL_CREATE_AGENT, TOOL_CREATE_TEMPLATE } = await import(
  "../mcp/tools.js"
);
const { _createMcpServerForTesting } = await import("../mcp.js");

let client: Client;
before(async () => {
  const server = _createMcpServerForTesting();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  client = new Client({ name: "schema-probe", version: "1.0.0" });
  await client.connect(ct);
});
after(async () => {
  await client?.close();
  rmSync(configDir, { recursive: true, force: true });
});

const PERM_TOOLS = ["create_agent", "create_template"] as const;

describe("ADR-169: the deprecated permissionMode is advertised nowhere", () => {
  it("channel server (tools.ts JSON Schema): no permissionMode, no legacy enum", () => {
    for (const tool of [TOOL_CREATE_AGENT, TOOL_CREATE_TEMPLATE]) {
      const props = tool.inputSchema.properties as Record<string, unknown>;
      assert.equal(
        props.permissionMode,
        undefined,
        `${tool.name} still advertises permissionMode`,
      );
      assert.doesNotMatch(
        JSON.stringify(tool.inputSchema),
        /"bypass"/,
        `${tool.name} still publishes the legacy vocabulary`,
      );
    }
  });

  it("HTTP MCP (tools/list from the zod shapes): no permissionMode on either tool", async () => {
    const { tools } = await client.listTools();
    for (const name of PERM_TOOLS) {
      const t = tools.find((x) => x.name === name);
      assert.ok(t, `${name} is listed`);
      const props = (t.inputSchema.properties ?? {}) as Record<string, unknown>;
      assert.equal(
        props.permissionMode,
        undefined,
        `${name} still advertises permissionMode over HTTP MCP`,
      );
    }
  });

  it("the canonical field IS advertised, on both transports", async () => {
    const { tools } = await client.listTools();
    const field = {
      create_agent: "permission",
      create_template: "permissions",
    };
    for (const name of PERM_TOOLS) {
      const http = tools.find((x) => x.name === name);
      assert.ok(
        (http?.inputSchema.properties as Record<string, unknown>)?.[
          field[name]
        ],
        `${name} over HTTP lacks ${field[name]}`,
      );
    }
    assert.ok(TOOL_CREATE_AGENT.inputSchema.properties.permission);
    assert.ok(TOOL_CREATE_TEMPLATE.inputSchema.properties.permissions);
  });

  it("neither tool advertises a default permission (omission keeps a resumed agent's setting)", async () => {
    const { tools } = await client.listTools();
    for (const name of PERM_TOOLS) {
      const props = (tools.find((x) => x.name === name)?.inputSchema
        .properties ?? {}) as Record<string, { default?: unknown }>;
      for (const key of ["permission", "permissions"]) {
        assert.equal(props[key]?.default, undefined, `${name}.${key} default`);
      }
    }
  });
});
