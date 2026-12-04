/**
 * Derived, non-persisted fields the dashboard needs on a WHOLE agent record.
 * Applied at every boundary that ships one — the REST `GET /api/agents`
 * list/item, the `/ws/agents` reconcile snapshot, and the `agent.created` /
 * `agent.attached` deltas (installed verbatim client-side, so an un-enriched one
 * would blank the derived fields). One function so a new derived field can't be
 * wired into three boundaries and forgotten at the fourth.
 */

import { type Agent, legacyModeOf, type PermissionMode } from "@autonomos/core";
import { cachedGitBranch } from "./gitBranch.js";
import { withPendingHandoffCount } from "./handoffEnrich.js";

/** A record as the API ships it. `permissionMode` is no longer stored
 *  (ADR-168): it is DERIVED here, echo-safe (ADR-167), so REST and socket
 *  readers keep the field they always had. Absent when no legacy mode spawns
 *  exactly this permission. */
export type ApiAgent = Agent & { permissionMode?: PermissionMode };

export function enrichAgent(a: Agent): ApiAgent {
  const enriched = withPendingHandoffCount(a);
  // Always SAY something: "" = "looked, no branch" (non-git, detached,
  // unreadable). Omitting it made the snapshot disagree with the live patch
  // (which sends ""), so after a reload a Claude row fell back to its stale
  // JSONL branch — the exact case "" exists to prevent (nox).
  return {
    ...enriched,
    gitBranch: cachedGitBranch(a.workingDirectory) ?? "",
    permissionMode: legacyModeOf(a),
  };
}
