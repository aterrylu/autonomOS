/**
 * One `list_agents` line as the channel server shows it to an agent.
 *
 * The permission is included because this listing is the ONLY fleet view a
 * spawned agent has; without it an agent could not check a peer's autonomy,
 * only assume it (that gap turned one confused restart into a loop). Since
 * ADR-168 it also says which rule chose it, as the raw source id: this file
 * is bundled into dist.mjs and can't import core's wording. Fields an older
 * server didn't send are omitted, never guessed.
 */

import type { AgentInfo } from "@autonomos/core";

export function formatAgentLine(a: AgentInfo): string {
  return [
    `${a.name} (${a.uri}) — ${a.status}`,
    // The runtime's own values (ADR-115); the legacy mode only from an older
    // server that doesn't send them.
    a.permission
      ? ` — ${a.permission}`
      : a.permissionMode
        ? ` — ${a.permissionMode}`
        : "",
    a.permissionSource ? ` (from ${a.permissionSource})` : "",
  ].join("");
}
