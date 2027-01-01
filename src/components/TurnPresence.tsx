import { useSharedClock } from "@/lib/shared-clock";
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/cn";
import { WorkingTimer } from "@/components/WorkingIndicator";
import { phraseAt, phraseHoldMs } from "@/lib/live-activity";
import { quietText, silenceText, stillRunningText, type RunningStep } from "@/lib/now-steps";
import { placeStreamLive } from "@/lib/place-chat";
import { useOnline } from "@/lib/use-online";
import { useStoreSelector } from "@/state/store-select";
import { runningSince, SILENCE_SHOWN_MS, useSilentSince } from "@/state/turn-status";
import { t } from "@/lib/i18n";
import { formatElapsed } from "@/lib/working-time";
import type { StepQuiet } from "../../shared/turn-progress";

const FADE_MS = 320;
/** How long `.turn-mascot-out` runs before the line is taken off the page. */
export const PRESENCE_OUT_MS = 140;
/** Simple mode's line, and Advanced's beside its 36px avatar. */
const PRESENCE_ROW_HEIGHT = "h-9";

export function useRotatingPhrase(
  phrases: readonly string[],
  phase: string,
  seed: string,
  active: boolean,
): { current: string; previous: string | null } {
  const phaseSeed = `${seed}|${phase}`;
  const [clock, setClock] = useState({ phaseSeed, step: 0 });
  if (clock.phaseSeed !== phaseSeed) setClock({ phaseSeed, step: 0 });
  const step = clock.phaseSeed === phaseSeed ? clock.step : 0;
  const [previous, setPrevious] = useState<string | null>(null);
  const current = phraseAt(phrases, phaseSeed, step);
  const shown = useRef(current);

  useEffect(() => {
    if (!active || phrases.length < 2) return;
    const timer = setTimeout(() => setClock({ phaseSeed, step: step + 1 }), phraseHoldMs(phaseSeed, step));
    return () => clearTimeout(timer);
  }, [active, phrases.length, phaseSeed, step]);

  useEffect(() => {
    if (shown.current === current) return;
    setPrevious(shown.current);
    shown.current = current;
    const timer = setTimeout(() => setPrevious(null), FADE_MS);
    return () => clearTimeout(timer);
  }, [current]);

  return { current, previous };
}

const SHEEN_PERIOD_MS = 2000;

export function ShimmerPhrase({ text, className }: { text: string; className?: string }) {
  const [delay] = useState(() => `-${Date.now() % SHEEN_PERIOD_MS}ms`);
  return (
    <span className={cn("thinking-shimmer [grid-area:1/1]", className)} style={{ "--sheen-period": `${SHEEN_PERIOD_MS}ms`, "--sheen-delay": delay } as CSSProperties}>
      {text}
      <span aria-hidden="true" className="thinking-sheen"><span data-text={text} /></span>
    </span>
  );
}

const NOTHING: readonly string[] = [];
// The spaces keep copied text readable; the flex gap does the spacing on screen.
const Dot = () => <span aria-hidden="true" className="text-[12px] text-ink-tertiary"> · </span>;

/** "last output 2 min ago" counts on by itself; the other states change only with a new frame. */
function QuietPart({ quiet }: { quiet: StepQuiet }) {
  const now = useSharedClock(15_000, quiet.kind === "output");
  return <><Dot /><span data-turn-quiet="" className="min-w-0 truncate text-[12px] text-ink-tertiary">{quietText(quiet, now)}</span></>;
}

/** "still running, 5 min" for a `longStep`, else "nothing new for 5 min" when the whole turn has gone silent; until then,
 * and while that cannot be known (no turn has started, or the connection is down), `children`. */
function SilencePart({ threadId, since, placed, longStep, children }: { threadId: string; since: number | null; placed: boolean; longStep?: number; children?: ReactNode }) {
  const now = useSharedClock(15_000);
  const connected = useStoreSelector((state) => state.connected), online = useOnline();
  const lastFrame = useSilentSince(threadId);
  const known = since !== null && connected && online && (!placed || placeStreamLive(now));
  const text = !known ? undefined : longStep !== undefined ? stillRunningText(longStep, now) : silenceText(Math.max(lastFrame, since), now);
  return text ? <><Dot /><span data-turn-silent="" className="shrink-0 text-[12px] text-ink-tertiary">{text}</span></> : children;
}

