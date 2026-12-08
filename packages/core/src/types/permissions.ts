/**
 * Permission modes — how much autonomy a spawned agent has over tool use.
 *
 * Replaces the old coarse `autonomousMode: boolean`. Provider-agnostic: each
 * provider's buildArgs() maps this common enum to its native permission flags.
 * Our value names are OURS — a provider's own vocabulary may differ, and often
 * still uses the word "default" for what we call `ask`:
 *   - Claude Code: `--permission-mode acceptEdits|plan` + the legacy
 *     `--dangerously-skip-permissions` for bypass. `ask` emits NO flag — it is
 *     Claude Code's built-in behavior (see claudePermissionArgs for why passing
 *     `--permission-mode default` explicitly is actively harmful).
 *   - Gemini CLI:  `--approval-mode default|auto_edit|plan|yolo` (its
 *     `default` is our `ask`)
 *   - Codex:       `approval_policy=on-request|on-failure|never` (sandbox is
 *     always `danger-full-access` — autonomOS is the trust boundary, so Codex's
 *     OS sandbox is infra-locked, not a user choice). Codex's Plan
 *     collaboration mode and auto review exist but aren't wired up here.
 *
 * See ADR-045. The mapping is intentionally lossy where autonomOS doesn't wire
 * up a provider's mode (Codex `plan` and `auto`); those gaps are disabled in the UI and clamped + warned at the
 * spawn boundary rather than silently mis-mapped.
 */

import type { Provider } from "./agent";

/**
 * The canonical value list — the ONE place a mode is declared.
 *
 * A literal tuple rather than `PermissionMode[]` so schema definitions can
 * DERIVE from it: `z.enum()` and JSON Schema both need a non-empty tuple. The
 * four values used to be hand-copied into two Zod enums and one JSON Schema
 * with nothing tying the copies together; adding a fifth mode meant finding
 * all four by grep. Now the type itself is derived from this array, so a new
 * entry here propagates everywhere and an omission is a compile error.
 */
export const PERMISSION_MODES = ["ask", "auto", "plan", "bypass"] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return (
    typeof value === "string" &&
    (PERMISSION_MODES as readonly string[]).includes(value)
  );
}

/**
 * Pre-rename spellings still found in persisted data, mapped to current values.
 *
 * `"default"` was this enum's name for ask-before-acting until the value was
 * renamed to `"ask"`. The old name collided with the ordinary word "default" —
 * the MCP schema literally read "Default: default", and the dashboard had
 * already relabeled the option to "Ask" (PR #265), so the value and its own
 * label disagreed. Renaming the value fixed both.
 *
 * Every persisted layer (agent records, templates, dashboard localStorage) may
 * still hold the old spelling, so all of them normalize on read via
 * `permissionModeFromStored`.
 */
// `Object.create(null)` — NOT an object literal. A literal inherits from
// Object.prototype, so indexing it with an arbitrary stored string returns a
// prototype member for eight well-known keys: `permissionModeFromStored("toString")`
// would hand back a FUNCTION typed as PermissionMode, and `"__proto__"` an
// object. None of them equal a real mode, so this was never an
// escalation path — but a function reaching PERMISSION_MODE_INFO[mode] throws
// on dashboard mount, and on the server it survives `??` and then vanishes at
// JSON.stringify. A null-prototype map makes the lookup total.
// `Partial<>` is load-bearing, not decoration: without it the indexed access
// below types as `PermissionMode`, so the compiler cannot enforce this
// function's entire contract ("returns undefined for anything unrecognized")
// on the one line that produces the undefined.
const LEGACY_PERMISSION_MODE_ALIASES: Readonly<
  Partial<Record<string, PermissionMode>>
> = Object.assign(Object.create(null), { default: "ask" });

/** Spellings this enum used to use, still accepted on input and in storage. */
export const LEGACY_PERMISSION_MODE_SPELLINGS = ["default"] as const;

/**
 * Normalize a stored or requested permission mode to a current enum value.
 *
 * Returns `undefined` for anything unrecognized — callers decide whether that
 * means "apply the default" or "reject". Deliberately narrower than a
 * passthrough: normalizing at the boundary keeps exactly ONE spelling alive
 * past it, so no downstream comparison has to check for two.
 */
export function permissionModeFromStored(
  value: unknown,
): PermissionMode | undefined {
  if (isPermissionMode(value)) return value;
  if (typeof value !== "string") return undefined;
  return LEGACY_PERMISSION_MODE_ALIASES[value];
}

