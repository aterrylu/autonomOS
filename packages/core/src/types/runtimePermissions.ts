/**
 * Each runtime's permission options, in the runtime's OWN vocabulary.
 *
 * The single source for the per-runtime permission redesign (Terry, 2026-09-25):
 * every user-facing label is the canonical value the CLI itself accepts and
 * reports — no invented names — and each value's description is the CLI's own
 * wording (help text / schema), noted in `source`.
 *
 * PR 1 of the redesign: the table and the drift probe that checks it against
 * the INSTALLED CLI (server/runtimeProbe.ts). Nothing spawns from it yet; the
 * shared ask|auto|plan|bypass vocabulary (permissions.ts) still drives argv.
 *
 * `verifiedOn` records the CLI version each axis was last checked against by
 * hand. The runtime probe re-checks the installed version on every server start.
 */

import type { Provider } from "./agent";

export interface RuntimePermissionValue {
  /** The canonical value, exactly as the CLI accepts it. Also the label. */
  value: string;
  /** What it does, in the CLI's own words where the CLI documents it. */
  description: string;
  /** A behavior the user should know before picking it. */
  caveat?: string;
}

export interface RuntimePermissionAxis {
  /** The CLI's own name for the setting (flag or config key). */
  key: string;
  /** How autonomOS applies it — for docs and the drift probe. */
  via: string;
  /** Where the descriptions come from. */
  source: string;
  values: readonly RuntimePermissionValue[];
  /** EXPERIMENTAL in the CLI itself. */
  experimental?: boolean;
  /**
   * How the drift probe checks this axis against the installed CLI, without
   * starting a session: `parse-time` — an invalid value fails argv parsing
   * with the list of allowed choices; `config-load` — Codex's config loader
   * lists the allowed variants and loads (or rejects) each value we use;
   * `schema` — Codex's offline app-server schema lists the enum.
   */
  probe: "parse-time" | "config-load" | "schema";
  /**
   * Values the CLI still accepts that are deliberately NOT offered, and why —
   * so the drift probe doesn't report them as new.
   */
  notOffered?: readonly { value: string; why: string }[];
  /**
   * Set PER TURN inside the CLI, not at launch — autonomOS can show it but
   * cannot choose it for a spawn, so any non-default value is refused rather
   * than recorded (a record must never claim what the process isn't running).
   */
  perTurn?: { why: string };
}

/** What the drift probe found for one axis of the installed CLI. */
export interface RuntimeAxisCheck {
  key: string;
  /** Values the installed CLI accepts, or null if they couldn't be read. */
  accepted: string[] | null;
  /** Table values the installed CLI no longer accepts. */
  rejected: string[];
  /** Values the installed CLI accepts that the table doesn't list yet. */
  unlisted: string[];
}

/** The drift probe's verdict for one installed runtime. */
export interface RuntimePermissionCheck {
  version: string | null;
  checkedAt: string;
  /** The installed version differs from the version the table was verified on. */
  versionChanged: boolean;
  axes: RuntimeAxisCheck[];
  /** Set when the probe itself failed (binary missing, timeout, …). */
  error?: string;
  /** Non-permission flags a runtime depends on (Antigravity CLI's hidden
   *  `--csrf_token`, ADR-170): null = couldn't tell. */
  flags?: { flag: string; accepted: boolean | null; dependsOnIt: string }[];
}

export interface RuntimePermissions {
  runtime: Provider;
  verifiedOn: string;
  axes: readonly RuntimePermissionAxis[];
}

export const RUNTIME_PERMISSIONS: Readonly<
  Record<Provider, RuntimePermissions>
