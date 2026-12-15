import { useEffect, useRef } from "react";
import type { PointCapture } from "@/lib/point-chat";
import { pictureRegion } from "@/lib/point-picture";
import { t } from "@/lib/i18n";

export function PointPicturePreview({ capture, locked, onScope, onClose }: { capture: PointCapture; locked: boolean; onScope: (whole: boolean) => void; onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  if (!capture.picture) return null;
  const whole = capture.wholeScreen !== false;
  const region = whole ? { x: 0, y: 0, ...capture.pick.display } : pictureRegion(capture.pick);
  return <div ref={panel} onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }} className="flex max-w-full flex-col gap-2 rounded-xl bg-panel p-3" data-point-preview="">
    <div className="flex items-center justify-between gap-2">
      <span className="text-[13px] font-medium">{t(whole ? "point.picture.whole" : "point.picture.selection")}</span>
      <button type="button" className="ui-button ui-button-sm ui-button-ghost" onClick={onClose}>{t("point.picture.done")}</button>
    </div>
    <svg role="img" aria-label={t("point.picture.preview")} viewBox={`${region.x} ${region.y} ${region.width} ${region.height}`} className="max-h-40 w-full rounded-lg">
      <image href={capture.picture.url} width={capture.pick.display.width} height={capture.pick.display.height} />
    </svg>
    <div className="flex flex-wrap gap-2" aria-label={t("point.picture.area")}>
      <button type="button" className="ui-button ui-button-sm" aria-pressed={!whole} disabled={locked} onClick={() => onScope(false)}>{t("point.picture.selection")}</button>
      <button type="button" className="ui-button ui-button-sm" aria-pressed={whole} disabled={locked} onClick={() => onScope(true)}>{t("point.picture.whole")}</button>
    </div>
  </div>;
}
