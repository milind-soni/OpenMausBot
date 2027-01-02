import { isDeepStrictEqual } from "node:util";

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
  release(threadId: string): void {
    mountedByThread.delete(threadId);
  },
};
