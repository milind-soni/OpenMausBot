import { useEffect, useRef, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Check, ExternalLink, MoreHorizontal, Plus, X } from "lucide-react";
import { ChatMarkdown } from "../ChatMarkdown";
import { SIMPLE_BOT_BUBBLE, SIMPLE_USER_BUBBLE } from "../chat-bubble";
import { SIMPLE_COMPOSER, SIMPLE_CONTROL } from "../composer-simple";
import { ELEVATED_FLOAT } from "../elevated";
import { cn } from "@/lib/cn";
import { isTypeaheadKey, typeaheadMatch, typeaheadText, type Typeahead } from "@/lib/menu-keys";
import { t } from "@/lib/i18n";
import { POINT_DESTINATIONS, type PointBot, type PointDestination, type PointLine, type PointReply } from "@/lib/point-chat";

const ROUND = cn("flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:text-ink", "bg-composer ring-[0.5px] ring-ink/10 shadow-(--shadow-composer)");

/** Three dots that take turns, as the app's own chat shows a bot at work. */
function WorkingDots() {
  return (
    <span aria-hidden="true" className="flex items-center gap-[3px]">
      {[0, 1, 2].map((dot) => (
        <span key={dot} className="size-[6px] rounded-full bg-accent animate-[dot-bob_1.1s_ease-in-out_infinite] motion-reduce:animate-none"
          style={{ animationDelay: `${dot * 140}ms`, opacity: 0.5 + dot * 0.25 }} />
      ))}
    </span>
  );
}

/** The header: close at the start, the bot in the middle, more at the end. Dragging it moves the chat. */
function Header({ avatar, name, menuOpen, onMenu, onClose, onDrag }: {
  avatar: ReactNode; name: string; menuOpen: boolean; onMenu: () => void; onClose: () => void; onDrag: (dx: number, dy: number) => void;
}) {
  const last = useRef<{ x: number; y: number } | null>(null);
  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button")) return;
    last.current = { x: event.screenX, y: event.screenY };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!last.current) return;
    const dx = event.screenX - last.current.x, dy = event.screenY - last.current.y;
    if (!dx && !dy) return;
    last.current = { x: event.screenX, y: event.screenY };
    onDrag(dx, dy);
  };
  return (
    <div data-point-header="" onPointerDown={down} onPointerMove={move} onPointerUp={() => { last.current = null; }}
      className="flex cursor-default select-none items-center justify-between gap-2 px-3 pt-3">
      <button type="button" onClick={onClose} aria-label={t("point.chat.close")} title={t("point.chat.close")} className={ROUND}><X size={16} /></button>
      <span className={cn("flex min-w-0 items-center gap-2 rounded-full py-1 pe-3.5 ps-1", "bg-composer ring-[0.5px] ring-ink/10 shadow-(--shadow-composer)")}>
        {avatar}
        <bdi dir="auto" className="truncate text-[14px] font-medium text-ink">{name}</bdi>
      </span>
      <button type="button" onClick={onMenu} aria-expanded={menuOpen} aria-label={t("point.chat.more")} title={t("point.chat.more")} className={ROUND}>
        <MoreHorizontal size={16} />
      </button>
    </div>
  );
}

const DESTINATION_LABEL = {
  main: "point.chat.destMain",
  reused: "point.chat.destReused",
  new: "point.chat.destNew",
} as const;

