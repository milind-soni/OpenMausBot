import { useMemo } from "react";
import { Layout, Maximize, Minimize, X } from "lucide-react";
import { cn } from "@/lib/cn";

export interface SplitScreenThread {
  botId: string;
  threadId: string;
}

interface SplitScreenViewProps {
  left: SplitScreenThread | null;
  right: SplitScreenThread | null;
  onClose: () => void;
  onSwap: () => void;
}

/**
 * SplitScreenView renders two threads side by side so a person can work on
 * two conversations at once. Each side shows a bot+thread reference; clicking
 * a side opens that thread in the main chat.
 */
export function SplitScreenView({ left, right, onClose, onSwap }: SplitScreenViewProps) {
  const horizontal = useMemo(() => {
    const w = typeof window !== "undefined" ? window.innerWidth : 0;
    return w >= 1200;
  }, []);

  return (
    <div
      className={cn(
        "fixed inset-0 z-50 flex flex-col bg-panel",
        horizontal ? "flex-row" : "flex-col"
      )}
    >
      {/* Header bar */}
      <div className="flex items-center justify-between px-4 py-2 bg-control border-b border-hairline">
        <span className="text-[13px] font-medium text-ink-secondary">Split screen</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onSwap}
            className="flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink"
            aria-label="Swap sides"
          >
            <Layout size={14} />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-danger/[0.06] hover:text-danger"
            aria-label="Close split screen"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Two thread panes */}
      <div className="flex-1 flex overflow-hidden">
        {left && (
          <div
            className={cn(
              "flex-1 min-w-0 border-r border-hairline overflow-hidden flex flex-col",
              horizontal ? "h-full" : "w-full"
            )}
          >
            <div className="px-3 py-2 text-[12px] font-medium text-ink-secondary border-b border-hairline">
              Left
            </div>
            <div className="flex-1 overflow-auto p-4 text-ink-tertiary text-center">
              Thread: {left.threadId}
              <br />
              Bot: {left.botId}
            </div>
          </div>
        )}
        {right && (
          <div
            className={cn(
              "flex-1 min-w-0 overflow-hidden flex flex-col",
              horizontal ? "h-full" : "w-full"
            )}
          >
            <div className="px-3 py-2 text-[12px] font-medium text-ink-secondary border-b border-hairline">
              Right
            </div>
            <div className="flex-1 overflow-auto p-4 text-ink-tertiary text-center">
              Thread: {right.threadId}
              <br />
              Bot: {right.botId}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
