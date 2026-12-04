/**
 * The per-runtime permission model (ADR-115): canonical values, the migration
 * from the shared ask|auto|plan|bypass vocabulary, parsing API input, and the
 * canonical display string.
 *
 * The migration table is the load-bearing part: every legacy mode must map to
 * the native setting the agent ACTUALLY ran — never wider, never narrower.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  completePermission,
  DEFAULT_RUNTIME_VALUES,
  formatPermission,
  legacyModeFor,
  legacyModeWasClamped,
  neverAsks,
  PERMISSION_MODES,
  PERMISSIVENESS,
  type Provider,
  parseRuntimePermission,
  permissionFromLegacyMode,
  RUNTIME_PERMISSIONS,
  resolvePermission,
  widerAxes,
} from "@autonomos/core";

const RUNTIMES: Provider[] = ["claude-code", "codex", "gemini-cli"];

describe("defaults are exactly today's ask behavior", () => {
  it("every runtime's default is a valid value on every axis", () => {
    for (const r of RUNTIMES) {
      for (const axis of RUNTIME_PERMISSIONS[r].axes) {
        const v = DEFAULT_RUNTIME_VALUES[r][axis.key];
        assert.ok(
          axis.values.some((x) => x.value === v),
          `${r} ${axis.key} default ${v} isn't in the table`,
        );
      }
    }
  });
  it("Codex's default keeps today's sandbox (danger-full-access), not a tighter one", () => {
    assert.equal(
      DEFAULT_RUNTIME_VALUES.codex.sandbox_mode,
      "danger-full-access",
    );
    assert.equal(DEFAULT_RUNTIME_VALUES.codex.approval_policy, "on-request");
  });
});

describe("migration from the shared vocabulary keeps effective behavior", () => {
  const expected: Record<Provider, Record<string, string>> = {
    "claude-code": {
      ask: "manual",
      auto: "acceptEdits",
      plan: "plan",
      bypass: "bypassPermissions",
    },
    "gemini-cli": {
      ask: "default",
      auto: "auto_edit",
      plan: "plan",
      bypass: "yolo",
    },
    codex: {
      ask: "on-request",
      auto: "on-request",
      plan: "on-request",
      bypass: "never",
    },
    // agentMode is the primary axis; bypass lives on toolPermission (below).
    antigravity: {
      ask: "default",
      auto: "accept-edits",
      plan: "plan",
      bypass: "default",
    },
  };
  for (const r of RUNTIMES) {
    for (const mode of PERMISSION_MODES) {
      it(`${r} ${mode}`, () => {
        const p = permissionFromLegacyMode(r, mode);
        const primary = RUNTIME_PERMISSIONS[r].axes[0].key;
        assert.equal(p.values[primary], expected[r][mode]);
        if (r === "codex")
          assert.equal(p.values.sandbox_mode, "danger-full-access");
        if (r === "antigravity")
          assert.equal(
            p.values.toolPermission,
            mode === "bypass" ? "always-proceed" : "request-review",
          );
      });
    }
  }
  it("only Codex auto/plan were clamped (they get the one-time notice)", () => {
    const clamped = RUNTIMES.flatMap((r) =>
      PERMISSION_MODES.filter((m) => legacyModeWasClamped(r, m)).map(
        (m) => `${r}:${m}`,
      ),
    );
    assert.deepEqual(clamped, ["codex:auto", "codex:plan"]);
  });
  it("round-trips to the legacy projection wherever an exact equivalent exists", () => {
    for (const r of RUNTIMES) {
      for (const mode of PERMISSION_MODES) {
        if (legacyModeWasClamped(r, mode)) continue;
        assert.equal(
          legacyModeFor(permissionFromLegacyMode(r, mode)),
          mode,
          `${r} ${mode}`,
        );
      }
    }
  });
});

describe("legacyModeFor is echo-safe — reporting it can never re-level an agent", () => {
  /** Every combination of every axis value in a runtime's own table. */
  function everySetting(r: Provider) {
    let combos: Array<Record<string, string>> = [{}];
    for (const axis of RUNTIME_PERMISSIONS[r].axes)
      combos = combos.flatMap((c) =>
        axis.values.map((v) => ({ ...c, [axis.key]: v.value })),
      );
    return combos.map((v) => completePermission(r, v));
  }

  it("is absent, or names a mode that spawns EXACTLY this setting", () => {
    let checked = 0;
    for (const r of RUNTIMES) {
      for (const p of everySetting(r)) {
        checked++;
        const legacy = legacyModeFor(p);
        if (legacy === undefined) continue;
        assert.deepEqual(
          permissionFromLegacyMode(r, legacy),
          p,
          `${r} ${formatPermission(p)} reports "${legacy}", which spawns something else`,
        );
      }
    }
    assert.ok(checked > 20, `walked every runtime's table (${checked})`);
  });

  it("Claude Code auto and dontAsk have NO legacy mode (they used to say ask)", () => {
    for (const v of ["auto", "dontAsk"])
      assert.equal(
        legacyModeFor(
          completePermission("claude-code", { "permission-mode": v }),
        ),
        undefined,
        v,
      );
  });

  it("neverAsks still classifies by the NEAREST mode", () => {
    assert.equal(
      neverAsks(
        completePermission("claude-code", {
          "permission-mode": "bypassPermissions",
        }),
      ),
      true,
    );
    assert.equal(
      neverAsks(
        completePermission("claude-code", { "permission-mode": "auto" }),
      ),
      false,
    );
  });
});

