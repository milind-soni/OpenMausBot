// Which conversations wait on work the runtime holds. A routine that is due asks this about every run it kept (up to
// two thousand), so one read of the open rows answers for all of them, until a row is written.
import type { RuntimeStore } from "./store.ts";

/** The conversations that handed out work still open, and those whose own turn the runtime will resume. */
function readPending(store: RuntimeStore): Set<string> {
  const open = new Map(store.all({ nonTerminal: true }).map((row) => [row.id, row]));
  const pending = new Set<string>();
  for (const row of open.values()) {
    const requester = row.parentId && row.reply !== "none" ? open.get(row.parentId) : undefined;
    if (requester) pending.add(requester.assignee.destination.threadId);
  }
  for (const root of open.values()) {
    const { threadId, groupId } = root.assignee.destination;
    if (root.parentId || groupId || root.status === "queued" || pending.has(threadId)) continue;
    // A turn still running is resumed too when work it handed out has already ended: it gets the results.
    if (root.status !== "running" || store.children(root.id).some((child) => child.reply !== "none" && child.createdAt >= (root.startedAt ?? 0))) pending.add(threadId);
  }
  return pending;
}

/** Reads again only once `store` was written since. */
export function pendingWork(store: RuntimeStore): () => ReadonlySet<string> {
  let kept: { revision: number; threads: Set<string> } | undefined;
  return () => {
    const revision = store.revision();
    if (kept?.revision !== revision) kept = { revision, threads: readPending(store) };
    return kept.threads;
  };
}
