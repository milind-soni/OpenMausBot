import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { ArrowUp, Mic, Square } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { SIMPLE_COMPOSER, SIMPLE_CONTROL } from "../composer-simple";
import type { BotButton } from "@/lib/bot-button";

/** The round Send button and the mic beside it, as the app's own composer draws them. */
export function PointSendControls({ canSend, onSend, button, listening = false, onMic, retrying = false, working = false, onStop }: {
  retrying?: boolean; working?: boolean; onStop?: () => void;
  canSend: boolean; onSend: () => void; button: BotButton; listening?: boolean; onMic?: () => void;
}) {
  return (
    <>
      <button type="button" data-point-mic="" disabled={!onMic} onClick={onMic} aria-pressed={listening}
        aria-label={t(listening ? "point.card.voiceStop" : "point.card.voice")} title={t(listening ? "point.card.voiceStop" : "point.card.voice")}
        className={cn("flex shrink-0 items-center justify-center disabled:opacity-60", SIMPLE_CONTROL, listening && "text-danger")}>
        <Mic size={14} aria-hidden="true" />
      </button>
      {working ? <button type="button" data-point-stop="" onClick={onStop} aria-label={t("point.chat.stop")} className="ui-icon-button ui-button-sm"><Square size={14} aria-hidden="true" /></button> : null}
      <button type="button" data-point-send="" disabled={!canSend} onClick={onSend} aria-label={t(retrying ? "point.send.retry" : "point.send")} title={t(retrying ? "point.send.retry" : "point.send")}
        style={button.style} className={cn("flex size-7 shrink-0 items-center justify-center rounded-full disabled:cursor-default", button.className)}>
        <ArrowUp size={16} strokeWidth={1.75} absoluteStrokeWidth />
      </button>
    </>
  );
}

/** A text field that grows with its words, one line until they wrap. */
export function PointField({ value, placeholder, onChange, onKeyDown, label, autoFocus = false, readOnly = false }: {
  readOnly?: boolean; value: string; placeholder: string; label: string; autoFocus?: boolean;
  onChange: (value: string) => void; onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  // Every render: the pill widens when a capture lands, and a field measured narrower would keep a second line.
  useLayoutEffect(() => {
    const node = field.current;
    if (!node) return;
    node.style.height = "0px";
    node.style.height = `${Math.min(node.scrollHeight, 120)}px`;
  });
  return (
    <textarea ref={field} readOnly={readOnly} value={value} rows={1} dir="auto" autoFocus={autoFocus} aria-label={label} placeholder={placeholder} data-point-field=""
      onChange={(event) => onChange(event.target.value)} onKeyDown={onKeyDown}
      className="block min-h-[22px] w-full resize-none bg-transparent text-[15px] leading-[22px] text-ink outline-none placeholder:text-ink-tertiary" />
  );
}

/** The input under what was pointed at: the bot's avatar, the words, the mic and Send in one pill, growing with the
 * words and wrapping to a rounder card; the captures waiting above them. */
export function PointPill({ avatar, chips, picture, field, controls, wide }: {
  avatar: ReactNode; chips: ReactNode; picture: ReactNode; field: ReactNode; controls: ReactNode;
  /** The words wrap, or captures wait: a card instead of a pill. */
  wide: boolean;
}) {
  return (
    <div data-point-pill="" data-wide={wide ? "" : undefined}
      className={cn(SIMPLE_COMPOSER, "flex w-[min(100%,var(--point-pill-w))] flex-col gap-2 animate-[menu-in_160ms_cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none", wide ? "rounded-[18px]" : "rounded-[22px]")}>
      {chips}
      {picture}
      <div className={cn("flex items-center gap-2", wide && "items-end")}>
        <span className="shrink-0 self-end">{avatar}</span>
        <div className="min-w-0 flex-1 py-[3px]">{field}</div>
        <span className="flex shrink-0 items-center gap-1.5 self-end">{controls}</span>
      </div>
    </div>
  );
}