> = {
  "claude-code": {
    runtime: "claude-code",
    verifiedOn: "2.1.282",
    axes: [
      {
        key: "permission-mode",
        via: "--permission-mode <value> (bypassPermissions: --dangerously-skip-permissions)",
        source:
          "Claude Code --help choices; descriptions from Claude Code's permission-mode docs",
        probe: "parse-time",
        values: [
          {
            value: "manual",
            description:
              "Standard behavior: prompts for permission on first use of each tool.",
            // Measured (ADR-119, reversing ADR-115 pick 3): passing `--permission-mode manual`
            // explicitly left the agent's processes writing past teardown in
            // 3/18 spawns (0/18 without the flag, interleaved) and slowed the
            // median prompt receipt 691 → 1150ms. So it's spawned with NO flag,
            // and pinned to manual through the inline --settings
            // (`defaultMode: "default"`): with no flag, Claude Code 2.1.284+
            // would start in auto, or in your settings.json `defaultMode`.
          },
          {
            value: "acceptEdits",
            description: "Automatically accepts file edits for the session.",
          },
          {
            value: "auto",
            description: "A classifier approves or blocks each tool call.",
            caveat:
              "Falls back to manual when auto mode isn't available for your plan or model.",
          },
          {
            value: "dontAsk",
            description:
              "Denies anything that would prompt; only tools pre-approved by your permission rules run.",
            caveat:
              "Never prompts, so work that needs approval is refused rather than asked about.",
          },
          {
            value: "plan",
            description: "Can analyze but not modify files or run commands.",
          },
          {
            value: "bypassPermissions",
            description: "Skips all permission prompts.",
          },
        ],
      },
    ],
  },
  codex: {
    runtime: "codex",
    verifiedOn: "0.154.0",
    axes: [
      {
        key: "approval_policy",
        via: "-c approval_policy=<value> (daemon) / -a <value> (TUI)",
        source: "codex --help (--ask-for-approval)",
        probe: "config-load",
        notOffered: [
          {
            value: "on-failure",
            why: "removed; still loads but is silently coerced to on-request (0.154)",
          },
          {
            value: "untrusted",
            why: 'removed; the config loader rejects it ("no longer supported")',
          },
          {
            value: "granular",
            why: "a per-category object, not a single value",
          },
        ],
        values: [
          {
            value: "on-request",
            description: "The model decides when to ask the user for approval.",
          },
          {
            value: "never",
            description:
              "Never ask for user approval; execution failures are immediately returned to the model.",
          },
        ],
      },
      {
        key: "sandbox_mode",
        via: "-c sandbox_mode=<value> / -s <value>",
        source:
          "codex --help (--sandbox): the sandbox policy for model-generated shell commands",
        probe: "config-load",
        values: [
          {
            value: "read-only",
            description: "Model-generated commands can read but not write.",
          },
          {
            value: "workspace-write",
            description:
              "Model-generated commands can write inside the workspace.",
          },
          {
            value: "danger-full-access",
            description: "Model-generated commands run with no sandbox.",
          },
        ],
      },
      {
        key: "approvals_reviewer",
        via: "-c approvals_reviewer=<value>",
        source:
          "codex app-server schema (ApprovalsReviewer): who approval requests are routed to for review",
        probe: "config-load",
        values: [
          { value: "user", description: "Approval requests come to you." },
          {
            value: "auto_review",
            description: "Approval requests go through automatic review.",
          },
          {
            value: "guardian_subagent",
            description: "Approval requests go to a guardian subagent.",
          },
        ],
      },
      {
        key: "collaboration_mode",
        via: "per turn: turn/start { collaborationMode } — the --remote TUI starts its own turns (Shift+Tab); codex 0.154 has no client request to set it per thread",
        source: "codex app-server schema (ModeKind)",
        probe: "schema",
        experimental: true,
        perTurn: {
          why: "Codex picks its collaboration mode per turn (Shift+Tab in its TUI); autonomOS can't set it at launch",
        },
        values: [
          {
            value: "default",
            description: "Codex's default collaboration mode.",
          },
          { value: "plan", description: "Codex's Plan collaboration mode." },
        ],
      },
    ],
  },
  "gemini-cli": {
    runtime: "gemini-cli",
    verifiedOn: "0.46.0",
    axes: [
      {
        key: "approval-mode",
        via: "--approval-mode <value>",
        source: "gemini --help (--approval-mode)",
        probe: "parse-time",
        values: [
          { value: "default", description: "Prompt for approval." },
          { value: "auto_edit", description: "Auto-approve edit tools." },
          { value: "plan", description: "Read-only mode." },
          { value: "yolo", description: "Auto-approve all tools." },
        ],
      },
    ],
  },
  // Antigravity CLI (agy). Both axes are settings.json keys, applied per
  // process through `--settings` (never saved). Descriptions are agy's own docs
  // (/docs/cli/modes, /docs/settings). ADR-170.
  antigravity: {
    runtime: "antigravity",
    verifiedOn: "1.5.23",
    axes: [
      {
        key: "agentMode",
        via: '--settings {"agentMode": <value>} (default is written as "")',
        source: "agy docs: Choose an execution mode; settings.json agentMode",
        probe: "parse-time",
        values: [
          {
            value: "default",
            description:
              "Pauses for interactive diff review before modifying or creating files, and asks before running terminal commands.",
            // Pinned, not flagless: since agy 1.5.7 a session with agentMode
            // unset starts in `auto` where auto is available. agy's docs say
            // `agentMode: ""` selects default.
          },
          {
            value: "accept-edits",
            description:
              "Automatically approves file creations and edits inside your workspace, but still asks before running terminal commands.",
          },
          {
            value: "auto",
            description:
              "Automatically approves workspace file edits, runs terminal commands in the sandbox, and automatically evaluates commands outside the sandbox.",
            caveat:
              "Not available with a Gemini API key or on business and enterprise accounts; agy then starts in default.",
          },
          {
            value: "plan",
            description:
              "Prepends the /plan instruction prefix to analyze and outline steps before writing code.",
          },
        ],
      },
      {
        key: "toolPermission",
        via: '--settings {"toolPermission": <value>}',
        source: "agy docs: settings.json toolPermission",
        probe: "parse-time",
        values: [
          {
            value: "request-review",
            description:
              "Prompts for your approval before running write, bash, web, or MCP tools, unless an allow rule covers the action.",
          },
          {
            value: "proceed-in-sandbox",
            description:
              "Outside auto mode, sandboxed commands run without prompting and commands outside the sandbox ask for review.",
          },
          {
            value: "strict",
            description:
              "Always prompts for all non-read operations, overriding auto mode.",
          },
          {
            value: "always-proceed",
            description:
              "Approves every tool call without asking (what --dangerously-skip-permissions sets).",
          },
        ],
      },
    ],
  },
};

