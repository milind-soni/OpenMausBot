// The hooks of left-out-runs.ts, apart from it: the store itself imports that file, and these read the store.
import { useEffect } from "react";
import { botsToAsk, loadThread, type NamedThread } from "./left-out-runs";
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