/** The turn's live status line: "Working · 1m 12s · Running scrape.py · busy, no output yet". The lead word and the
 * timer stay for the whole turn; `phrases` say what is happening now and rotate through their alternates; `size` is how
 * much of the file is written; `quiet` is how a long step is doing. With nothing to say the line is the lead and the timer
 * alone. The part that is live shimmers. `simple` draws Simple mode's quiet line instead: the avatar and one phrase for
 * what is happening now. With a `card`, the line is a button that unfolds it underneath. */
export function TurnPresence({
  avatar,
  visible,
  label,
  phrases,
  phase,
  seed = "",
  answering = false,
  since = null,
  size,
  simple = false,
  detail,
  hover,
  quiet,
  step,
  threadId,
  placed = false,
  stepCount,
  milestones,
  voice,
  card,
  cardLabel,
  className,
  reserve = false,
  close = false,
}: {
  avatar: ReactNode;
  visible: boolean;
  label?: string;
  phrases?: readonly string[];
  phase?: string;
  seed?: string;
  answering?: boolean;
  since?: number | null;
  size?: string;
  simple?: boolean;
  /** Simple mode: Advanced's wording for what is happening now, kept in the row's tooltip with the timer and size. */
  detail?: string;
  /** The whole command, query or address behind the phrase. */
  hover?: string;
  quiet?: StepQuiet;
  /** The tool call the turn waits for, named on the line once it has run long. */
  step?: RunningStep;
  /** The thread whose live frames tell whether the turn has gone silent. */
  threadId?: string;
  /** The bot lives in another place, so its frames come on that place's stream and not on this page's own. */
  placed?: boolean;
  /** Tool calls started in the current turn, shown beside the timer while the bot is working. */
  stepCount?: number;
  milestones?: string;
  voice?: ReactNode;
  card?: ReactNode;
  cardLabel?: string;
  className?: string;
  /** Keeps the line's room while it is gone, so the rows above it rest where it will push them and nothing moves when
   * it comes or goes. */
  reserve?: boolean;
  /** The team layout's line: as high as the face, at the bubbles' own edge. */
  close?: boolean;
}) {
  const [mounted, setMounted] = useState(visible);
  const [presencePhase, setPhase] = useState<"think" | "answer" | "out">(answering ? "answer" : "think");
  const [open, setOpen] = useState(false);
  const wasAnswering = useRef(answering);
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const cardId = useId();
  const statusId = useId();

  useEffect(() => {
    if (visible) {
      setMounted(true);
      setPhase(answering ? "answer" : "think");
      wasAnswering.current = answering;
      return;
    }
    if (!mounted) return;
    const handoff = wasAnswering.current;
    wasAnswering.current = false;
    if (handoff) {
      setMounted(false);
      return;
    }
    setPhase("out");
    const timer = setTimeout(() => setMounted(false), PRESENCE_OUT_MS);
    return () => clearTimeout(timer);
  }, [visible, answering, mounted]);

  // Until the effect below has run, a presence becoming visible enters as a fresh one would, whatever it last left.
  const phaseNow = !mounted && visible ? (answering ? "answer" : "think") : presencePhase;
  const showWorking = phaseNow === "think";
  const expandable = Boolean(card) && showWorking;
  useEffect(() => {
    if (!expandable) setOpen(false);
  }, [expandable]);
  useEffect(() => {
    if (!open) return;
    const fold = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const inside = Boolean(root.current?.contains(document.activeElement));
      if (!inside && document.activeElement && document.activeElement !== document.body) return;
      event.preventDefault();
      setOpen(false);
      if (inside) toggle.current?.focus();
    };
    document.addEventListener("keydown", fold);
    return () => document.removeEventListener("keydown", fold);
  }, [open]);
  const lead = label ?? t("chat.activity.working");
  const stepsLabel = !simple && stepCount !== undefined && stepCount > 0
    ? (stepCount === 1 ? t("chat.activity.stepsOne") : t("chat.activity.stepsMany", { count: stepCount }))
    : null;
  // A notice there already says what the turn waits for (memory, its place in the line).
  const silentThread = phase?.startsWith("notice:") ? undefined : threadId;
  const clock = useSharedClock(15_000, step !== undefined);
  const began = step && silentThread && since !== null ? runningSince(silentThread, step, clock) : undefined;
  const longStep = began !== undefined && clock - began >= SILENCE_SHOWN_MS ? began : undefined;
  const now = longStep !== undefined ? [step!.label] : phrases && phrases.length > 0 ? phrases : null;
  // Shown in the commit that makes it visible, not a frame later: the rows above it take their places once.
  const shown = mounted || visible;
  const rowHeight = close ? "h-7" : PRESENCE_ROW_HEIGHT;
  const { current, previous } = useRotatingPhrase(now ?? NOTHING, longStep !== undefined ? `step:${step!.itemId}` : phase ?? now?.[0] ?? "", seed, shown && showWorking && now !== null);
  if (!shown) return reserve ? <div aria-hidden="true" data-turn-tail="" className={cn(rowHeight, className)} /> : null;
  const stepsDone = milestones && <><Dot /><span data-turn-milestones="" className="max-w-[58%] shrink-0 truncate text-[12px] tabular-nums">{milestones}</span></>;
  const status = showWorking && simple ? (
    <span id={statusId} className="flex min-w-0 items-baseline gap-x-1.5 text-[14px] leading-[22px] text-ink-tertiary" data-turn-status>
      <span className="turn-phrase turn-phrase-quiet relative grid min-w-0" title={hover} data-turn-now={now ? "" : undefined}>
        {now ? (
          <ShimmerPhrase key={`in:${current}`} text={label ? `${label} · ${current}` : current} className={cn("truncate", previous !== null && "turn-phrase-in")} />
        ) : (
          <span>{label ?? t("chat.typing")}</span>
        )}
      </span>
      {quiet && now && <QuietPart quiet={quiet} />}
      {silentThread && (!quiet || longStep !== undefined)
        ? <SilencePart threadId={silentThread} since={since} placed={placed} longStep={longStep}>{!quiet && stepsDone}</SilencePart>
        : !quiet && stepsDone}
    </span>
  ) : showWorking ? (
    <span id={statusId} className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-1 leading-none" data-turn-status>
      {now ? <span className="text-[13px] text-ink-secondary">{lead}</span> : <ShimmerPhrase text={lead} className="text-[13px]" />}
      {since !== null && (
        <>
          <Dot />
          <WorkingTimer since={since} className="text-[12px] text-ink-tertiary" />
        </>
      )}
      {stepsLabel && (
        <>
          <Dot />
          <span data-turn-step-count="" className="text-[12px] tabular-nums text-ink-tertiary">{stepsLabel}</span>
        </>
      )}
      {now && (
        <>
          <Dot />
          {/* One phrase at a time: a fading old phrase sat out of flow and a longer one drew over the size beside it. */}
          <span className="turn-phrase relative grid min-w-0 max-w-full text-[13px]" title={hover} data-turn-now>
            <ShimmerPhrase
              key={`in:${current}`}
              text={current}
              className={cn("truncate", previous !== null && "turn-phrase-in")}
            />
          </span>
          {size && (
            <>
              <Dot />
              <span className="text-[12px] tabular-nums text-ink-tertiary" data-turn-size>{size}</span>
            </>
          )}
          {quiet && <QuietPart quiet={quiet} />}
        </>
      )}
      {silentThread && (!quiet || longStep !== undefined) && <SilencePart threadId={silentThread} since={since} placed={placed} longStep={longStep} />}
    </span>
  ) : null;
  return (
    <div ref={root} className={cn("turn-presence flex min-w-0 max-w-full flex-col items-start", className)}>
      <div
        title={simple && showWorking ? [lead, since !== null ? formatElapsed(Date.now() - since) : null, detail ?? (now ? current : null), size].filter(Boolean).join(" · ") : undefined}
        className={cn(
          simple ? cn("flex min-w-0 max-w-full items-center gap-2", !close && "ps-2", rowHeight) : "flex min-w-0 max-w-full items-center gap-2",
          phaseNow === "think" && "turn-mascot-in",
          phaseNow === "out" && "turn-mascot-out",
        )}
      >
        {avatar}
        {expandable ? (
          <button
            ref={toggle}
            type="button"
            aria-expanded={open}
            aria-controls={cardId}
            aria-label={cardLabel}
            aria-describedby={statusId}
            onClick={() => setOpen((shown) => !shown)}
            className="turn-now-toggle"
          >
            {status}
            <ChevronDown aria-hidden="true" size={12} strokeWidth={2} className={cn("turn-now-chevron", open && "rotate-180")} />
          </button>
        ) : status}
        {showWorking && voice}
      </div>
      {expandable && open && (
        <div id={cardId} role="region" aria-label={cardLabel} className="turn-now-card">
          {card}
        </div>
      )}
    </div>
  );
}
