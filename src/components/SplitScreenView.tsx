import { useMemo } from "react";
import { Layout, Maximize, Minimize, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useMediaQuery } from "@/lib/use-media-query";
import { TWO_SIDE_PANELS_FIT } from "@/lib/use-media-query";

export interface SplitScreenThread {
  botId: string;
  threadId: string;
}

interface SplitScreenViewProps {
  left: SplitScreenThread | null;
  right: SplitScreenThread | null;
  onClose: () => void;
  onSwap: () => void;
  /** Opens the selected thread in the main chat instead of staying in split screen. */
  onOpenThread: (thread: SplitScreenThread) => void;
}

/**
 * SplitScreenView renders two threads side by side so a person can work on
 * two conversations at once.
 */
export function SplitScreenView({ left, right, onClose, onSwap }: SplitScreenViewProps) {
  const horizontal = useMediaQuery(TWO_SIDE_PANELS_FIT);

  return (
    <div
      className={cn(
        "fixed inset-0 z-50 flex flex-col bg-panel",
        horizontal ? "flex-row" : "flex-col"
      )}
      data-split-screen-overlay
    >
      {/* Header bar */}
      <div className="flex items-center justify-between px-4 py-2 bg-control border-b border-hairline">
        <span className="text-[13px] font-medium text-ink-secondary">{t("splitScreen.title")}</span>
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
      <div className="flex-1 flex overflow-hidden">
        {left && (
          <div
            onClick={() => onOpenThread(left)}
            onKeyDown={(e) => { if (e.key === "Enter") onOpenThread(left); }}
            role="button"
            tabIndex={0}
            className={cn(
              "flex-1 min-w-0 border-r border-hairline overflow-hidden flex flex-col hover:bg-raised/30 transition-colors",
              horizontal ? "h-full" : "w-full"
            )}
          >
            <div className="px-3 py-2 text-[12px] font-medium text-ink-secondary border-b border-hairline">
              {t("splitScreen.left")}
            </div>
            <div className="flex-1 overflow-auto p-4">
              <div className="text-center pt-10">
                <span className="block mb-2 text-[11px] font-medium text-ink-secondary">{t("splitScreen.threadLabel")}</span>
                <span className="block text-sm font-medium text-ink truncate max-w-[200px] mx-auto">{left.threadId}</span>
                <span className="block mt-3 text-[11px] font-medium text-ink-secondary">{t("splitScreen.botLabel")}</span>
                <span className="block text-sm font-medium text-ink truncate max-w-[200px] mx-auto">{left.botId}</span>
              </div>
            </div>
          </div>
        )}
        {right && (
          <div
            onClick={() => onOpenThread(right)}
            onKeyDown={(e) => { if (e.key === "Enter") onOpenThread(right); }}
            role="button"
            tabIndex={0}
            className={cn(
              "flex-1 min-w-0 overflow-hidden flex flex-col hover:bg-raised/30 transition-colors",
              horizontal ? "h-full" : "w-full"
            )}
          >
            <div className="px-3 py-2 text-[12px] font-medium text-ink-secondary border-b border-hairline">
              {t("splitScreen.right")}
            </div>
            <div className="flex-1 overflow-auto p-4">
              <div className="text-center pt-10">
                <span className="block mb-2 text-[11px] font-medium text-ink-secondary">{t("splitScreen.threadLabel")}</span>
                <span className="block text-sm font-medium text-ink truncate max-w-[200px] mx-auto">{right.threadId}</span>
                <span className="block mt-3 text-[11px] font-medium text-ink-secondary">{t("splitScreen.botLabel")}</span>
                <span className="block text-sm font-medium text-ink truncate max-w-[200px] mx-auto">{right.botId}</span>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
