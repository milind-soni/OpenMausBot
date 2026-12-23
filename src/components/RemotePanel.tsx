import { ArrowUp, Maximize2, Minimize2, RotateCw } from "lucide-react";
import { useCallback, useState, type FormEvent } from "react";

import { chooseRemote, useChosenRemote, type BotRemote } from "@/lib/bot-remotes";
import { cn } from "@/lib/cn";
import type { ComputerPanelView } from "@/lib/computer-panel-view";
import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import { sendsMessage, useSendKey } from "@/lib/send-key";
import { currentTaskBot, type Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { AppPlaceholder } from "./app/AppChrome";
import { LivePage } from "./app/LivePage";
import { PANEL_TABS, TAB_PANEL_FOCUS, tabPanelProps } from "./computer-panel-tabs";

const chosenOf = (remotes: readonly BotRemote[], chosen: string | null) => remotes.find((one) => one.messageId === chosen) ?? remotes[0];

/** The Screen tab's first row: the screen itself, then each app the bot made an easy version of, and what can be done with the one shown. */
export function AppSwitcher({ botId, remotes, screen, expanded, onView, onReload, onExpand }: {
  botId: string; remotes: readonly BotRemote[]; screen: boolean; expanded: boolean;
  onView(view: ComputerPanelView): void; onReload(): void; onExpand(expanded: boolean): void;
}) {
  const shown = chosenOf(remotes, useChosenRemote(botId));
  const option = (pressed: boolean) => cn("h-7 max-w-48 shrink-0 truncate rounded-full px-3 text-[13px] transition-colors duration-[120ms] motion-reduce:transition-none touch:h-10",
    pressed ? "bg-raised font-medium text-ink" : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink");
  const size = t(expanded ? "computer.remote.shrink" : "computer.remote.expand");
  return (
    <div data-remote-bar className="flex min-h-9 shrink-0 items-center gap-1 px-4 pb-2">
    <div role="group" aria-label={t("computer.remote.choose")} data-app-switcher className="flex min-w-0 flex-1 gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <button type="button" aria-pressed={screen} onClick={() => onView("computer")} className={option(screen)}>{t(PANEL_TABS.computer.label)}</button>
      {remotes.map((one) => {
        const pressed = !screen && one.messageId === shown?.messageId;
        return (
          <button key={one.messageId} type="button" dir="auto" data-app-choice={one.messageId} aria-pressed={pressed} title={one.title} className={option(pressed)}
            onClick={() => { chooseRemote(botId, one); onView("remote"); }}>{one.title}</button>
        );
      })}
    </div>
    {!screen && <>
      <button type="button" className="ui-icon-button shrink-0" aria-label={t("computer.remote.reload")} title={t("computer.remote.reload")} onClick={onReload}>
        <RotateCw size={16} aria-hidden="true" />
      </button>
      <button type="button" data-remote-expand className="ui-icon-button shrink-0 max-md:hidden" aria-label={size} title={size} onClick={() => onExpand(!expanded)}>
        {expanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
      </button>
    </>}
    </div>
  );
}

/** One app's easy version, filling the panel, with a line under it to have the bot change it. */
export function RemotePanel({ bot, remotes, reloads, onShowChat }: { bot: Bot; remotes: readonly BotRemote[] | null; reloads: number; onShowChat(): void }) {
  const dispatch = useStoreDispatch();
  const chosen = useChosenRemote(bot.id);
  const remote = remotes ? chosenOf(remotes, chosen) : undefined;
  if (remotes && !remote) return null;
  if (!remote) return <div {...tabPanelProps("remote")} className="flex min-h-0 flex-1 items-center justify-center"><AppPlaceholder height={120} loading /></div>;
  return (
    <div {...tabPanelProps("remote")} className={cn("flex min-h-0 flex-1 flex-col overflow-hidden border-t border-hairline/40", TAB_PANEL_FOCUS)}>
      <OneRemote key={remote.messageId} bot={bot} remote={remote} reloads={reloads} onClose={() => dispatch({ type: "toggleComputer", open: false })} onShowChat={onShowChat} />
    </div>
  );
}

function OneRemote({ bot, remote, reloads, onClose, onShowChat }: { bot: Bot; remote: BotRemote; reloads: number; onClose(): void; onShowChat(): void }) {
  const [rev, setRev] = useState(0);
  const onShown = useCallback((shown: number) => setRev(shown), []);
  return (
    <>
      <LivePage page={{ botId: bot.id, threadId: remote.threadId, messageId: remote.messageId }} title={remote.title} reloads={reloads} onClose={onClose} onShown={onShown} />
      <ChangeLine bot={bot} remote={remote} rev={rev} onShowChat={onShowChat} />
    </>
  );
}

/** What the bot last said in answer to `sendId`; null until it has, or when that conversation isn't loaded here. */
export function answerTo(bot: Pick<Bot, "threadId" | "messages">, threadId: string, sendId: string | null): string | null {
  if (!sendId || bot.threadId !== threadId) return null;
  const at = bot.messages.findIndex((message) => message.sendId === sendId);
  if (at < 0) return null;
  return bot.messages.slice(at + 1).findLast((message) => message.role === "bot" && message.kind === "text" && message.text?.trim())?.text?.trim() ?? null;
}

/** Goes to the conversation the page is in, whichever one is open, and names the page so the bot replaces it in place. */
function ChangeLine({ bot, remote, rev, onShowChat }: { bot: Bot; remote: BotRemote; rev: number; onShowChat(): void }) {
  const dispatch = useStoreDispatch();
  const sendKey = useSendKey();
  const [text, setText] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const { activity, busy } = currentTaskBot(bot, remote.threadId);
  const answer = answerTo(bot, remote.threadId, sent);
  const send = () => {
    const words = text.trim();
    if (!words) return;
    const sendId = randomUuid();
    setText("");
    setFailed(false);
    setSent(sendId);
    dispatch({ type: "send", botId: bot.id, threadId: remote.threadId, text: words, sendId, openPage: { appId: remote.messageId, rev },
      onError: () => { setSent(null); setFailed(true); setText((now) => now || words); } });
  };
  const showChat = () => {
    if (bot.threadId !== remote.threadId) dispatch({ type: "switchTask", botId: bot.id, threadId: remote.threadId });
    onShowChat();
  };
  const status = activity === "waiting-on-you" ? t("computer.remote.waiting", { name: bot.name })
    : busy ? t("computer.remote.working", { name: bot.name }) : answer;
  return (
    <div className="shrink-0 border-t border-hairline/40 px-4 pb-4 pt-3" data-remote-ask>
      {failed && <p role="alert" className="mb-2 text-[12px] leading-4 text-danger">{t("computer.remote.sendFailed")}</p>}
      <div role="status" className="empty:hidden">
        {!failed && status && (
          <div className="mx-auto mb-2 flex max-w-[620px] items-start gap-2 px-1 text-[12px] leading-4 text-ink-secondary">
            <span dir="auto" className="line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere]" data-remote-status>{status}</span>
            <button type="button" onClick={showChat} className="shrink-0 font-medium text-accent-text hover:underline">{t("computer.remote.shrink")}</button>
          </div>
        )}
      </div>
      <form className="mx-auto flex max-w-[620px] items-end gap-2 rounded-3xl bg-composer px-3 py-1.5 ring-1 ring-composer-ring" onSubmit={(event: FormEvent) => { event.preventDefault(); send(); }}>
        <textarea rows={1} dir="auto" value={text} aria-label={t("computer.remote.askLabel", { title: remote.title })} placeholder={t("computer.remote.ask")}
          className="block max-h-28 min-h-7 [field-sizing:content] w-full resize-none bg-transparent px-1 py-0.5 text-[15px] leading-6 text-ink placeholder:text-ink-tertiary focus:outline-none"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => { if (sendsMessage(event.nativeEvent, sendKey)) { event.preventDefault(); send(); } }} />
        <button type="submit" disabled={!text.trim()} aria-label={t("composer.send.message")} title={t("composer.send.message")} className="ui-icon-button shrink-0">
          <ArrowUp size={16} aria-hidden="true" />
        </button>
      </form>
    </div>
  );
}
