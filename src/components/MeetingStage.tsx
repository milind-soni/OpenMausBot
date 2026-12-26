import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Captions, Loader2, Mic, MicOff, Minimize2, PhoneOff, ScrollText, Square, UsersRound, X } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { formatTime } from "@/lib/clock-time";
import { meetingElapsed } from "@/lib/meeting-gallery";
import type { MeetingNow } from "@/lib/meeting-seats";
import type { Bot, ConfigStatus, Message } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { CallNote } from "./CallNote";
import { useCaptionChrome, useDesktopCapabilities } from "./DesktopCapabilities";
import { Layer } from "./Layer";
import { MeetingGallery } from "./MeetingGallery";
import { LevelMeter, type TurnsPhase } from "./TurnsCallBar";
import { WindowCaptionButtons } from "./WindowCaptionButtons";
import type { KeyId } from "./keys/key-catalog";

type StageProps = {
  name: string;
  callId: string;
  startedAt: number;
  members: Bot[];
  messages: Message[];
  profile?: ConfigStatus["profile"];
  now: MeetingNow;
  phase: TurnsPhase;
  status: string;
  level: number;
  heard: string;
  caption: string;
  muted: boolean;
  captions: boolean;
  reading: boolean;
  needsReview: boolean;
  waiting: boolean;
  blockers?: ReactNode;
  note: string | null;
  noteFix: KeyId | null;
  error?: string;
  onRetry: () => void;
  onCaptions: () => void;
  onMinimize: () => void;
  onMute: () => void;
  onInterrupt: () => void;
  onEnd: () => void;
};

function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span role="timer" aria-label={t("call.group.meetingTime")} className="text-[13px] font-medium text-ink-secondary tabular-nums" dir="ltr">{meetingElapsed(now - startedAt)}</span>;
}

