import { useState } from "react";
import { Film, X } from "lucide-react";
import { t } from "@/lib/i18n";
import type { PointRecording } from "@/lib/point-chat";
import { recordingLabel, RecordingReview } from "./RecordingReview";

const CHIP = "inline-flex h-8 max-w-full items-center gap-1.5 rounded-full border border-[color-mix(in_srgb,var(--color-composer),var(--color-accent)_40%)] bg-[color-mix(in_srgb,var(--color-composer),var(--color-accent)_10%)] ps-1 pe-1 text-[13px] text-ink animate-[msg-in_160ms_ease-out] motion-reduce:animate-none";

/** The recording waiting in the input: one chip that opens its video and steps. */
export function PointRecordingChip({ recording, onRemove, onRemoveStep, locked = false }: {
  recording: PointRecording;
  onRemove: () => void;
  onRemoveStep: (index: number) => void;
  locked?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const label = recordingLabel(recording.pick);
  const first = recording.frames[0]?.url;
  const pictures = Object.fromEntries(recording.frames.map((frame) => [frame.name, frame.url]));
  return (
    <div data-point-recording="" className="flex flex-col">
      <span className={CHIP}>
        <button type="button" onClick={() => setOpen((now) => !now)} aria-expanded={open} className="flex min-w-0 items-center gap-1.5">
          {first
            ? <span aria-hidden="true" style={{ backgroundImage: `url("${first}")` }} className="size-6 shrink-0 rounded-full bg-cover bg-center ring-[0.5px] ring-ink/15" />
            : <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-ink/[0.06] text-ink-tertiary"><Film size={12} aria-hidden="true" /></span>}
          <bdi dir="auto" className="min-w-0 truncate">{label}</bdi>
          <span className="shrink-0 whitespace-nowrap text-[12px] text-ink-secondary">{t("point.recording.steps", { count: recording.pick.steps.length })}</span>
        </button>
        <button type="button" disabled={locked} onClick={onRemove} aria-label={t("point.chip.remove", { label })}
          className="flex size-5 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.08] hover:text-ink">
          <X size={12} />
        </button>
      </span>
      {open ? <RecordingReview pick={recording.pick} video={recording.video} pictures={pictures} onRemoveStep={onRemoveStep} locked={locked} /> : null}
    </div>
  );
}