// ── An agent's permission setting, in its runtime's vocabulary ─────────────

/**
 * One agent's permission setting: a canonical value for EVERY axis of its
 * runtime (e.g. Codex: approval_policy, sandbox_mode, approvals_reviewer,
 * collaboration_mode). Always complete — `completePermission` fills any axis a
 * caller didn't name from the runtime's effective default.
 */
export interface RuntimePermission {
  runtime: Provider;
  values: Readonly<Record<string, string>>;
}

/**
 * What each runtime runs when nobody chose anything: exactly today's `ask`
 * behavior (ADR-115: migration keeps every agent's effective behavior).
 */
export const DEFAULT_RUNTIME_VALUES: Readonly<
  Record<Provider, Readonly<Record<string, string>>>
> = {
  "claude-code": { "permission-mode": "manual" },
  codex: {
    approval_policy: "on-request",
    sandbox_mode: "danger-full-access",
    approvals_reviewer: "user",
    collaboration_mode: "default",
  },
  "gemini-cli": { "approval-mode": "default" },
  antigravity: { agentMode: "default", toolPermission: "request-review" },
};

/** Every runtime with a permission table, in display order. */
export const PERMISSION_RUNTIMES: readonly Provider[] = [
  "claude-code",
  "codex",
  "gemini-cli",
  "antigravity",
];

/** Same runtime and the same value on every axis. */
export function samePermission(
  a: RuntimePermission,
  b: RuntimePermission,
): boolean {
  if (a.runtime !== b.runtime) return false;
  const keys = new Set([...Object.keys(a.values), ...Object.keys(b.values)]);
  for (const k of keys) if (a.values[k] !== b.values[k]) return false;
  return true;
}

