import type { ReactNode } from "react";
import { Loader2, Maximize2, Mic, MicOff, PhoneOff, Square } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { CallNote } from "./CallNote";
import type { KeyId } from "./keys/key-catalog";

export type TurnsPhase = "listening" | "sending" | "working" | "speaking";

const BUTTON = "flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium transition-colors";
const BARS = [0.55, 1, 0.75, 0.4];

export function LevelMeter({ level }: { level: number }) {
  return (
    <span aria-hidden="true" data-call-level={level.toFixed(2)} className="flex h-4 w-5 shrink-0 items-center justify-between">
      {BARS.map((weight, index) => (
        <span
          key={index}
          className="h-full w-[3px] origin-center rounded-full bg-success transition-transform duration-100 motion-reduce:transition-none"
          style={{ transform: `scaleY(${(0.2 + 0.8 * Math.min(1, level * weight)).toFixed(2)})` }}
        />
      ))}
    </span>
  );
}

/** A Take turns call as a slim bar over the composer: who, how loud, what's happening, the words, and its controls. The
 * chat above it keeps showing what was said and answered. `people` is a row of its own above the rest: a room
 * meeting's members. */
export function TurnsCallBar({
  callId, label, keysHint, avatar, name, phase, status, words, wordsQuiet, level, muted, reading, note, noteFix, error,
  people, onMute, onEnd, onStopReading, onRetry, onExpand,
}: {
  callId: string;
  label: string;
  keysHint: string;
  avatar: ReactNode;
  name?: string;
  phase: TurnsPhase;
  status: string;
  words: string;
  wordsQuiet: boolean;
  level: number;
  muted: boolean;
  reading: boolean;
  note: string | null;
  noteFix: KeyId | null;
  error: string | undefined;
  people?: ReactNode;
  onExpand?: () => void;
  onMute: () => void;
  onEnd: () => void;
  onStopReading: () => void;
  onRetry: () => void;
}) {
  const muteLabel = muted ? t("call.live.unmute") : t("call.live.mute");
  return (
    <div
      role="region"
      aria-label={label}
      title={keysHint}
      data-turns-call-bar={phase}
      className="@container/call pointer-events-auto mx-5 mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-success/40 bg-panel px-3 py-2 text-[13px] text-ink"
    >
      {people}
      {avatar && <span className="shrink-0">{avatar}</span>}
      {name && <span className="min-w-0 max-w-[10rem] shrink truncate font-medium" title={name}>{name}</span>}
      <LevelMeter level={muted || phase !== "listening" ? 0 : level} />
      <span role="status" className="flex shrink-0 items-center gap-1 text-ink-secondary">
        {(phase === "working" || phase === "sending") && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
        {status}
      </span>
      {/* direction: rtl clips the oldest words (and puts the ellipsis) on the left; the text itself stays left-to-right. */}
      <span
        data-call-words
        className={cn(
          "order-last w-full min-w-0 truncate text-left [direction:rtl]",
          name ? "sm:order-none sm:w-auto sm:flex-1" : "@min-[31rem]/call:order-none @min-[31rem]/call:w-auto @min-[31rem]/call:flex-1",
          wordsQuiet ? "text-ink-tertiary" : "text-ink-secondary",
        )}
        title={words || undefined}
      >
        <bdi dir="ltr">{words}</bdi>
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-1">
        {onExpand && (
          <button type="button" data-expand-meeting aria-label={t("call.group.expand")} title={t("call.group.expand")}
            className="ui-icon-button ui-button-ghost touch:size-11" onClick={onExpand}>
            <Maximize2 size={16} aria-hidden="true" />
          </button>
        )}
        {reading && (
          <button
            type="button"
            data-call-stop-reading
            aria-label={t("call.turns.stopReading")}
            aria-keyshortcuts="Space"
            title={`${t("call.turns.stopReading")} (Space)`}
            className={cn(BUTTON, "bg-raised text-ink hover:bg-raised-hover")}
            onClick={onStopReading}
          >
            <Square className="size-3.5" aria-hidden="true" /> <span className="hidden sm:inline">{t("call.turns.stopReading")}</span>
          </button>
        )}
        <button
          type="button"
          aria-pressed={muted}
          aria-label={muteLabel}
          title={muteLabel}
          className={cn(BUTTON, muted ? "bg-raised text-ink" : "text-ink-secondary hover:text-ink")}
          onClick={onMute}
        >
          {muted ? <MicOff className="size-3.5" aria-hidden="true" /> : <Mic className="size-3.5" aria-hidden="true" />}
          <span className="hidden sm:inline">{muteLabel}</span>
        </button>
        <button
          type="button"
          aria-label={t("call.live.hangUp")}
          aria-keyshortcuts="Escape"
          title={`${t("call.live.hangUp")} (Esc)`}
          className={cn(BUTTON, "bg-danger text-white hover:brightness-110")}
          onClick={onEnd}
        >
          <PhoneOff className="size-3.5" aria-hidden="true" /> <span className="hidden sm:inline">{t("call.live.hangUp")}</span>
        </button>
      </span>
      {note && <CallNote callId={callId} note={note} fix={noteFix} onRetry={onRetry} className="order-last w-full" />}
      {error && <span className="order-last w-full min-w-0 break-words text-[12px] text-danger">{error}</span>}
    </div>
  );
}
