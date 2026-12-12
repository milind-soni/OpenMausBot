import { ImageOff, MousePointer2, Spline, X } from "lucide-react";
import { t } from "@/lib/i18n";
import type { PointCapture } from "@/lib/point-chat";
import { screenPickWords } from "../../../shared/screen-pick";

const CHIP = "inline-flex h-8 max-w-[200px] items-center gap-1.5 rounded-full border border-[color-mix(in_srgb,var(--color-composer),var(--color-accent)_40%)] bg-[color-mix(in_srgb,var(--color-composer),var(--color-accent)_10%)] ps-1 pe-1 text-[13px] text-ink animate-[msg-in_160ms_ease-out] motion-reduce:animate-none";

/** What a chip names a capture by: the element's words, else the kind of mark; then its app. */
export function captureLabel(capture: Pick<PointCapture, "pick" | "app">): string {
  const words = screenPickWords(capture.pick.element);
  const line = words.length > 28 ? `${words.slice(0, 27)}…` : words;
  return line || (capture.pick.what === "trail" ? t("point.chip.trail") : t("point.chip.spot"));
}

/** The captures waiting to go with the next message, in the order they were made; each can be taken off. */
export function PointChips({ captures, onRemove }: { captures: readonly PointCapture[]; onRemove: (id: number) => void }) {
  if (!captures.length) return null;
  return (
    <div data-point-chips="" className="flex max-h-[76px] flex-wrap gap-1.5 overflow-y-auto">
      {captures.map((capture) => {
        const label = captureLabel(capture);
        const Mark = capture.pick.what === "trail" ? Spline : MousePointer2;
        return (
          <span key={capture.id} data-point-chip={capture.id} title={[label, capture.app].filter(Boolean).join(" · ")} className={CHIP}>
            {capture.picture
              ? <img src={capture.picture.url} alt="" className="size-6 shrink-0 rounded-full object-cover ring-[0.5px] ring-ink/15" />
              : (
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-ink/[0.06] text-ink-tertiary">
                  {capture.missing ? <ImageOff size={12} aria-hidden="true" /> : <Mark size={12} aria-hidden="true" />}
                </span>
              )}
            <bdi dir="auto" className="min-w-0 truncate">{label}</bdi>
            {capture.app ? <bdi dir="auto" className="max-w-20 shrink-0 truncate text-[12px] text-ink-tertiary">{capture.app}</bdi> : null}
            <button type="button" onClick={() => onRemove(capture.id)} aria-label={t("point.chip.remove", { label })}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.08] hover:text-ink">
              <X size={12} />
            </button>
          </span>
        );
      })}
    </div>
  );
}