describe("parseRuntimePermission — the API input", () => {
  it("single-axis runtimes take the bare canonical value", () => {
    const r = parseRuntimePermission("claude-code", "acceptEdits");
    assert.ok(r.ok);
    assert.equal(r.permission.values["permission-mode"], "acceptEdits");
  });
  it("Codex takes its own key=value spelling, and an object; unnamed axes keep the default", () => {
    for (const input of [
      "approval_policy=never sandbox_mode=danger-full-access",
      "approval_policy=never, sandbox_mode=danger-full-access",
      { approval_policy: "never", sandbox_mode: "danger-full-access" },
    ]) {
      const r = parseRuntimePermission("codex", input);
      assert.ok(r.ok, JSON.stringify(input));
      assert.equal(r.permission.values.approval_policy, "never");
      assert.equal(r.permission.values.approvals_reviewer, "user");
    }
  });
  it("rejects another runtime's value and lists the valid ones", () => {
    const r = parseRuntimePermission("gemini-cli", "bypassPermissions");
    assert.equal(r.ok, false);
    assert.match(
      r.ok ? "" : r.error,
      /gemini-cli: default\|auto_edit\|plan\|yolo/,
    );
  });
  it("rejects a bare value on a multi-axis runtime, naming each axis", () => {
    const r = parseRuntimePermission("codex", "never");
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /approval_policy=on-request\|never/);
  });
  it("refuses a PER-TURN axis value autonomOS can't apply at launch (never records it)", () => {
    const r = parseRuntimePermission("codex", "collaboration_mode=plan");
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.error, /per turn .*can't set it at launch/);
    // …and the valid-values list doesn't advertise it either.
    const list = parseRuntimePermission("codex", "never");
    assert.doesNotMatch(list.ok ? "" : list.error, /collaboration_mode/);
    // Its default is still accepted (a complete record names every axis).
    assert.ok(parseRuntimePermission("codex", "collaboration_mode=default").ok);
  });
  it("rejects an unknown key", () => {
    assert.equal(parseRuntimePermission("codex", "approval=never").ok, false);
  });
});

describe("formatPermission — the canonical display string", () => {
  it("bare value for single-axis runtimes", () => {
    assert.equal(
      formatPermission(
        completePermission("gemini-cli", { "approval-mode": "yolo" }),
      ),
      "yolo",
    );
  });
  it("Codex: key=value pairs, quiet about reviewer/collaboration defaults", () => {
    assert.equal(
      formatPermission(completePermission("codex")),
      "approval_policy=on-request · sandbox_mode=danger-full-access",
    );
    assert.equal(
      formatPermission(
        completePermission("codex", { approvals_reviewer: "auto_review" }),
      ),
      "approval_policy=on-request · sandbox_mode=danger-full-access · approvals_reviewer=auto_review",
    );
  });
  it("format → parse round-trips", () => {
    const p = completePermission("codex", {
      approval_policy: "never",
      approvals_reviewer: "auto_review",
    });
    const back = parseRuntimePermission("codex", formatPermission(p));
    assert.ok(back.ok);
    assert.deepEqual(back.permission, p);
  });
});

