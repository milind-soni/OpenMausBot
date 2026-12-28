import { useId, useRef } from "react";
import { Layout, X } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { SplitScreenThread } from "@/lib/split-screen-store";
import { TWO_SIDE_PANELS_FIT, useMediaQuery } from "@/lib/use-media-query";
import { RoomAudienceMark } from "@/components/TeamPrivateChatsLine";
import { useSplitScreenStore } from "@/lib/split-screen-store";
import { sameFields, useStoreSelector } from "@/state/store-select";

interface SplitScreenViewProps {
  left: SplitScreenThread | null;
  right: SplitScreenThread | null;
  onClose: () => void;
  onSwap: () => void;
  /** Opens the selected thread in the main chat instead of staying in split screen. */
  onOpenThread: (thread: SplitScreenThread) => void;
}

function resolveThreadLabels(
  state: {
    bots: Array<{ id: string; name: string; threadId: string; title?: string; tasks?: Array<{ threadId: string; title: string }> }>;
    groups: Array<{ id: string; name: string; threadId: string; tasks?: Array<{ threadId: string; title: string }> }>;
  },
  thread: SplitScreenThread,
): { ownerName: string; threadTitle: string; isRoom: boolean } {
  const group = state.groups.find((g) => g.id === thread.botId || g.threadId === thread.threadId || (g.tasks ?? []).some((task) => task.threadId === thread.threadId));
  const bot = group ? undefined : state.bots.find((b) => b.id === thread.botId || b.threadId === thread.threadId || (b.tasks ?? []).some((task) => task.threadId === thread.threadId));
  const owner = group ?? bot;
  const taskTitle = owner?.tasks?.find((task) => task.threadId === thread.threadId)?.title;
  return {
    ownerName: owner?.name ?? thread.botId,
    threadTitle: taskTitle ?? thread.threadId,
    isRoom: Boolean(group),
  };
}

function SplitScreenPane({
  thread,
  sideLabel,
  className,
  onOpenThread,
}: {
  thread: SplitScreenThread;
  sideLabel: string;
  className?: string;
  onOpenThread: (thread: SplitScreenThread) => void;
}) {
  const { ownerName, threadTitle, isRoom } = useStoreSelector((s) => resolveThreadLabels(s, thread), sameFields);

  return (
    <button
      type="button"
      data-split-screen-pane
      onClick={() => onOpenThread(thread)}
      className={cn(
        "flex flex-1 min-w-0 min-h-0 flex-col overflow-hidden text-left hover:bg-raised/30 focus-visible:outline-2 focus-visible:outline-offset-[-2px] transition-colors motion-reduce:transition-none",
        className,
      )}
    >
      <div className="w-full px-3 py-2 text-[12px] font-medium text-ink-secondary border-b border-hairline">
        {sideLabel}
      </div>
      <div className="w-full flex-1 overflow-auto p-4">
        <div className="text-center pt-10">
          <span className="block mb-2 text-[11px] font-medium text-ink-secondary">{t("splitScreen.threadLabel")}</span>
          <span className="block text-sm font-medium text-ink truncate max-w-[240px] mx-auto">{threadTitle}</span>
          <span className="block mt-3 text-[11px] font-medium text-ink-secondary">{t("splitScreen.botLabel")}</span>
          <span className="inline-flex max-w-[240px] items-center justify-center gap-1.5 text-sm font-medium text-ink">
            <span className="truncate">{ownerName}</span>
            {isRoom && <RoomAudienceMark />}
          </span>
        </div>
      </div>
    </button>
  );
}

/**
 * SplitScreenView renders two threads side by side so a person can jump between
 * two conversations at once.
 */
export function SplitScreenView({ left, right, onClose, onSwap, onOpenThread }: SplitScreenViewProps) {
  const horizontal = useMediaQuery(TWO_SIDE_PANELS_FIT);
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusEl = useRef(useSplitScreenStore.getReturnFocusEl()).current;
  const titleId = useId();

  useModalDialog(dialogRef, onClose, returnFocusEl);

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="fixed inset-0 z-50 flex flex-col bg-panel outline-none"
      data-split-screen-overlay
    >
      {/* Header bar */}
      <div className="flex items-center justify-between px-4 py-2 bg-control border-b border-hairline">
        <h2 id={titleId} className="text-[13px] font-medium text-ink-secondary">{t("splitScreen.title")}</h2>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onSwap}
            className="flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink"
            aria-label={t("splitScreen.swap")}
          >
            <Layout size={14} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-danger/[0.06] hover:text-danger"
            aria-label={t("splitScreen.close")}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Two thread panes */}
      <div className={cn("flex flex-1 min-h-0 overflow-hidden", horizontal ? "flex-row" : "flex-col")}>
        {left && (
          <SplitScreenPane
            thread={left}
            sideLabel={t("splitScreen.left")}
            className={horizontal ? "border-r border-hairline" : "border-b border-hairline"}
            onOpenThread={onOpenThread}
          />
        )}
        {right && (
          <SplitScreenPane
            thread={right}
            sideLabel={t("splitScreen.right")}
            onOpenThread={onOpenThread}
          />
        )}
      </div>
    </div>
  );
}
