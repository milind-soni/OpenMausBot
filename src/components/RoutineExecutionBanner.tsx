import { t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { useThreadRoutineRun } from "@/state/older-routine-runs";
import { openThread, type Bot } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreSelector } from "@/state/store-select";

/** Over the conversation a routine ran in: which routine it was, the way to its results and to its log. A run inside its
 * own results conversation (a wait finishing in this chat) needs none. */
export function RoutineExecutionBanner({ bot }: { bot: Bot }) {
  const store = useStoreRef(), showThreads = useShowThreads();
  const run = useThreadRoutineRun(bot.id, bot.threadId);
  const results = run?.resultsThreadId ?? run?.sourceThreadId;
  const canOpenResults = useStoreSelector((s) => Boolean(results) && [...s.bots, ...s.groups].some((owner) => owner.threadId === results || owner.tasks?.some((task) => task.threadId === results)));
  if (!run || results === bot.threadId) return null;
  return (
    <div className="mx-5 mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[12px] text-ink-secondary">
      <span className="min-w-0 flex-1 truncate">{t("routines.executionDetails", { name: run.routineName })}</span>
      {canOpenResults && results && <button type="button" onClick={() => openThread(store.dispatch, { botId: bot.id, threadId: results }, store.state(), showThreads)} className="rounded px-2 py-1 text-accent hover:bg-raised">{t("routines.results.back")}</button>}
      <button type="button" onClick={() => store.dispatch({ type: "showRoutines", section: "history", routineId: run.routineId, botId: bot.id })} className="rounded px-2 py-1 hover:bg-raised hover:text-ink">{t("routines.logs")}</button>
    </div>
  );
}
