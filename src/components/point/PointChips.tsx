import { ImageOff, MousePointer2, Spline, SquareDashed, X } from "lucide-react";
import { t } from "@/lib/i18n";
import type { CSSProperties } from "react";
import type { PointCapture } from "@/lib/point-chat";
import { screenPickWords, type ScreenPick } from "../../../shared/screen-pick";

const CHIP = "inline-flex h-8 max-w-full items-center gap-1.5 rounded-full border border-[color-mix(in_srgb,var(--color-composer),var(--color-accent)_40%)] bg-[color-mix(in_srgb,var(--color-composer),var(--color-accent)_10%)] ps-1 pe-1 text-[13px] text-ink animate-[msg-in_160ms_ease-out] motion-reduce:animate-none";

/** What a chip names a capture by: the element's words, else the kind of mark; then its app. An area is always named
 * as one: the element at its middle is only where it lies. */
export function captureLabel(capture: Pick<PointCapture, "pick" | "app">): string {
  if (capture.pick.what === "area") return t("point.chip.area");
  const words = screenPickWords(capture.pick.element);
  const line = words.length > 28 ? `${words.slice(0, 27)}…` : words;
  return line || (capture.pick.what === "trail" ? t("point.chip.trail") : t("point.chip.spot"));
}

/** A short quote of what was said while the capture was drawn. */
export function saidQuote(capture: Pick<PointCapture, "pick">): string {
  const text = capture.pick.said?.text.replace(/\s+/g, " ").trim() ?? "";
  return text ? t("point.chip.said", { quote: text.length > 24 ? `${text.slice(0, 23)}…` : text }) : "";
}

/** How much of the display, in points across, a chip's picture shows around the gesture. */
const THUMB_SPAN = 280;

/** A chip's picture is the part of the display around what was pointed at, not the whole display shrunk; an area's
 * picture is the area alone, shown whole. */
export function thumbStyle(pick: Pick<ScreenPick, "what" | "point" | "path" | "display">, url: string): CSSProperties {
  if (pick.what === "area") return { backgroundImage: `url("${url}")`, backgroundSize: "cover", backgroundPosition: "center" };
  const xs = pick.path?.map(([x]) => x) ?? [pick.point.x];
  const ys = pick.path?.map(([, y]) => y) ?? [pick.point.y];
  const at = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
  const zoom = Math.max(1, pick.display.width / THUMB_SPAN);
  const percent = (value: number, size: number) => `${Math.min(100, Math.max(0, (value / Math.max(1, size)) * 100)).toFixed(1)}%`;
  return { backgroundImage: `url("${url}")`, backgroundSize: `${(zoom * 100).toFixed(0)}% auto`, backgroundPosition: `${percent(at.x, pick.display.width)} ${percent(at.y, pick.display.height)}` };
}

/** The captures waiting to go with the next message, in the order they were made; each can be taken off. */
export function PointChips({ captures, onRemove, onPreview, locked = false }: { captures: readonly PointCapture[]; onRemove: (id: number) => void; onPreview?: (id: number) => void; locked?: boolean }) {
  if (!captures.length) return null;
  return (
    <div data-point-chips="" className="flex max-h-[76px] flex-wrap gap-1.5 overflow-y-auto">
      {captures.map((capture) => {
        const label = captureLabel(capture);
        const quote = saidQuote(capture);
        const Mark = capture.pick.what === "trail" ? Spline : capture.pick.what === "area" ? SquareDashed : MousePointer2;
        return (
          <span key={capture.id} data-point-chip={capture.id} title={[label, capture.app, capture.pick.said?.text].filter(Boolean).join(" · ")} className={CHIP}>
            {capture.picture
              ? <button type="button" data-point-thumb="" aria-label={t("point.picture.preview")} onClick={() => onPreview?.(capture.id)} style={thumbStyle(capture.pick, capture.picture.url)} className="size-6 shrink-0 rounded-full bg-no-repeat ring-[0.5px] ring-ink/15" />
              : (
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-ink/[0.06] text-ink-tertiary">
                  {capture.missing ? <ImageOff size={12} aria-hidden="true" /> : <Mark size={12} aria-hidden="true" />}
                </span>
              )}
            <bdi dir="auto" className="min-w-0 truncate">{label}</bdi>
            {capture.picture && capture.pick.what !== "area" ? <span className="shrink-0 whitespace-nowrap text-[12px] text-ink-secondary">{t(capture.wholeScreen === false ? "point.picture.selection" : "point.picture.whole")}</span> : null}
            {quote ? <bdi dir="auto" data-point-said="" className="max-w-28 shrink-0 truncate text-[12px] italic text-ink-tertiary">{quote}</bdi>
              : capture.app && !capture.picture ? <bdi dir="auto" className="max-w-20 shrink-0 truncate text-[12px] text-ink-tertiary">{capture.app}</bdi> : null}
            <button type="button" disabled={locked} onClick={() => onRemove(capture.id)} aria-label={t("point.chip.remove", { label })}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.08] hover:text-ink">
              <X size={12} />
            </button>
          </span>
        );
      })}
    </div>
  );
}