/** Fill every axis the partial doesn't name from the runtime's default. */
export function completePermission(
  runtime: Provider,
  partial: Readonly<Record<string, string>> = {},
): RuntimePermission {
  return {
    runtime,
    // `?? {}`: a record can name a runtime this build no longer has a table
    // for (a removed provider, a test fake) — it gets no axes, never a crash.
    values: { ...(DEFAULT_RUNTIME_VALUES[runtime] ?? {}), ...partial },
  };
}

/** The runtime's default setting (see DEFAULT_RUNTIME_VALUES). */
export function defaultRuntimePermission(runtime: Provider): RuntimePermission {
  return completePermission(runtime);
}

/**
 * The shared-vocabulary mode an agent record carried before ADR-115, mapped to
 * the native setting it ACTUALLY ran — never a wider or narrower one. Codex
 * never supported `auto`/`plan`: both always ran as on-request.
 */
export function permissionFromLegacyMode(
  runtime: Provider,
  mode: "ask" | "auto" | "plan" | "bypass",
): RuntimePermission {
  const byRuntime: Record<
    Provider,
    Record<typeof mode, Record<string, string>>
  > = {
    "claude-code": {
      ask: { "permission-mode": "manual" },
      auto: { "permission-mode": "acceptEdits" },
      plan: { "permission-mode": "plan" },
      bypass: { "permission-mode": "bypassPermissions" },
    },
    codex: {
      ask: {},
      auto: {},
      plan: {},
      bypass: { approval_policy: "never" },
    },
    "gemini-cli": {
      ask: { "approval-mode": "default" },
      auto: { "approval-mode": "auto_edit" },
      plan: { "approval-mode": "plan" },
      bypass: { "approval-mode": "yolo" },
    },
    antigravity: {
      ask: {},
      auto: { agentMode: "accept-edits" },
      plan: { agentMode: "plan" },
      bypass: { toolPermission: "always-proceed" },
    },
  };
  return completePermission(runtime, byRuntime[runtime]?.[mode] ?? {});
}

/** A legacy mode that had no exact native equivalent on this runtime. */
export function legacyModeWasClamped(
  runtime: Provider,
  mode: "ask" | "auto" | "plan" | "bypass",
): boolean {
  return runtime === "codex" && (mode === "auto" || mode === "plan");
}

/**
 * The shared-vocabulary mode that runs EXACTLY this native setting, or
 * `undefined` when none does (Claude Code `auto`/`dontAsk`, a non-default Codex
 * sandbox, ...). This is what every record, API response and MCP result carries
 * as the legacy `permissionMode`.
 *
 * Echo-safe by construction: `permissionFromLegacyMode(runtime, legacyModeFor(p))`
 * is `p` whenever the result is defined, so a reader that sends the value back
 * (an old dashboard's Resume, an LLM parent relaying what `create_agent`
 * returned) can never change the agent. It used to be the NEAREST mode, and
 * Claude Code `auto` projected to `ask`: every auto agent was reported as
 * `ask`, and `/attach` echoed that back, resuming it as manual.
 */
export function legacyModeFor(
  p: RuntimePermission,
): "ask" | "auto" | "plan" | "bypass" | undefined {
  const near = nearestLegacyMode(p);
  return samePermission(permissionFromLegacyMode(p.runtime, near), p)
    ? near
    : undefined;
}

/**
 * The CLOSEST shared-vocabulary mode, lossy by nature (Claude Code `auto` →
 * `ask`). Only for classifying how permissive a value is (`neverAsks`); never
 * report it or send it anywhere (see `legacyModeFor`).
 */
