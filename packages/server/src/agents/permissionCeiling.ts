/**
 * Agent-initiated work may not be WIDER than the operator's default (ADR-169).
 *
 * "Wider" is the per-runtime order in core (`PERMISSIVENESS` / `widerAxes`,
 * ADR-138): a value is wider when, on any axis, it lets an agent do more
 * without a person saying yes. The ceiling is the operator's default for that
 * runtime (Settings → Runtimes), else the built-in default. Equal or
 * stricter is allowed; wider is REFUSED, never clamped, so the caller learns
 * what didn't happen instead of getting a different agent than it asked for.
 *
 * Who counts as "agent-initiated" is `initiatingCaller()` (callerContext.ts):
 * the channel server's per-agent-token path and the HTTP MCP. That is
 * detection plus a default-deny on the paths agents are given, not a wall:
 * agents run as the server's OS user and can reach REST with a token.
 */

import {
  completePermission,
  defaultRuntimePermission,
  formatPermission,
  type Provider,
  type RuntimePermission,
  widerAxes,
} from "@autonomos/core";
import { initiatingCaller } from "../callerContext.js";
import { getProvider } from "../providers/index.js";
import { pushServerNotification } from "../routes/hooks.js";
import { operatorDefaultPermission } from "../settings.js";

/** The most an agent-initiated spawn may run, and where that came from. */
export function agentCeiling(runtime: Provider): {
  permission: RuntimePermission;
  from: "your default" | "the built-in default";
} {
  const op = operatorDefaultPermission(runtime);
  return op
    ? { permission: op, from: "your default" }
    : {
        permission: defaultRuntimePermission(runtime),
        from: "the built-in default",
      };
}

/** Who asked, in the words the operator's notice uses. */
function callerWords(): string {
  const c = initiatingCaller();
  if (c?.kind === "agent") return "An agent";
  return "An MCP client";
}

/**
 * The refusal message when `permission` is wider than the ceiling, or
 * undefined when it is allowed (or the caller isn't an agent). Also tells
 * the operator, once per refusal, in the bell.
 *
 * `what` names the thing refused, e.g. `spawn "worker"` or `template "x"`;
 * `runtimeName` is the runtime's display name ("Claude Code").
 */
export function refuseIfAboveCeiling(
  permission: RuntimePermission,
  what: string,
  runtimeName: string,
): string | undefined {
  if (!initiatingCaller()) return undefined;
  const ceiling = agentCeiling(permission.runtime);
  const wider = widerAxes(ceiling.permission, permission);
  if (wider.length === 0) return undefined;
  const name = runtimeName;
  const axes = wider.map((w) => `${w.axis} ${w.from} → ${w.to}`).join(", ");
  const message =
    `Refused: ${what} asked for ${name} ${formatPermission(permission)}, ` +
    `which is wider than ${ceiling.from} (${formatPermission(ceiling.permission)}; ${axes}). ` +
    "An agent can't start anything with more autonomy than the operator's default. " +
    "Ask the operator to start it from the dashboard, or use the default or something stricter.";
  pushServerNotification(
    `${callerWords()} asked for more autonomy than your default and was refused: ${what} wanted ${name} ${formatPermission(permission)}; your ceiling is ${formatPermission(ceiling.permission)} (${ceiling.from}).`,
  );
  return message;
}

/**
 * A template write by an agent may not pin any runtime WIDER than its
 * ceiling: an agent that could, would pin bypass and then spawn from it, so
 * the refusal belongs at write time too (ADR-169). Returns the first refusal.
 */
export function refuseTemplatePinsAboveCeiling(
  name: string,
  pins: Partial<Record<Provider, Record<string, string>>> | undefined,
): string | undefined {
  if (!pins || !initiatingCaller()) return undefined;
  for (const [runtime, values] of Object.entries(pins) as Array<
    [Provider, Record<string, string>]
  >) {
    const refusal = refuseIfAboveCeiling(
      completePermission(runtime, values),
      `template "${name}"`,
      getProvider(runtime).displayName,
    );
    if (refusal) return refusal;
  }
  return undefined;
}
