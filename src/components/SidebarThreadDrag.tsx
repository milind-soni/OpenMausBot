import { useState, type DragEvent } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

export const THREAD_DRAG_TYPE = "application/x-openmausbot-thread";

/** A folder's id, or null for the bot's threads outside any folder. */
type Landing = string | null;

const carries = (event: DragEvent<HTMLElement>) => event.dataTransfer.types.includes(THREAD_DRAG_TYPE);
const closestData = (target: EventTarget | null, attribute: string): string | undefined =>
  target instanceof Element ? target.closest(`[${attribute}]`)?.getAttribute(attribute) ?? undefined : undefined;

/** Dragging a bot's thread rows into one of its folders, or out of one. A list takes only a drag that began in it, so
 * never another bot's thread. */
export function useSidebarThreadDrag({ tasks, folderIds, onMove }: {
  tasks: readonly { threadId: string; projectId?: string }[];
  folderIds: readonly string[];
  onMove: (task: { threadId: string }, projectId: string | null) => void;
}) {
  const [moving, setMoving] = useState<{ threadId: string; from: Landing } | null>(null);
  const [landing, setLanding] = useState<Landing | undefined>(undefined);
  const folderAt = (target: EventTarget | null): Landing => {
    const id = closestData(target, "data-sidebar-project");
    return id !== undefined && folderIds.includes(id) ? id : null;
  };
  const end = () => { setMoving(null); setLanding(undefined); };
  return {
    zone: {
      onDragStart: (event: DragEvent<HTMLElement>) => {
        const threadId = closestData(event.target, "data-sidebar-thread-row");
        const task = tasks.find((candidate) => candidate.threadId === threadId);
        if (!task) return;
        event.stopPropagation();
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(THREAD_DRAG_TYPE, task.threadId);
        setMoving({ threadId: task.threadId, from: task.projectId !== undefined && folderIds.includes(task.projectId) ? task.projectId : null });
      },
      onDragEnd: (event: DragEvent<HTMLElement>) => { if (carries(event)) { event.stopPropagation(); end(); } },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setLanding(undefined);
      },
    },
    /** For the list's own onDragOver, which also takes folder drags. */
    over: (event: DragEvent<HTMLElement>) => {
      if (!carries(event)) return;
      event.stopPropagation();
      const to = folderAt(event.target);
      if (!moving || to === moving.from) { event.dataTransfer.dropEffect = "none"; setLanding(undefined); return; }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setLanding(to);
    },
    /** For the list's own onDrop, which also takes folder drags. */
    drop: (event: DragEvent<HTMLElement>) => {
      if (!carries(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const to = folderAt(event.target);
      if (moving && to !== moving.from) onMove({ threadId: moving.threadId }, to);
      end();
    },
    into: (folderId: string) => landing === folderId,
    /** Shown only while a filed thread is dragged: somewhere to drop it out of its folder, even when no thread sits outside one. */
    slot: moving?.from ? (
      <div data-thread-drop-unfiled="" className={cn("mx-2 my-1 flex h-9 items-center justify-center rounded-[8px] border border-dashed text-[13px] leading-[18px]",
        landing === null ? "border-accent bg-accent/10 text-ink" : "border-ink/20 text-ink-secondary")}>{t("folder.dropOut")}</div>
    ) : null,
  };
}
