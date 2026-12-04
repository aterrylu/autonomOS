/**
 * Which hook events belong to an agent, for runtimes whose hooks are global
 * and whose conversation id is only learned after spawn (Antigravity CLI,
 * ADR-168).
 *
 * agy has no flag to preset a conversation id, and its hooks come from one
 * global plugin, so two hazards need a filter (both measured on agy 1.5.23):
 *  - an agy process finishes the interrupted turn of ANOTHER conversation (one
 *    whose process was killed mid-turn) and fires that turn's hooks;
 *  - an agy the agent itself starts (a shell command inheriting its env)
 *    fires hooks with a different conversation id.
 *
 * So an agent is BOUND to one conversation id, and events from any other are
 * dropped. A `SessionStart` (agy fires it at the first message of a
 * conversation, never when finishing an old turn) in the agent's own working
 * directory binds — or rebinds, when the user starts a new conversation in the
 * agent's terminal. Everything before the first bind is dropped: an agy agent
 * has done nothing worth showing before its first message.
 *
 * Pure: the route supplies the facts and applies the decision.
 */

export type BindingDecision =
  | { kind: "accept" }
  | { kind: "bind"; conversationId: string }
  | { kind: "drop"; reason: string };

export function bindConversation(facts: {
  /** The conversation the agent is bound to, if any. */
  bound: string | undefined;
  /** The event's conversation id (undefined if it carries none). */
  conversationId: string | undefined;
  /** The event starts a conversation (agy's SessionStart). */
  isStart: boolean;
  /** The event's workspace includes the agent's working directory. */
  inAgentWorkdir: boolean;
}): BindingDecision {
  const { bound, conversationId, isStart, inAgentWorkdir } = facts;
  if (!conversationId) return { kind: "drop", reason: "no conversation id" };
  if (conversationId === bound) return { kind: "accept" };
  if (isStart && inAgentWorkdir) return { kind: "bind", conversationId };
  return {
    kind: "drop",
    reason: bound
      ? `conversation ${conversationId} is not the agent's (${bound})`
      : `conversation ${conversationId} before the agent's first SessionStart`,
  };
}
