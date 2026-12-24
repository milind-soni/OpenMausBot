import { Image as ImageIcon, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { demonstrationClock, type DemonstrationPick, type DemonstrationStep } from "../../../shared/demonstration";

/** A recording's chip words: "Recording 1:05". */
export function recordingLabel(pick: Pick<DemonstrationPick, "duration">): string {
  return t("point.recording.chip", { time: demonstrationClock(pick.duration) });
}

/** One step as the person reads it: "Clicked “Save”", "Typed “milk”", "Switched to Mail". */
export function recordingStepLabel(step: DemonstrationStep): string {
  const what = step.text ? `“${step.text}”` : "";
  switch (step.kind) {
    case "click": return what ? t("point.recording.step.click", { what }) : t("point.recording.step.clickHere");
    case "type": return t("point.recording.step.type", { what: what || "…" });
    case "key": return t("point.recording.step.key", { what: step.text ?? "" });
    case "scroll": return t("point.recording.step.scroll");
    case "app": return t("point.recording.step.app", { what: step.app ?? "" });
    case "point":
    case "mark": return what ? t("point.recording.step.point", { what }) : t("point.recording.step.pointHere");
  }
}

/** The recording played back above its steps, each of which can be taken out (with its picture). */
export function RecordingReview({ pick, video, pictures = {}, onRemoveStep, locked = false }: {
  pick: DemonstrationPick;
  video: string | null;
  /** Each picture's URL by its name, where this page has the frames. */
  pictures?: Readonly<Record<string, string>>;
  onRemoveStep: (index: number) => void;
  locked?: boolean;
}) {
  return (
    <div data-recording-review="" className="mt-1.5 flex flex-col gap-2 rounded-[12px] border border-ink/[0.08] bg-composer p-2">
      {video ? <video src={video} controls playsInline preload="metadata" aria-label={recordingLabel(pick)} className="max-h-56 w-full rounded-[8px] bg-black" /> : null}
      {pick.narration ? <p className="px-1 text-[12px] italic text-ink-secondary">{t("point.chip.said", { quote: pick.narration })}</p> : null}
      {pick.steps.length ? (
        <ol className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
          {pick.steps.map((step, index) => {
            const label = recordingStepLabel(step);
            const time = demonstrationClock(step.at);
            const picture = step.picture ? pictures[step.picture] : undefined;
            return (
              <li key={`${step.at}-${index}`} data-recording-step={step.kind} className="flex min-h-7 items-center gap-2 rounded-[8px] px-1.5 text-[13px] text-ink hover:bg-ink/[0.04]">
                <span className="w-9 shrink-0 text-[12px] tabular-nums text-ink-tertiary">{time}</span>
                {picture ? <img src={picture} alt="" className="h-6 w-10 shrink-0 rounded-[4px] object-cover ring-[0.5px] ring-ink/15" />
                  : step.picture ? <ImageIcon size={13} aria-hidden="true" className="shrink-0 text-ink-tertiary" /> : null}
                <bdi dir="auto" className="min-w-0 flex-1 truncate">{label}</bdi>
                {step.app && step.kind !== "app" ? <bdi dir="auto" className="max-w-24 shrink-0 truncate text-[12px] text-ink-tertiary">{step.app}</bdi> : null}
                <button type="button" disabled={locked} onClick={() => onRemoveStep(index)} aria-label={t("point.recording.removeStep", { label, time })}
                  className="flex size-5 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.08] hover:text-ink disabled:opacity-40">
                  <X size={12} />
                </button>
              </li>
            );
          })}
        </ol>
      ) : <p className="px-1 text-[12px] text-ink-tertiary">{t("point.recording.noSteps")}</p>}
    </div>
  );
}