export function PointMenu({ disabled = false, bots, current, avatarOf, canOpen, destination = "reused", onPick, onDestination, onOpenInApp, onClose }: {
  disabled?: boolean; bots: readonly PointBot[]; current: string | null; avatarOf: (bot: PointBot) => ReactNode; canOpen: boolean;
  destination?: PointDestination; onPick: (bot: PointBot) => void; onDestination?: (destination: PointDestination) => void;
  onOpenInApp: () => void; onClose: () => void;
}) {
  const typed = useRef<Typeahead | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  return (
    <div ref={menu} onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); return; }
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
      let next: number | null = null;
      if (event.key === "ArrowDown") next = (current + 1) % buttons.length;
      else if (event.key === "ArrowUp") next = (current + buttons.length - 1) % buttons.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = buttons.length - 1;
      else if (isTypeaheadKey(event)) { typed.current = typeaheadText(typed.current, event.key, Date.now()); next = typeaheadMatch(buttons.map(button => button.textContent ?? ""), current, typed.current.text); }
      if (next !== null && buttons[next]) { event.preventDefault(); buttons[next]!.focus(); }
    }} data-point-menu="" role="menu" className={cn(ELEVATED_FLOAT, "mx-3 mt-2 max-h-64 overflow-y-auto rounded-[14px] p-1 animate-[menu-in_140ms_ease-out] motion-reduce:animate-none")}>
      {canOpen ? (
        <button type="button" role="menuitem" onClick={onOpenInApp} className="flex w-full items-center gap-2 rounded-[10px] px-2 py-1.5 text-start text-[14px] text-ink hover:bg-ink/[0.06]">
          <ExternalLink size={16} className="text-ink-secondary" aria-hidden="true" />{t("point.chat.openInApp")}
        </button>
      ) : null}
      <div className="px-2 pb-0.5 pt-1.5 text-[12px] text-ink-tertiary">{t("point.chat.askBot")}</div>
      {bots.map((bot) => (
        <button key={bot.id} type="button" disabled={disabled} role="menuitemradio" aria-checked={bot.id === current} onClick={() => onPick(bot)}
          className="flex w-full items-center gap-2 rounded-[10px] px-2 py-1.5 text-start text-[14px] text-ink enabled:hover:bg-ink/[0.06] disabled:opacity-50">
          {avatarOf(bot)}
          <bdi dir="auto" className="min-w-0 flex-1 truncate">{bot.name}</bdi>
          {bot.id === current ? <Check size={14} className="text-ink-secondary" aria-hidden="true" /> : null}
        </button>
      ))}
      {onDestination ? (
        <>
          <div className="my-1 border-t border-ink/10" role="separator" />
          <div className="px-2 pb-0.5 pt-1 text-[12px] text-ink-tertiary">{t("point.chat.sendTo")}</div>
          <div role="group" aria-label={t("point.chat.sendTo")}>
            {POINT_DESTINATIONS.map((option) => (
              <button key={option} type="button" disabled={disabled} role="menuitemradio" aria-checked={destination === option}
                data-point-destination={option} onClick={() => onDestination(option)}
                className="flex w-full items-center gap-2 rounded-[10px] px-2 py-1.5 text-start text-[14px] text-ink enabled:hover:bg-ink/[0.06] disabled:opacity-50">
                <span className="min-w-0 flex-1 truncate">{t(DESTINATION_LABEL[option])}</span>
                {destination === option ? <Check size={14} className="text-ink-secondary" aria-hidden="true" /> : null}
              </button>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

/** The chat the input turns into once sent: the person's lines on the end side with the app they pointed in, the
 * bot's on the start side, its work as it goes, and a composer at the bottom. */
export function PointChat({ retrying = false, avatar, name, lines, reply, app, appIcon, bubble, menu, menuOpen, chips, composer, onMenu, onClose, onDrag, onOpenInApp }: {
  retrying?: boolean; avatar: ReactNode; name: string; lines: readonly PointLine[]; reply: PointReply; app: string | null; appIcon: ReactNode;
  bubble: CSSProperties | undefined; menu: ReactNode; menuOpen: boolean; chips: ReactNode; composer: ReactNode;
  onMenu: () => void; onClose: () => void; onDrag: (dx: number, dy: number) => void; onOpenInApp: () => void;
}) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [lines.length, reply.streaming, reply.state]);
  return (
    <div data-point-chat="" className={cn(ELEVATED_FLOAT, "flex w-[370px] max-w-full flex-col overflow-hidden rounded-[26px] animate-[menu-in_180ms_cubic-bezier(0.22,1,0.36,1)] motion-reduce:animate-none")}>
      <Header avatar={avatar} name={name} menuOpen={menuOpen} onMenu={onMenu} onClose={onClose} onDrag={onDrag} />
      {menuOpen ? menu : null}
      <div data-point-lines="" className="flex max-h-[360px] min-h-[96px] flex-col gap-2 overflow-y-auto px-4 pb-2 pt-5">
        {lines.map((line, index) => (line.role === "user" ? (
          <div key={line.id} className="flex items-center justify-end gap-2 animate-[msg-in_160ms_ease-out] motion-reduce:animate-none">
            {index === 0 && app ? appIcon : null}
            <div data-point-line="user" style={bubble} className={cn(SIMPLE_USER_BUBBLE, "max-w-[80%] whitespace-pre-wrap [overflow-wrap:anywhere]", bubble && "user-bubble-colored")}>{line.text}</div>
          </div>
        ) : (
          <div key={line.id} data-point-line="bot" className={cn(SIMPLE_BOT_BUBBLE, "chat-text w-fit max-w-[90%] animate-[msg-in_160ms_ease-out] motion-reduce:animate-none")}>
            <ChatMarkdown text={line.text} />
          </div>
        )))}
        {reply.state === "working" && reply.streaming ? (
          <div data-point-line="streaming" className={cn(SIMPLE_BOT_BUBBLE, "chat-text w-fit max-w-[90%]")}><ChatMarkdown text={reply.streaming} /></div>
        ) : null}
        {reply.state === "working" && !reply.streaming ? (
          <div data-point-working="" className="flex items-center gap-2 py-1 text-[14px]">
            <WorkingDots />
            <span className="text-ink">{t("point.chat.working")}</span>
            {app ? <span className="-ms-1 text-ink-tertiary">{t("point.chat.workingIn", { app })}</span> : null}
          </div>
        ) : null}
        {reply.state === "needs-you" ? (
          <button type="button" data-point-needs-you="" onClick={onOpenInApp} className="w-fit rounded-full bg-accent/10 px-3 py-1 text-[13px] font-medium text-accent-text hover:bg-accent/15">
            {t("point.chat.needsYou")}
          </button>
        ) : null}
        {reply.state === "failed" ? <div className="text-[13px] text-ink-secondary">{t(retrying ? "point.chat.unconfirmed" : "point.chat.failed")}</div> : null}
        <div ref={end} />
      </div>
      <div className="px-3 pb-3">
        <div className={cn(SIMPLE_COMPOSER, "flex flex-col gap-2 rounded-[22px]")}>
          {chips}
          {composer}
        </div>
      </div>
    </div>
  );
}

/** The + at the start of the chat's composer: what pointing adds. */
export function PointAddHint({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button type="button" onClick={onToggle} aria-expanded={open} aria-label={t("point.chat.add")} title={t("point.chat.add")}
      className={cn("flex shrink-0 items-center justify-center", SIMPLE_CONTROL)}>
      <Plus size={14} aria-hidden="true" />
    </button>
  );
}
