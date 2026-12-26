import type { BotRecord } from "./store.ts";

/** Every thread may read differently after one of these: a thread without a model of its own shows its bot's, and the
 * main thread's title and the thread list hang on the rest. */
const ANY_THREAD = ["modelSelection", "tasks", "threadId", "mainThreadChoice", "mainThreadKept", "defaultBot"] as const satisfies readonly (keyof BotRecord)[];
/** Copied to the open thread. */
const OPEN_THREAD = ["resumeCursors", "rewound", "pinnedMessageId"] as const satisfies readonly (keyof BotRecord)[];

/** The threads `Store.patchBot` changes beside the bot's own fields, for its change's `threadIds`: undefined when it may
 * be any of them. `touched`: threads the caller changed in place before the patch. */
export function threadsPatched(patch: Partial<BotRecord>, open: { threadId: string } | undefined, unread: { threadId: string } | undefined, touched: readonly string[] = []): string[] | undefined {
  const has = (key: keyof BotRecord) => Object.hasOwn(patch, key);
  if (ANY_THREAD.some(has)) return undefined;
  const threads = [OPEN_THREAD.some(has) ? open : undefined, unread];
  return [...new Set([...threads.flatMap((thread) => thread ? [thread.threadId] : []), ...touched])];
}
