import { Minus, Plus } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { CANVAS_LIMITS, type CanvasZoom } from "../../../shared/app-frame/canvas";
import { TOOL } from "./AppChrome";

export function CanvasZoomControls({ zoom, onZoom }: { zoom: number; onZoom(to: CanvasZoom): void }) {
  const fit = t("media.zoomReset", { zoom });
  return (
    <div data-page-canvas className="flex shrink-0 items-center gap-0.5 text-[13px] text-ink-secondary">
      <button type="button" className={TOOL} disabled={zoom <= CANVAS_LIMITS.minZoom} onClick={() => onZoom("out")}
        aria-label={t("canvas.zoomOut")} title={t("canvas.zoomOut")}><Minus size={16} aria-hidden="true" /></button>
      <button type="button" className={cn(TOOL, "w-12 tabular-nums")} onClick={() => onZoom("fit")} aria-label={fit} title={fit}>{zoom}%</button>
      <button type="button" className={TOOL} disabled={zoom >= CANVAS_LIMITS.maxZoom} onClick={() => onZoom("in")}
        aria-label={t("canvas.zoomIn")} title={t("canvas.zoomIn")}><Plus size={16} aria-hidden="true" /></button>
    </div>
  );
}