function nearestLegacyMode(
  p: RuntimePermission,
): "ask" | "auto" | "plan" | "bypass" {
  const v = p.values;
  switch (p.runtime) {
    case "claude-code":
      return v["permission-mode"] === "bypassPermissions"
        ? "bypass"
        : v["permission-mode"] === "acceptEdits"
          ? "auto"
          : v["permission-mode"] === "plan"
            ? "plan"
            : "ask";
    case "codex":
      return v.approval_policy === "never" ? "bypass" : "ask";
    case "gemini-cli":
      return v["approval-mode"] === "yolo"
        ? "bypass"
        : v["approval-mode"] === "auto_edit"
          ? "auto"
          : v["approval-mode"] === "plan"
            ? "plan"
            : "ask";
    case "antigravity":
      // toolPermission wins: always-proceed approves everything in any mode.
      return v.toolPermission === "always-proceed"
        ? "bypass"
        : v.agentMode === "plan"
          ? "plan"
          : v.agentMode === "accept-edits" || v.agentMode === "auto"
            ? "auto"
            : "ask";
    default:
      return "ask"; // no table for this runtime (see completePermission)
  }
}

/**
 * Claude Code's hook `permission_mode` → its permission-mode value in our
 * table. The hooks spell manual as `default` (Claude Code's internal name);
 * every other value is the same word. An unknown value passes through as-is
 * (honest over tidy: a newer Claude Code mode still shows).
 */
export function claudeLiveMode(hookValue: unknown): string | undefined {
  if (typeof hookValue !== "string" || hookValue === "") return undefined;
  return hookValue === "default" ? "manual" : hookValue;
}

/**
 * The canonical display string: the CLI's own values, nothing invented.
 * Single-axis runtimes show the bare value (`acceptEdits`, `yolo`); Codex shows
 * `key=value` pairs, omitting axes still at Codex's own default where that
 * default is unambiguous (reviewer `user`, collaboration mode `default`).
 */
export function formatPermission(p: RuntimePermission): string {
  const axes = RUNTIME_PERMISSIONS[p.runtime]?.axes ?? [];
  if (axes.length === 1) return p.values[axes[0].key] ?? "";
  const quiet: Record<string, string> = {
    approvals_reviewer: "user",
    collaboration_mode: "default",
    toolPermission: "request-review",
  };
  return axes
    .filter(
      (a) => p.values[a.key] !== undefined && quiet[a.key] !== p.values[a.key],
    )
    .map((a) => `${a.key}=${p.values[a.key]}`)
    .join(" · ");
}

export type PermissionParseResult =
  | { ok: true; permission: RuntimePermission }
  | { ok: false; error: string };

/**
 * Parse a runtime's canonical value as an API caller gives it:
 * - single-axis runtimes: the bare value (`"acceptEdits"`, `"yolo"`);
 * - any runtime: `"key=value key=value"` (Codex's own `-c` spelling; spaces,
 *   commas or " · " between pairs) or an object `{ key: value }`.
 * Unnamed axes keep the runtime default. The error lists the valid values.
 */
export function parseRuntimePermission(
  runtime: Provider,
  input: string | Readonly<Record<string, unknown>>,
): PermissionParseResult {
  const axes = RUNTIME_PERMISSIONS[runtime]?.axes ?? []; // no table: see completePermission
  let pairs: Record<string, string> = {};
  if (typeof input === "string") {
    const s = input.trim();
    if (!s.includes("=")) {
      if (axes.length !== 1)
        return { ok: false, error: validValuesMessage(runtime) };
      pairs = { [axes[0].key]: s };
    } else {
      for (const part of s.split(/\s*(?:·|,|\s)\s*/).filter(Boolean)) {
        const eq = part.indexOf("=");
        if (eq <= 0) return { ok: false, error: validValuesMessage(runtime) };
        pairs[part.slice(0, eq)] = part.slice(eq + 1);
      }
    }
  } else {
    for (const [k, v] of Object.entries(input)) {
      if (typeof v !== "string")
        return { ok: false, error: validValuesMessage(runtime) };
      pairs[k] = v;
    }
  }
  for (const [key, value] of Object.entries(pairs)) {
    const axis = axes.find((a) => a.key === key);
    if (!axis || !axis.values.some((v) => v.value === value)) {
      return { ok: false, error: validValuesMessage(runtime) };
    }
    if (axis.perTurn && value !== DEFAULT_RUNTIME_VALUES[runtime][key]) {
      return { ok: false, error: `${key}=${value}: ${axis.perTurn.why}.` };
    }
  }
  return { ok: true, permission: completePermission(runtime, pairs) };
}

