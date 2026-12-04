/**
 * The channel server's `create_agent` → `POST /api/agents` body. Its own module
 * so the permission guard matrix (ADR-168) can drive the REAL mapping an agent's
 * create_agent call goes through, not a copy of it.
 *
 * Bundled into channel-server/dist.mjs: import nothing from @autonomos/core.
 */

export interface ChannelCreateAgentArgs {
  workingDirectory: string;
  name?: string;
  systemPrompt?: string;
  prompt?: string;
  resumeSessionId?: string;
  forkFrom?: string;
  permissionMode?: string;
  permission?: string;
  template?: string;
  manager?: string;
  project?: string;
  provider?: string;
  envPreset?: string;
}

/**
 * `callerName` (the calling agent's own name) becomes the manager when the
 * caller names none.
 */
export function createAgentRequestBody(
  args: ChannelCreateAgentArgs,
  callerName: string | undefined,
): Record<string, unknown> {
  return {
    workingDirectory: args.workingDirectory,
    name: args.name,
    prompt: args.prompt,
    // Raw CC/agent session id — the server's polymorphic resolver
    // reattaches a managed record or adopts an external CC session.
    resumeSessionId: args.resumeSessionId,
    forkFromAgentId: args.forkFrom,
    // Pass through, INCLUDING undefined. /api/agents owns the fallback so it
    // can prefer a resumed agent's own record over it — do not substitute a
    // default here.
    permissionMode: args.permissionMode,
    permission: args.permission,
    appendSystemPrompt: args.systemPrompt,
    template: args.template,
    manager: args.manager ?? callerName,
    project: args.project,
    provider: args.provider,
    envPreset: args.envPreset,
  };
}
