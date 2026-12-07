/**
 * Codex usage helpers. Reuses the generic color/reset/age formatters from the
 * claude-usage plugin (they're pure and provider-neutral) and adds the
 * Codex-specific dynamic window label + title.
 */

export {
  timeAgo,
  timeUntilReset,
  utilizationColor,
} from "../claude-usage/utils";

/**
 * Compact span label for a rate-limit window derived from its length in minutes.
 * Codex window lengths are plan-dependent (free plan reports a 30-day primary;
 * paid plans a 5h secondary + 7d weekly primary), so we label DYNAMICALLY from
 * the reported length rather than hardcoding "5h"/"7d".
 *   300 → "5h", 1440 → "1d", 10080 → "7d", 43200 → "30d", 90 → "90m".
 */
export function windowLabel(windowMinutes: number): string {
  if (!windowMinutes || windowMinutes <= 0) return "";
  if (windowMinutes % 1440 === 0) return `${windowMinutes / 1440}d`;
  if (windowMinutes % 60 === 0) return `${windowMinutes / 60}h`;
  return `${windowMinutes}m`;
}

/**
 * Human title for a window derived from its length — NOT from which field
 * (primary/secondary) carried it. This keeps the label honest across plans: a
 * free plan's 30-day window reads "Monthly", a paid plan's 5h/7d windows read
 * "Session"/"Weekly". Deriving from the data (not the field name) also makes us
 * immune to any primary/secondary field-semantics differences between plans.
 */
export function windowTitle(windowMinutes: number): string {
  if (!windowMinutes || windowMinutes <= 0) return "Usage";
  if (windowMinutes <= 360) return "Session"; // ~5h rolling window
  if (windowMinutes < 10080) return "Daily";
  if (windowMinutes < 43200) return "Weekly"; // 7d
  return "Monthly"; // 30d+
}

/** Bare ChatGPT plan ids the generic formatter would mangle ("prolite" →
 *  "Prolite"). Mirrors codexbar (CodexPlanFormatting.swift, #5206): OpenAI's
 *  Pro lineup is now Pro 100 / Pro 200 / Pro 500, but the usage endpoint still
 *  reports only `prolite` / `pro`, so the pill shows those ids as "Pro Lite" /
 *  "Pro" and never infers a quota multiplier (the old "Pro 5x" / "Pro 20x"
 *  names stopped being true when OpenAI doubled the Pro 100 tier's Work and
 *  Codex allowance: help.openai.com "About ChatGPT Pro tiers").
 *  Keyed by the id with separators stripped, so every spelling of one plan
 *  (`prolite` / `pro_lite` / `pro-lite`) is one row here. */
const PLAN_DISPLAY_NAMES: Record<string, string> = {
  pro: "Pro",
  prolite: "Pro Lite",
};

/** Plan-id words spelled in caps ("k12" → "K12", "gpt" → "GPT"). Mirrors the
 *  server's lane prettifier (limitLabels.ts) so the two never disagree on a
 *  shared token. */
const PLAN_UPPERCASE_WORDS = new Set(["cbp", "gpt", "k12"]);

/**
 * Human plan name for the panel pill. Known ids map to their marketing name;
 * an UNKNOWN id is never hidden — it renders word-split and capitalized
 * ("free_workspace" → "Free Workspace") so a plan OpenAI adds tomorrow still
 * shows something readable. Null when there's no plan at all.
 */
export function formatPlan(plan?: string | null): string | null {
  const raw = plan?.trim();
  if (!raw) return null;
  const key = raw.toLowerCase().replace(/[-_\s]+/g, "");
  // Own-property check: a plain-object index would hand back `constructor`
  // (a function) or `__proto__` (an object) for an adversarial plan id.
  if (Object.hasOwn(PLAN_DISPLAY_NAMES, key)) return PLAN_DISPLAY_NAMES[key];
  // Split KEEPING each separator: whether a digit word joins with "-" depends
  // on what separated it in the id, not just on the word.
  const parts = raw.split(/([-_\s]+)/);
  let out = "";
  for (let i = 0; i < parts.length; i += 2) {
    const w = parts[i];
    if (!w) continue;
    const lower = w.toLowerCase();
    const word = PLAN_UPPERCASE_WORDS.has(lower)
      ? lower.toUpperCase()
      : w.charAt(0).toUpperCase() + w.slice(1);
    if (!out) {
      out = word;
      continue;
    }
    // Same joining rule as the server's prettifyLimitName for ids: a version
    // token stays attached to its prefix ("gpt-5" → "GPT-5"). An already
    // readable label keeps its space ("Pro 100" stays "Pro 100").
    const sep = parts[i - 1] ?? "";
    out += /^\d/.test(w) && !/\s/.test(sep) ? `-${word}` : ` ${word}`;
  }
  return out || raw;
}