/** "Valid permission values for codex: approval_policy=on-request|never; …" */
export function validValuesMessage(runtime: Provider): string {
  const axes = RUNTIME_PERMISSIONS[runtime]?.axes ?? []; // no table: see completePermission
  const list = axes
    .filter((a) => !a.perTurn) // not settable at launch — see perTurn
    .map(
      (a) =>
        (axes.length === 1 ? "" : `${a.key}=`) +
        a.values.map((v) => v.value).join("|"),
    )
    .join("; ");
  return `Valid permission values for ${runtime}: ${list}`;
}

/**
 * A permission read back from disk, if it's still well-formed for `runtime`:
 * the right runtime, and every value still in the table. Missing axes are
 * filled from the default. Undefined means "rebuild it" (from the legacy mode).
 */
export function normalizeStoredPermission(
  runtime: Provider,
  raw: unknown,
): RuntimePermission | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as { runtime?: unknown; values?: unknown };
  if (r.runtime !== runtime || !r.values || typeof r.values !== "object")
    return undefined;
  const parsed = parseRuntimePermission(
    runtime,
    r.values as Record<string, unknown>,
  );
  return parsed.ok ? parsed.permission : undefined;
}

// ── How permissive a value is ───────────────────────────────────────────────

/**
 * The legacy shared-vocabulary mode an API reader is shown for an agent
 * (ADR-168): DERIVED from its canonical `permission` at the boundary, never
 * stored. Echo-safe (ADR-167): absent when no legacy mode spawns exactly it.
 */
export function legacyModeOf(a: {
  permission?: RuntimePermission;
}): "ask" | "auto" | "plan" | "bypass" | undefined {
  return a.permission ? legacyModeFor(a.permission) : undefined;
}

/** A value under which the agent never asks before acting (the old "bypass"). */
export function neverAsks(p: RuntimePermission): boolean {
  return nearestLegacyMode(p) === "bypass";
}

/**
 * Each axis's values from LEAST to MOST permissive — how much an agent may do
 * without a person saying yes. Claude's `dontAsk` sits below `manual`: it never
 * prompts, but it DENIES anything not already allowed. A reviewer agent that
 * answers approvals is more permissive than you answering them.
 */
export const PERMISSIVENESS: Readonly<
  Record<Provider, Readonly<Record<string, readonly string[]>>>
> = {
  "claude-code": {
    "permission-mode": [
      "plan",
      "dontAsk",
      "manual",
      "acceptEdits",
      "auto",
      "bypassPermissions",
    ],
  },
  codex: {
    approval_policy: ["on-request", "never"],
    sandbox_mode: ["read-only", "workspace-write", "danger-full-access"],
    approvals_reviewer: ["user", "auto_review", "guardian_subagent"],
  },
  "gemini-cli": {
    "approval-mode": ["plan", "default", "auto_edit", "yolo"],
  },
  antigravity: {
    agentMode: ["plan", "default", "accept-edits", "auto"],
    toolPermission: [
      "strict",
      "request-review",
      "proceed-in-sandbox",
      "always-proceed",
    ],
  },
};

/**
 * The axes on which `to` lets an agent do MORE than `from` (same runtime) —
 * what a switch from `from` to `to` would silently widen. Empty when `to` is
 * the same or narrower everywhere. Axes with no order (Codex's per-turn
 * collaboration mode) never count.
 */
export function widerAxes(
  from: RuntimePermission,
  to: RuntimePermission,
): Array<{ axis: string; from: string; to: string }> {
  if (from.runtime !== to.runtime) return [];
  const order = PERMISSIVENESS[to.runtime] ?? {};
  const out: Array<{ axis: string; from: string; to: string }> = [];
  for (const [axis, ranks] of Object.entries(order)) {
    const a = from.values[axis];
    const b = to.values[axis];
    if (a === undefined || b === undefined || a === b) continue;
    if (ranks.indexOf(b) > ranks.indexOf(a)) out.push({ axis, from: a, to: b });
  }
  return out;
}