describe("permissiveness: neverAsks and widerAxes (ADR-138)", () => {
  it("neverAsks is exactly the old 'bypass' tier on every runtime", () => {
    assert.equal(
      neverAsks(
        completePermission("claude-code", {
          "permission-mode": "bypassPermissions",
        }),
      ),
      true,
    );
    assert.equal(
      neverAsks(completePermission("codex", { approval_policy: "never" })),
      true,
    );
    assert.equal(
      neverAsks(completePermission("gemini-cli", { "approval-mode": "yolo" })),
      true,
    );
    assert.equal(
      neverAsks(
        completePermission("claude-code", { "permission-mode": "auto" }),
      ),
      false,
    );
  });
  it("widerAxes names exactly what a switch would widen — and nothing when it narrows", () => {
    const cx = (v: Record<string, string>) => completePermission("codex", v);
    assert.deepEqual(
      widerAxes(
        cx({}),
        cx({ approval_policy: "never", sandbox_mode: "read-only" }),
      ),
      [{ axis: "approval_policy", from: "on-request", to: "never" }],
    );
    assert.deepEqual(widerAxes(cx({ sandbox_mode: "read-only" }), cx({})), [
      { axis: "sandbox_mode", from: "read-only", to: "danger-full-access" },
    ]);
    assert.deepEqual(widerAxes(cx({ approval_policy: "never" }), cx({})), []);
    const cc = (m: string) =>
      completePermission("claude-code", { "permission-mode": m });
    assert.equal(
      widerAxes(cc("dontAsk"), cc("manual")).length,
      1,
      "manual asks, dontAsk denies: manual is wider",
    );
    assert.equal(widerAxes(cc("auto"), cc("acceptEdits")).length, 0);
  });
  it("every value in the table has a rank (a new CLI value can't silently rank as 'least')", () => {
    for (const r of RUNTIMES)
      for (const axis of RUNTIME_PERMISSIONS[r].axes) {
        if (axis.perTurn) continue;
        const ranks = PERMISSIVENESS[r][axis.key] ?? [];
        for (const v of axis.values)
          assert.ok(
            ranks.includes(v.value),
            `${r} ${axis.key}=${v.value} has no rank`,
          );
      }
  });
});

describe("resolvePermission — the one precedence order (ADR-168)", () => {
  const cc = (v: string) =>
    completePermission("claude-code", { "permission-mode": v });
  const all = {
    runtime: "claude-code" as const,
    requested: { permission: cc("dontAsk"), legacy: false },
    record: cc("acceptEdits"),
    template: cc("plan"),
    operatorDefault: cc("auto"),
  };
  it("explicit > record > template > operator default > built-in", () => {
    const steps: Array<[Partial<typeof all>, string, string]> = [
      [{}, "dontAsk", "explicit"],
      [{ requested: undefined }, "acceptEdits", "record"],
      [{ requested: undefined, record: undefined }, "plan", "template"],
      [
        { requested: undefined, record: undefined, template: undefined },
        "auto",
        "operator-default",
      ],
      [
        {
          requested: undefined,
          record: undefined,
          template: undefined,
          operatorDefault: undefined,
        },
        "manual",
        "built-in",
      ],
    ];
    for (const [drop, value, source] of steps) {
      const r = resolvePermission({ ...all, ...drop });
      assert.equal(r.permission.values["permission-mode"], value, source);
      assert.equal(r.source, source);
    }
  });
  it("an explicit legacy spelling is labeled as such (Q4)", () => {
    assert.equal(
      resolvePermission({
        runtime: "claude-code",
        requested: { permission: cc("manual"), legacy: true },
      }).source,
      "explicit-legacy",
    );
  });
  it("refuses an input in another runtime's values", () => {
    assert.throws(() =>
      resolvePermission({
        runtime: "codex",
        operatorDefault: cc("auto"),
      }),
    );
  });
});