function Transcript({ members, messages, onClose }: Pick<StageProps, "members" | "messages"> & { onClose: () => void }) {
  const log = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lines = messages.filter(m => m.kind === "text" && m.text?.trim() && (m.role === "user" || (m.role === "bot" && (!m.turnId || m.turnTerminal))));
  useLayoutEffect(() => {
    const node = log.current;
    if (node && following.current) node.scrollTop = node.scrollHeight;
  }, [messages]);
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="truncate text-[17px] font-semibold tracking-[-0.01em]">{t("call.group.transcript")}</h2>
        <button type="button" className="ui-icon-button ui-button-ghost touch:size-11" aria-label={t("common.close")} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div ref={log} role="log" aria-label={t("call.group.transcript")} aria-live="off" tabIndex={0}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain select-text"
        onScroll={e => { const el = e.currentTarget; following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36; }}>
        {!lines.length && <p className="text-[13px] leading-[18px] text-ink-secondary">{t("call.group.transcriptEmpty")}</p>}
        {lines.map(line => {
          const bot = line.role === "bot" && members.find(m => m.id === line.from?.botId);
          const name = line.role === "user" ? t("sidebar.profile.you") : line.from?.name ?? t("call.group.member");
          return (
            <div key={line.id}>
              <div className="mb-1 flex items-center gap-2">
                {bot && <BotAvatar bot={bot} state="idle" size={20} />}
                <bdi className="truncate text-[13px] font-semibold text-ink" title={name}>{name}</bdi>
                <span className="shrink-0 text-xs text-ink-secondary tabular-nums">{formatTime(line.at)}</span>
              </div>
              <p className="text-[15px] leading-[22px] whitespace-pre-wrap [overflow-wrap:anywhere]" dir="auto">{line.text}</p>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Caption({ name, text, partial }: { name: string; text: string; partial: boolean }) {
  const words = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = words.current;
    if (el) el.scrollTop = partial ? el.scrollHeight : 0;
  }, [text, partial]);
  return (
    <div ref={words} data-meeting-caption role="status" className="max-h-[48px] max-w-[68ch] overflow-y-auto overscroll-contain text-center text-[15px] leading-6 text-pretty select-text [overflow-wrap:anywhere] sm:text-[17px]">
      <bdi className="me-2 text-[13px] font-semibold text-ink-secondary">{name}</bdi>
      <bdi>{text}</bdi>
    </div>
  );
}

const control = "ui-button ui-button-lg ui-button-pill shrink-0 gap-2 touch:min-h-11 max-[820px]:min-w-11 max-[820px]:px-3";
const pressed = "!border-transparent !bg-ink !text-app hover:opacity-90";

export function MeetingStage(props: StageProps) {
  const { name, callId, members, messages, now, phase, muted, level, captions, heard, caption, reading, note, blockers, waiting, needsReview, onMinimize } = props;
  const dialog = useRef<HTMLDivElement>(null);
  const historyButton = useRef<HTMLButtonElement>(null);
  const transcriptId = useId();
  const [history, setHistory] = useState(false);
  const { capabilities } = useDesktopCapabilities();
  const { dragProps, windowsCaption, linuxCsd, captionLeft, captionRight, draggable } = useCaptionChrome();
  const closeHistory = () => {
    setHistory(false);
    historyButton.current?.focus();
  };
  useModalDialog(dialog, history ? closeHistory : onMinimize);
  const talking = !muted && phase === "listening" && Boolean(heard.trim() || level > 0.25);
  const spoken = talking ? heard : "";
  const text = phase === "speaking" ? caption : spoken;
  const owner = members.find(m => m.id === now.speakingId);
  const speaker = phase === "speaking" ? owner?.name ?? t("call.group.member") : t("sidebar.profile.you");
  const muteLabel = t(muted ? "call.live.unmute" : "call.live.mute");
  function stageStatus(): string {
    if (note) return t("call.group.listeningOff");
    if (muted && phase !== "speaking") return t("call.turns.muted");
    if (waiting && phase === "listening") return t("call.group.yourTurn");
    return phase === "sending" ? t("call.group.thinking") : props.status;
  }
  const status = stageStatus();
  const present = members.filter(m => !now.awayIds?.includes(m.id)).length + 1;
  return (
    <Layer modal>
      <div ref={dialog} role="dialog" aria-modal="true" tabIndex={-1} aria-label={t("call.group.with", { name })}
        data-meeting-stage={phase} className="fixed inset-0 z-50 flex min-h-0 flex-col overflow-hidden bg-app px-3 text-ink outline-none sm:px-5">
        <header
          {...dragProps}
          style={linuxCsd ? { ...dragProps.style, ...(captionLeft ? { paddingLeft: `calc(var(--rail-beside, 0px) + ${captionLeft}px)` } : null), ...(captionRight ? { paddingRight: captionRight } : null) } : dragProps.style}
          className={cn("flex h-14 shrink-0 items-center gap-3 sm:h-16", draggable && !linuxCsd && (windowsCaption ? "pr-[140px]" : "pl-[72px]"))}
        >
          <h1 className="min-w-0 truncate text-[17px] leading-[22px] font-semibold tracking-[-0.01em] sm:text-xl" title={name}>{name}</h1>
          <span className="flex shrink-0 items-center gap-2">
            <span aria-hidden="true" className="size-2 rounded-full bg-success" />
            <Elapsed startedAt={props.startedAt} />
          </span>
          <span className="ms-auto hidden items-center gap-1.5 text-[13px] text-ink-secondary tabular-nums sm:flex" title={t("call.group.people")}>
            <UsersRound size={16} aria-hidden="true" />{present}
          </span>
          <button type="button" aria-label={t("window.minimize")} aria-keyshortcuts="Escape" title={t("window.minimize") + " (Esc)"}
            className="ui-button ui-button-ghost shrink-0 touch:min-h-11 max-sm:ms-auto" onClick={onMinimize}>
            <Minimize2 size={16} aria-hidden="true" /><span className="hidden sm:inline">{t("window.minimize")}</span>
          </button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-3 sm:flex-row">
          <MeetingGallery members={members} profile={props.profile} now={now} level={level} muted={muted} talking={talking} withPanels={!!blockers && history} />
          {blockers && (
            <aside className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl bg-panel p-4 max-sm:max-h-[60%] sm:w-[clamp(304px,29vw,420px)] sm:shrink-0 xl:p-5">
              {blockers}
            </aside>
          )}
          {history && (
            <aside id={transcriptId} className={cn("flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl bg-panel p-4 sm:w-[clamp(288px,25vw,380px)] sm:shrink-0 xl:p-5",
              blockers ? "max-[1080px]:flex-1" : "max-sm:h-[45%]")}>
              <Transcript members={members} messages={messages} onClose={closeHistory} />
            </aside>
          )}
        </div>
        <div className="flex h-16 shrink-0 items-center justify-center gap-3 px-2 max-[520px]:h-14">
          {note && <CallNote callId={callId} note={note} fix={props.noteFix} onRetry={props.onRetry} className="max-h-full max-w-[64ch] overflow-y-auto" />}
          {!note && props.error && <span role="alert" className="max-h-full max-w-[64ch] overflow-y-auto text-[13px] text-danger [overflow-wrap:anywhere]">{props.error}</span>}
          {!note && !props.error && (captions && text ? <Caption name={speaker} text={text} partial={talking} /> :
            !muted && !messages.length && phase === "listening" ? <span className="text-[14px] text-ink-secondary">{t("call.group.ready")}</span>
              : <span className="truncate text-[14px] text-ink-secondary min-[820px]:hidden">{status}</span>)}
          {needsReview && <button type="button" className="ui-button shrink-0" onClick={onMinimize}>{t("call.group.returnToChat")}</button>}
        </div>
        <footer className="grid shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-2 pb-4 sm:pb-5">
          {reading ? (
            <button type="button" data-call-stop-reading className={cn(control, "justify-self-start")} aria-keyshortcuts="Space" aria-label={t("call.group.interrupt")} title={t("call.group.interrupt") + " (Space)"} onClick={props.onInterrupt}>
              <Square size={16} aria-hidden="true" /><span className="hidden min-[820px]:inline">{t("call.group.interrupt")}</span>
            </button>
          ) : <div role="status" className="flex min-w-0 items-center gap-2.5 text-[13px] text-ink-secondary">
            {muted ? <MicOff size={16} aria-hidden="true" /> : phase === "sending" || phase === "working"
              ? <Loader2 className="size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              : phase === "listening" && <LevelMeter level={level} />}
            <span className="truncate max-[820px]:sr-only" title={status}>{status}</span>
          </div>}
          <div className="flex items-center gap-2">
            <button type="button" className={cn(control, muted && pressed)} aria-label={muteLabel} title={muteLabel} aria-pressed={muted} onClick={props.onMute}>
              {muted ? <MicOff size={16} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
              <span className="hidden sm:grid">
                <span className="col-start-1 row-start-1">{muteLabel}</span>
                <span className="invisible col-start-1 row-start-1" aria-hidden="true">{t(muted ? "call.live.mute" : "call.live.unmute")}</span>
              </span>
            </button>
            <button type="button" className={cn(control, captions && pressed)} aria-label={t("call.group.captions")} title={t("call.group.captions")} aria-pressed={captions} onClick={props.onCaptions}>
              <Captions size={16} aria-hidden="true" /><span className="hidden sm:inline">{t("call.group.captions")}</span>
            </button>
            <button type="button" className={cn(control, "bg-danger !border-transparent !bg-danger hover:brightness-95")} style={{ color: "contrast-color(var(--color-danger))" }}
              aria-label={t("call.live.hangUp")} title={t("call.live.hangUp")} onClick={props.onEnd}>
              <PhoneOff size={16} aria-hidden="true" /><span className="hidden sm:inline">{t("call.live.hangUp")}</span>
            </button>
          </div>
          <button type="button" ref={historyButton} aria-controls={history ? transcriptId : undefined} aria-expanded={history} title={t("call.group.transcript")}
            className={cn(control, "justify-self-end", history ? pressed : "ui-button-ghost")} onClick={() => setHistory(!history)} aria-label={t("call.group.transcript")}>
            <ScrollText size={16} aria-hidden="true" /><span className="hidden min-[820px]:inline">{t("call.group.transcript")}</span>
          </button>
        </footer>
        <WindowCaptionButtons
          visible={linuxCsd && Boolean(window.ogb?.windowControls)}
          variant="linux-csd"
          layout={capabilities.windowControlsLayout}
          icons={capabilities.windowControlsIcons}
        />
      </div>
    </Layer>
  );
}
