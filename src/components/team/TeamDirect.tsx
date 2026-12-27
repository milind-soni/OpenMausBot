import { useLayoutEffect, useRef } from "react";
import { ArrowUp, Copy } from "lucide-react";

import { cn } from "@/lib/cn";
import { useComposerDockPad } from "@/lib/composer-dock";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { sendsMessage, useSendKey } from "@/lib/send-key";
import { localDay } from "@/lib/transcript-derivations";
import { setDirectChats, useDirectChats } from "@/state/direct-chats";
import type { TeamPerson } from "@/state/team-people";
import type { DirectMessage } from "../../../shared/direct-messages";
import { STAMP_GAP_MS } from "../chat-bubble";
import { SIMPLE_COMPOSER } from "../composer-simple";
import { DaySeparator } from "../DaySeparator";
import { ChatBackdrop, GlassBar, GlassScrollFrame } from "../GlassScrollFrame";
import { shareWorkItems } from "../message-menu";
import { ThreadRefText } from "../ThreadRefs";
import { DirectFile } from "./DirectFile";
import { PersonHeader } from "./PeopleHeader";
import { TEAM_REST_PX, TeamLine } from "./TeamLine";
import { useDirectThread, type DirectDraft } from "./use-direct-thread";

const RUN_MS = 5 * 60_000;
const LINE = "px-3 text-[14px] leading-5 text-ink-tertiary";
const AGAIN = "rounded-md text-ink hover:underline focus-visible:outline-2 focus-visible:outline-focus";

const stamped = (above: DirectMessage | undefined, line: DirectMessage) =>
  !above || localDay(above.at) !== localDay(line.at) || line.at - above.at >= STAMP_GAP_MS;
const joins = (above: DirectMessage | undefined, line: DirectMessage | undefined) =>
  Boolean(above && line && above.mine === line.mine && line.at - above.at < RUN_MS && !stamped(above, line));

export function TeamDirect({ person, draft, update }: { person: TeamPerson; draft?: DirectDraft; update: (next?: DirectDraft) => void }) {
  const name = person.name.trim() || person.email, peer = person.email;
  const { field, log, pinned, page, failed, older, load, earlier, scrolled, write, send } = useDirectThread(peer, draft, update);
  const sendKey = useSendKey();
  const dock = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
  const composerDock = useComposerDockPad(dock);
  const chats = useDirectChats(), fresh = chats.some((chat) => chat.email === peer && chat.unread);
  useLayoutEffect(() => {
    if (fresh && !document.hidden) setDirectChats(chats.map((chat) => (chat.email === peer ? { ...chat, unread: false } : chat)));
  }, [fresh, chats, peer]);
  useLayoutEffect(() => {
    const scroller = log.current;
    if (!scroller || !content.current || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => { if (pinned.current) scroller.scrollTop = scroller.scrollHeight; });
    for (const box of [scroller, content.current]) observer.observe(box);
    return () => observer.disconnect();
  }, [log, pinned]);
  const today = localDay(Date.now()), written = draft?.text.trim();
  return (
    <main data-look="chat" data-team-chat="" data-with-people="" data-direct-messages="" className="relative flex h-full min-w-0 flex-1 flex-col bg-app text-ink">
      <ChatBackdrop />
      <GlassScrollFrame className="flex-1 [--glass-tint:var(--color-app)]">
        <GlassBar edge="top" fade data-chathead-float="" className="z-[25]"><PersonHeader person={person} /></GlassBar>
        <div ref={log} role="log" aria-label={name} data-top-fade="" onScroll={scrolled} {...composerDock.cut()}
          className="glass-scroller h-full overflow-x-hidden overflow-y-auto overscroll-y-contain px-4 [scrollbar-width:none]">
          <div ref={content} className="glass-scroller-content chat-column flex w-full flex-col gap-5" style={{ paddingBottom: `calc(${composerDock.pad} + ${TEAM_REST_PX}px)` }}>
            {page?.earlier && <button type="button" onClick={() => void earlier()} disabled={older} className="flex h-9 shrink-0 items-center self-center rounded-full px-3 text-[13px] leading-5 text-ink-secondary hover:text-ink touch:h-10">{t(older ? "direct.loading" : "direct.earlier")}</button>}
            {!page && !failed && <p role="status" className={cn(LINE, "animate-[slot-fade-in_120ms_ease-out_600ms_both]")}>{t("direct.loading")}</p>}
            {page?.messages.length === 0 && <p data-direct-empty="" className={LINE}>{t("direct.firstTime", { name })}</p>}
            {page?.messages.map((message, i) => {
              const above = page.messages[i - 1];
              return <div key={message.id} className="contents">
                {stamped(above, message) && <DaySeparator at={message.at} today={today} simple />}
                <TeamLine mine={message.mine} by={name} at={message.at} join={{ above: joins(above, message), below: joins(message, page.messages[i + 1]) }} className="chat-text whitespace-pre-wrap"
                  menu={[{ key: "copy", icon: <Copy size={16} aria-hidden="true" />, label: t("chat.copyMessage"), onSelect: () => copyText(message.text) }, ...shareWorkItems(true, message.text)]}>{(!message.attachment || message.text !== "📎 " + message.attachment.name) && <ThreadRefText text={message.text} />}<DirectFile peer={peer} message={message} /></TeamLine>
              </div>;
            })}
          </div>
        </div>
        <div ref={dock} className="absolute inset-x-0 bottom-0 z-[2] chat-column-dock">
          <div className="relative px-4 pb-4">
            <div aria-hidden="true" data-composer-backdrop="" className="pointer-events-none absolute inset-x-0 bottom-0 h-[38px] bg-app" />
            {failed && <p role="alert" className={cn(LINE, "pb-3")}>{t("direct.notLoaded")} <button type="button" className={AGAIN} onClick={() => void load()}>{t("common.tryAgain")}</button></p>}
            {draft?.failed && <p role="alert" className={cn(LINE, "pb-3")}>{draft.unknown ? t("direct.neverHere", { name })
              : <>{t("direct.notSent")} <button type="button" className={AGAIN} onClick={() => void send()}>{t("common.tryAgain")}</button></>}</p>}
            <form data-look="composer" onSubmit={(event) => { event.preventDefault(); void send(); }} className={cn("relative flex items-end gap-1.5 rounded-[22px]", SIMPLE_COMPOSER)}>
              <textarea ref={field} rows={1} maxLength={8000} dir="auto" readOnly={draft?.sending} value={draft?.text ?? ""}
                aria-label={t("direct.start", { name })} placeholder={t("direct.start", { name })}
                className="block max-h-[9rem] min-h-7 w-full min-w-0 flex-1 resize-none overflow-y-auto bg-transparent px-1.5 py-1 text-[15px] leading-5 touch:text-[16px] placeholder:text-ink-tertiary focus:outline-none"
                onChange={(event) => write(event.target.value)}
                onKeyDown={(event) => {
                  if (!sendsMessage(event.nativeEvent, sendKey) || window.matchMedia("(pointer: coarse)").matches) return;
                  event.preventDefault();
                  void send();
                }} />
              {written && <button type="submit" data-composer-send="" disabled={draft?.sending} aria-label={t(draft?.sending ? "direct.sending" : "chat.send")}
                className="flex size-7 shrink-0 animate-[slot-fade-in_120ms_ease-out] items-center justify-center rounded-full bg-accent text-accent-ink hover:brightness-110 disabled:opacity-40"><ArrowUp size={16} strokeWidth={1.75} absoluteStrokeWidth /></button>}
            </form>
          </div>
        </div>
      </GlassScrollFrame>
    </main>
  );
}