/**
 * Mode applied when nothing is specified anywhere in the resolution chain.
 *
 * `ask` — prompt before each privileged action (fail-closed). The original
 * ADR-045 cut shipped `bypass` to mirror the old pervasive `?? true`, but that
 * proved fragile: `bypass` emits `--dangerously-skip-permissions`, which the
 * real claude binary refuses in CI / under root, and it silently grants FULL
 * autonomy to any spawn that forgets to set a mode. A safe fallback matters
 * more than mirroring the old autonomy — callers that WANT autonomy ask for it
 * explicitly (`bypass`). Migration of EXISTING records is unchanged: an old
 * `autonomousMode: true` still maps to `bypass` via permissionModeFromLegacy,
 * so already-configured installs keep their prior behavior; only fresh/
 * unspecified spawns get the safe fallback. See ADR-045.
 */
export const DEFAULT_PERMISSION_MODE: PermissionMode = "ask";

/**
 * Migration helper (accept-and-discard): legacy `autonomousMode` boolean →
 * `permissionMode`. `true` preserved the skip-permissions behavior (→ bypass);
 * `false` kept prompts on (→ ask). Used at every persisted layer that stored
 * the old boolean.
 */
export function permissionModeFromLegacy(
  autonomousMode: boolean | undefined,
): PermissionMode | undefined {
  if (autonomousMode === undefined) return undefined;
  return autonomousMode ? "bypass" : "ask";
}

/** Human-facing descriptor for one permission mode, including per-provider
 *  behavior. Single source of truth shared by the server (provider mapping
 *  sanity) and the dashboard (the current-selection explainer). */
export interface PermissionModeDescriptor {
  mode: PermissionMode;
  /** Short label for the dropdown (e.g. "Accept edits"). */
  label: string;
  /** One-line summary of the mode, provider-agnostic. */
  summary: string;
  /** Per-provider plain-language behavior, for the explainer popover. */
  perProvider: Record<Provider, string>;
  /** Providers that cannot represent this mode (clamped to `ask`).
   *  Used to disable the option in that provider's UI. */
  unsupportedBy?: readonly Provider[];
}

export const PERMISSION_MODE_INFO: Record<
  PermissionMode,
  PermissionModeDescriptor
> = {
  ask: {
    mode: "ask",
    label: "Ask",
    summary: "Agent asks for approval before each privileged action.",
    perProvider: {
      // "ask" passes NO flag to Claude Code (ADR-061/119) but pins
      // `defaultMode: "default"` in the inline --settings, so neither
      // Claude Code's own no-flag default (auto since 2.1.284) nor a
      // ~/.claude/settings.json defaultMode can widen it.
      "claude-code":
        "Asks before each privileged action (permission-mode default)",
      "gemini-cli": "Prompts on each tool use",
      antigravity:
        "Asks before edits and commands (agentMode default, toolPermission request-review)",
      codex: "Asks on request (approval_policy: on-request)",
    },
  },
  auto: {
    mode: "auto",
    label: "Accept edits",
    summary:
      "Auto-approves file edits; still gates riskier actions where the provider can.",
    perProvider: {
      "claude-code": "Auto-accepts edits (acceptEdits)",
      "gemini-cli": "Auto-accepts edits (auto_edit)",
      antigravity: "Auto-accepts workspace edits (agentMode accept-edits)",
      // Codex DOES have an auto tier — automatic approval review
      // (`approvals_reviewer=auto_review`, `--approve-for-me`, codex 0.154) —
      // but autonomOS doesn't wire it up yet, so auto is clamped to Ask
      // (on-request), like `plan`. Pick Bypass for no approvals.
      codex:
        "Not wired up yet — Codex's auto review isn't supported in autonomOS, so this behaves like Ask; pick Bypass for no approvals",
    },
    unsupportedBy: ["codex"],
  },
  plan: {
    mode: "plan",
    label: "Plan",
    summary: "Read-only investigation — the agent plans but does not act.",
    perProvider: {
      "claude-code": "Read-only plan mode",
      "gemini-cli": "Read-only plan mode",
      antigravity: "Plans before acting (agentMode plan)",
      codex:
        "Not wired up yet — Codex's plan mode isn't supported in autonomOS, so this behaves like Ask",
    },
    unsupportedBy: ["codex"],
  },
  bypass: {
    mode: "bypass",
    label: "Bypass",
    summary: "Skips all permission prompts. Full autonomy.",
    perProvider: {
      "claude-code": "Skips all prompts (--dangerously-skip-permissions)",
      "gemini-cli": "Auto-approves everything (yolo)",
      antigravity: "Approves every tool call (toolPermission always-proceed)",
      codex: "No approvals (approval_policy: never)",
    },
  },
};
