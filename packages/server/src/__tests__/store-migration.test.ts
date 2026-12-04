import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { legacyModeOf } from "@autonomos/core";
import { _resetCacheForTesting, getAgent, saveAgent } from "../agents/store.js";
import {
  _resetConfigDirForTesting,
  _setConfigDirForTesting,
} from "../configDir.js";

/**
 * Upgrade backward-compat (ADR-045): a server running the OLD code persisted
 * per-agent records with `autonomousMode: boolean` and no `permissionMode`.
 * After upgrading, the NEW store must load those files without error and derive
 * the correct mode (accept-and-discard), never crash on the missing required
 * field, and scrub the legacy field on the next write.
 */
describe("agent record upgrade compat: legacy autonomousMode → permissionMode", () => {
  let tmpDir: string;

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "autonomos-store-migrate-"));
  });
  after(() => rmSync(tmpDir, { recursive: true, force: true }));
  beforeEach(() => _setConfigDirForTesting(tmpDir));
  afterEach(() => {
    _resetCacheForTesting();
    _resetConfigDirForTesting();
  });

  /** Write a record shaped exactly as the OLD server wrote it. */
  function writeLegacyAgent(id: string, extra: Record<string, unknown>): void {
    const dir = join(tmpDir, "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${id}.json`),
      JSON.stringify({
        schemaVersion: 1,
        id,
        name: "Legacy",
        managerId: null,
        workingDirectory: "/tmp",
        status: "running",
        provider: "claude-code",
        providerSessionId: id,
        startedAt: 1,
        createdAt: 1,
        updatedAt: 1,
        version: 1,
        ...extra,
      }),
    );
  }

  function load(id: string) {
    _resetCacheForTesting(); // force a fresh read from disk
    return getAgent(id);
  }

  it("autonomousMode:true → permissionMode 'bypass' (preserves prior autonomy)", () => {
    writeLegacyAgent("agent-true", { autonomousMode: true });
    const a = load("agent-true");
    assert.equal(legacyModeOf(a ?? {}), "bypass");
  });

  it("autonomousMode:false → permissionMode 'ask' (preserves supervised)", () => {
    writeLegacyAgent("agent-false", { autonomousMode: false });
    const a = load("agent-false");
    assert.equal(legacyModeOf(a ?? {}), "ask");
    assert.ok(
      !("autonomousMode" in (a as object)),
      "legacy field scrubbed in memory",
    );
  });

  it("missing both fields → DEFAULT ('ask'), never undefined", () => {
    writeLegacyAgent("agent-none", {});
    const a = load("agent-none");
    assert.equal(legacyModeOf(a ?? {}), "ask");
  });

  it("malformed permissionMode string is coerced, not trusted", () => {
    writeLegacyAgent("agent-bad", { permissionMode: "yolo" });
    const a = load("agent-bad");
    assert.equal(legacyModeOf(a ?? {}), "ask");
  });

  it("pre-rename permissionMode 'default' loads as 'ask'", () => {
    // Every install has records written before the rename. This asserts the
    // ALIAS path, which the coercion above would mask: an unrecognized value
    // also lands on "ask" via DEFAULT_PERMISSION_MODE, so a broken alias would
    // still look right here. Pin it by checking a NON-default legacy record too
    // — if "default" were being treated as garbage rather than as an alias, an
    // accompanying autonomousMode would win and this would come back "bypass".
    writeLegacyAgent("agent-legacy-spelling", { permissionMode: "default" });
    assert.equal(legacyModeOf(load("agent-legacy-spelling") ?? {}), "ask");

    writeLegacyAgent("agent-legacy-both", {
      permissionMode: "default",
      autonomousMode: true,
    });
    assert.equal(
      legacyModeOf(load("agent-legacy-both") ?? {}),
      "ask",
      "explicit (aliased) mode must win over the legacy boolean",
    );
  });

  it("scrubs both legacy fields on the next write, storing only `permission`", () => {
    writeLegacyAgent("agent-persist", { autonomousMode: true });
    const a = load("agent-persist");
    assert.ok(a);
    saveAgent(a);
    // Read the raw file to prove the legacy field was scrubbed ON DISK, not
    // merely hidden in memory by the load-time backfill.
    const raw = JSON.parse(
      readFileSync(join(tmpDir, "agents", "agent-persist.json"), "utf-8"),
    );
    // ONE stored representation (ADR-168): what reaches disk is the
    // canonical permission the legacy boolean always ran — never a legacy
    // field of either generation.
    assert.equal(
      raw.permission?.values?.["permission-mode"],
      "bypassPermissions",
    );
    assert.ok(!("permissionMode" in raw), "legacy mode not stored");
    assert.ok(!("autonomousMode" in raw), "old field not re-persisted to disk");
  });

  for (const [label, extra] of [
    ["a pre-ADR-115 record (legacy mode only)", { permissionMode: "auto" }],
    [
      "a record that stored both (every build ADR-115 → ADR-168)",
      {
        permissionMode: "auto",
        permission: {
          runtime: "claude-code",
          values: { "permission-mode": "acceptEdits" },
        },
      },
    ],
  ] as const) {
    it(`${label}: the legacy permissionMode is dropped from disk on the next write`, () => {
      const id = `agent-stale-${label.length}`;
      writeLegacyAgent(id, extra);
      const a = load(id);
      assert.ok(a);
      // In memory it's gone too: nothing downstream can read a stale copy.
      assert.ok(!("permissionMode" in a), "not carried in memory");
      saveAgent(a);
      const raw = JSON.parse(
        readFileSync(join(tmpDir, "agents", `${id}.json`), "utf-8"),
      );
      assert.ok(!("permissionMode" in raw), "not written back to disk");
      // legacy "auto" always ran acceptEdits: nothing changed but the shape.
      assert.equal(raw.permission?.values?.["permission-mode"], "acceptEdits");
    });
  }
});
