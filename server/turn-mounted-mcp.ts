// The MCP server names each thread's running turn mounted, kept for the permission resolver: removing a server
// does not stop an already-running turn, so a late report resolves against what that turn mounted — not the live
// config, where a shorter-prefix sibling could claim the removed server's tools and hide an ask behind a resolved
// tail that is not a literal ask tool.

const mountedByThread = new Map<string, readonly string[]>();

export const turnMountedMcp = {
  /** The server names a turn's integrations.custom ended with — its own, its member's and its lent mounts. */
  record(threadId: string, names: readonly string[]): void {
    mountedByThread.set(threadId, names);
  },
  /** The server names the permission resolver may match a flat report against: the turn's own mount when this
   * process mounted that turn, else the live mountable list (a turn this process never mounted, a provider
   * event outside one). */
  resolve(threadId: string, live: readonly string[]): readonly string[] {
    return mountedByThread.get(threadId) ?? live;
  },
  release(threadId: string): void {
    mountedByThread.delete(threadId);
  },
};
