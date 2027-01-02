import { isDeepStrictEqual } from "node:util";

import { providerRequestTool, providerResolvedToolAllowKey, providerToolConfig, type ProviderMcpTool } from "./provider-tool-allow.ts";

const mountedByThread = new Map<string, { names: readonly string[]; grants?: Record<string, unknown> }>();

export const turnMountedMcp = {
  /** The server names a turn's integrations.custom ended with — its own, its member's and its lent mounts. */
  record(threadId: string, names: readonly string[], grants?: Record<string, unknown>): void {
    mountedByThread.set(threadId, { names, grants });
  },
  unchanged(threadId: string, server: string, live: unknown): boolean {
    const turn = mountedByThread.get(threadId);
    return !!turn?.grants && turn.names.includes(server) && Object.hasOwn(turn.grants, server) && isDeepStrictEqual(turn.grants[server], live);
  },
  /** The server names the permission resolver may match a flat report against: the turn's own mount when this
   * process mounted that turn, else the live mountable list (a turn this process never mounted, a provider
   * event outside one). */
  resolve(threadId: string, live: readonly string[]): readonly string[] {
    return mountedByThread.get(threadId)?.names ?? live;
  },
  grant(threadId: string, instanceId: string, request: { tool: string; summary?: string; provider?: string; mcpTool?: ProviderMcpTool },
    live: readonly string[], servers: Record<string, unknown>) {
    const names = turnMountedMcp.resolve(threadId, live);
    const mounts = Object.fromEntries(names.map(name => [name, null]));
    const providerTool = providerRequestTool(request.tool, request.summary, mounts, request.mcpTool);
    const config = providerTool ? providerToolConfig(providerTool.server, servers, request.provider) : undefined;
    const stale = request.mcpTool && !turnMountedMcp.unchanged(threadId, request.mcpTool.server, config);
    return { providerTool, toolAllowKey: config === undefined || stale ? null : providerResolvedToolAllowKey(instanceId, providerTool, config) };
  },
  release(threadId: string): void {
    mountedByThread.delete(threadId);
  },
};
