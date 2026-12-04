/**
 * Who is making the current API request, when it isn't the operator.
 *
 * Agents used to call the REST API with the OPERATOR token (security audit
 * V3), so the server could not tell an agent's call from the human's. The
 * channel server now authenticates with its per-agent token on the internal
 * socket (routes/agentApi.ts), and that router runs the real handler inside
 * `runAsAgent`. A handler that needs to know asks `getAgentCaller()`.
 *
 * AsyncLocalStorage rather than a request header: a header can be sent by
 * anyone who can reach the public listener, while this context is set only by
 * code that has already verified the agent's credential.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export interface AgentCaller {
  kind: "agent";
  sessionId: string;
}

/** A client of the HTTP MCP server on the control socket (ADR-169). It holds
 *  the operator token, but the MCP surface exists for AGENTS (and other
 *  tools) to drive the fleet, so it is treated as agent-initiated: a
 *  default-deny for that path, not proof of who is typing. */
export interface McpClientCaller {
  kind: "mcp-client";
}

export type Caller = AgentCaller | McpClientCaller;

const storage = new AsyncLocalStorage<Caller>();

export function runAsAgent<T>(caller: AgentCaller, fn: () => T): T {
  return storage.run(caller, fn);
}

export function runAsCaller<T>(caller: Caller, fn: () => T): T {
  return storage.run(caller, fn);
}

/** Run server-internal work (a record-driven respawn) with NO caller, even
 *  when it was scheduled from inside an agent's request: a timer or listener
 *  armed during that request inherits its context otherwise. */
export function runAsServer<T>(fn: () => T): T {
  return storage.exit(fn);
}

/** The verified agent behind this request, or undefined for anyone else. */
export function getAgentCaller(): AgentCaller | undefined {
  const c = storage.getStore();
  return c?.kind === "agent" ? c : undefined;
}

/**
 * Whether the current request came from an agent rather than the operator
 * (ADR-169): the channel server's per-agent-token path or the HTTP MCP. The
 * dashboard and REST with the operator token are NOT, and neither is
 * server-internal work (boot resume sweep, restart-all) outside a request.
 *
 * Detection, not access control: agents share the server's OS user and can
 * reach REST with a token (ADR-138), so this decides the DEFAULT for the
 * paths an agent is given, it doesn't wall a determined one off.
 */
export function initiatingCaller(): Caller | undefined {
  return storage.getStore();
}
