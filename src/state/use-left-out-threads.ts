// The hooks of left-out-runs.ts, apart from it: the store itself imports that file, and these read the store.
import { useEffect, useState } from "react";
import { botsToAsk, lacksRuns, loadEveryThread, loadThread, mayBeLeftOut, onceLoaded, type NamedThread } from "./left-out-runs";
import type { Bot } from "./store";
import { useOptionalStoreRef } from "./store-ref";
import { useStoreDispatch, useStoreSelector } from "./store-select";

/** Loads the named conversations a view shows that nothing here holds, so it draws them as it does any other. */
export function useLeftOutThreads(threads: ReadonlyArray<NamedThread | undefined>): void {
  const dispatch = useStoreDispatch();
  // One string, so a render that asks for the same ones starts nothing.
  const missing = useStoreSelector((state) => threads.flatMap((thread) => (thread
    ? botsToAsk(state, thread).map((botId) => `${botId}/${thread.threadId}`) : [])).join("\n"));
  useEffect(() => {
    if (!missing) return;
    for (const key of new Set(missing.split("\n"))) {
      const slash = key.indexOf("/");
      void loadThread(dispatch, key.slice(0, slash), key.slice(slash + 1));
    }
  }, [missing, dispatch]);
}

export const useLeftOutThread = (botId: string | undefined, threadId: string | undefined): void =>
  useLeftOutThreads(threadId ? [{ botId, threadId }] : []);

/** The same for one bot's conversations, for a view that is handed the bot. */
export function useLeftOutOf(bot: Pick<Bot, "id" | "threadId" | "tasks" | "threadCounts">, threadIds: readonly string[]): void {
  const dispatch = useStoreDispatch(), { id } = bot;
  const missing = [...new Set(threadIds)].filter((threadId) => mayBeLeftOut(bot, threadId)).join("\n");
  useEffect(() => { if (missing) for (const threadId of missing.split("\n")) void loadThread(dispatch, id, threadId); }, [missing, id, dispatch]);
}

/** The same for a link in markdown, which is also drawn where there is no store: nothing is asked there. */
export function useLinkedThread(address: NamedThread | null): void {
  const store = useOptionalStoreRef(), botId = address?.botId, threadId = address?.threadId;
  useEffect(() => {
    if (store && threadId) onceLoaded(store.dispatch, store.state(), { botId, threadId }, () => {});
  }, [store, botId, threadId]);
}

/** For a view that adds up all of a bot's conversations: reads the bot whole when finished runs are missing here. False
 * until they are held; a read that failed says true, and the view shows what there is. */
export function useEveryThread(bot: Pick<Bot, "id" | "tasks" | "threadCounts">): boolean {
  const dispatch = useStoreDispatch(), { id, threadCounts } = bot, lacks = lacksRuns(bot);
  const [readFor, setReadFor] = useState<string | null>(null);
  useEffect(() => {
    if (!lacks) return;
    let current = true;
    void loadEveryThread(dispatch, { id, threadCounts }).catch(() => {}).then(() => { if (current) setReadFor(id); });
    return () => { current = false; };
  }, [id, lacks, threadCounts, dispatch]);
  return !lacks || readFor === id;
}
