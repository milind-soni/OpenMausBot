// What a Store change says about threads when it commits (docs/design/threads-in-sqlite.md, section 3): which threads'
// records it writes, so a layout that keeps threads as rows writes only those, and which task objects it edits in place,
// so the rollback snapshot (server/registry-save.ts) copies only those instead of every thread of a bot that has
// thousands. Every commitBotChange and commitGroupChange in server/store.ts passes one.
import type { RegistryDurability, RegistryOwner, RegistryStore } from "./registry-store.ts";

type Thread = { threadId: string };

export interface ThreadChange {
  /** The threads whose records change; empty: only the owner's own record; undefined: its record or any thread. The
   * owner's record is written with any of them. */
  readonly ids: readonly string[] | undefined;
  /** The tasks the change edits in place; empty: none (it only assigns a new list or the owner's own fields);
   * undefined: any, so the rollback copies every task. */
  readonly touched: readonly object[] | undefined;
  /** The named threads leave the registry. */
  readonly gone?: true;
}

/** One thread's record changes in place. */
export const threadChanged = (task: Thread): ThreadChange => ({ ids: [task.threadId], touched: [task] });
/** Several threads' records change in place. */
export const threadsChanged = (tasks: readonly Thread[]): ThreadChange => ({ ids: tasks.map((task) => task.threadId), touched: tasks });
/** A new thread goes into a new list; no existing task is edited. */
export const threadAdded = (task: Thread): ThreadChange => ({ ids: [task.threadId], touched: [] });
/** These threads leave in a new list; no kept task is edited. A thread the deletion opens in their place is named
 * separately (changedInPlace), since it is not known until the change runs. */
export const threadsGone = (threadIds: readonly string[]): ThreadChange => ({ ids: threadIds, touched: [], gone: true });
/** Only the owner's own fields change. */
export const recordChanged: ThreadChange = { ids: [], touched: [] };
/** The owner's record and whichever of its threads the change decides as it runs. */
export const ownerChanged: ThreadChange = { ids: undefined, touched: undefined };

/** The registry call for `threads`: a deletion, or an upsert of the named threads at `durability`. */
export function saveThreadChange(registry: RegistryStore, owner: RegistryOwner, threads: ThreadChange, durability: RegistryDurability, write: () => void): void {
  if (threads.gone) registry.deleteThreads(owner, threads.ids ?? [], write);
  else if (owner.kind === "bot") registry.upsertThreads({ kind: "bot", id: owner.id }, threads.ids, durability, write);
  else if (durability === "later") throw new Error("a room's change is never deferred");
  else registry.upsertThreads({ kind: "group", id: owner.id }, threads.ids, durability, write);
}
