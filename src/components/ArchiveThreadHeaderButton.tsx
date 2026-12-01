import { Archive } from "lucide-react";
import { t } from "@/lib/i18n";
import type { Bot, Task } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { isArchived, isWorking } from "./SidebarThreadRow";
import { UndoToast, useUndoToast } from "./UndoToast";

/** The open thread, when the Simple header may offer to archive it: never the main thread, and only when there is one to go back to. */
export function headerArchivableThread(bot: Pick<Bot, "threadId" | "mainThreadId" | "tasks">): Task | undefined {
  if (!bot.mainThreadId || bot.threadId === bot.mainThreadId) return undefined;
  const task = bot.tasks?.find((one) => one.threadId === bot.threadId);
  return task && !isArchived(task) ? task : undefined;
}

export function ArchiveThreadHeaderButton({ bot }: { bot: Pick<Bot, "id" | "threadId" | "mainThreadId" | "tasks" | "busy" | "switchingTo"> }) {
  const dispatch = useStoreDispatch();
  const [toast, setToast] = useUndoToast();
  const task = headerArchivableThread(bot);
  const toastView = <UndoToast toast={toast} onDone={() => setToast(null)} />;
  const { id: botId, mainThreadId } = bot;
  if (!task || !mainThreadId) return toastView;
  const { threadId } = task;
  const archive = () => {
    dispatch({ type: "updateTask", botId, threadId, patch: { archivedAt: Date.now() } });
    dispatch({ type: "switchTask", botId, threadId: mainThreadId });
    setToast({ text: t("sidebar.threads.hidden"), undo: () => {
      dispatch({ type: "updateTask", botId, threadId, patch: { archivedAt: null } });
      dispatch({ type: "switchTask", botId, threadId });
    } });
  };
  return (
    <>
      <button
        type="button"
        data-archive-thread
        onClick={archive}
        disabled={isWorking(task) || Boolean(bot.busy) || Boolean(bot.switchingTo)}
        aria-label={t("task.archive")}
        title={t("task.archive")}
        className="flex size-9 shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors duration-[120ms] hover:bg-ink/[0.06] hover:text-ink active:bg-ink/[0.08] disabled:opacity-40 motion-reduce:transition-none"
      >
        <Archive size={16} aria-hidden="true" />
      </button>
      {toastView}
    </>
  );
}
