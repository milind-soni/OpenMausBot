import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { PANEL_MIN_WIDTH, type useComputerPanelResize } from "./computer-panel-resize";

export function ComputerPanelResizeHandle({ resize, hidden }: { resize: ReturnType<typeof useComputerPanelResize>; hidden: boolean }) {
  return (
    <div
      ref={resize.separatorRef}
      role="separator"
      aria-orientation="vertical"
      aria-label={t("computer.resizeAria")}
      aria-valuemin={PANEL_MIN_WIDTH}
      aria-valuemax={resize.maxWidth}
      aria-valuenow={resize.separatorWidth ?? undefined}
      tabIndex={0}
      onKeyDown={resize.onSeparatorKeyDown}
      onPointerDown={resize.onResizeStart}
      onPointerMove={resize.onResizeMove}
      onPointerUp={resize.onResizeEnd}
      onPointerCancel={resize.onResizeEnd}
      className={cn("absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize hover:bg-accent/40 focus-visible:bg-accent/60 max-md:hidden", hidden && "hidden")}
    />
  );
}
