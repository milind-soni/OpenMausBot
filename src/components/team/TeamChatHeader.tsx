import { Lock, Monitor } from "lucide-react";

import { useLiveToolIds } from "@/hooks/use-live-tool-ids";
import { t } from "@/lib/i18n";
import { effectivePlace } from "@/lib/place";
import { openTeamSheet } from "@/lib/team-sheets";
import { openThread, type Bot, type Message } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { teamsBot } from "@/state/team-side";
import { canShare } from "../bot-access/access";
import type { HeadAvatar } from "../ChatHeadPill";
import { LiveCallChip } from "../LiveCallPill";
import { useWatchScreen } from "../WatchScreenButton";
import { ChatMenu } from "./ChatMenu";
import { readersOf } from "./conversations";
import { HEADER_BUTTON, ROUND_BUTTON } from "./look";
import { TeamHeader } from "./TeamHeader";

const FIRST_ONE_ON_PHONES = "max-md:[&>*:not(:first-child)]:hidden";

/** Who can use this bot, said by the one thing to do about it: nothing for someone who may not share it. An unshared bot
 * is Private only over a conversation that is the person's `own`: an admin may read its main chat. */
function BotReach({ bot, own }: { bot: Bot; own: boolean }) {
  const lock = <Lock size={15} aria-hidden="true" className="text-ink-secondary" />;
  if (bot.defaultBot?.person) return <span data-bot-reach="own" className="flex h-9 items-center gap-2 px-1 text-[15px] leading-5 text-ink-secondary">{lock}{t("chat.kind.private")}</span>;
  if (!canShare(bot)) return null;
  const mine = own && !teamsBot(bot);
  return (
    <button type="button" data-bot-reach={mine ? "private" : "share"} aria-haspopup="dialog" onClick={() => openTeamSheet({ kind: "share", botId: bot.id })} className={`${HEADER_BUTTON} max-md:px-3`}>
      {mine ? <>{lock}{t("chat.kind.private")}</> : t("botAccess.share")}
    </button>
  );
}

/** The bot's screen, while a tool call is using it and the panel that shows it is closed. */
function WatchScreen({ bot, messages }: { bot: Bot; messages: Message[] }) {
  const place = effectivePlace(bot, bot.tasks?.find((task) => task.threadId === bot.threadId));
  const { screen, watch } = useWatchScreen(bot.id, messages, useLiveToolIds(messages, bot), place);
  if (!screen) return null;
  return (
    <button type="button" data-testid="watch-screen" onClick={watch} aria-label={t("chat.watchScreen")} title={t("chat.watchScreenHint")} className={`${ROUND_BUTTON} relative`}>
      <Monitor size={16} aria-hidden="true" />
      <span aria-hidden="true" className="absolute end-1 top-1 size-1.5 animate-pulse rounded-full bg-success motion-reduce:animate-none" />
    </button>
  );
}

/** Over a team's bot chat: who it is with, and who else can use them. */
export function TeamChatHeader({ bot, messages, own, avatar }: {
  bot: Bot;
  messages: Message[];
  /** The conversation is this person's alone. */
  own: boolean;
  avatar: HeadAvatar;
}) {
  const store = useStoreRef();
  const end = (
    <div className={`flex items-center gap-2 ${FIRST_ONE_ON_PHONES}`}>
      <LiveCallChip currentBotId={bot.id} onOpen={(botId, threadId) => openThread(store.dispatch, { botId, threadId }, store.state(), false)} />
      <WatchScreen bot={bot} messages={messages} />
      <BotReach bot={bot} own={own} />
    </div>
  );
  return <TeamHeader end={end}><ChatMenu key={bot.id} bot={bot} messages={messages} avatar={avatar} readers={!own && teamsBot(bot) ? readersOf(bot.tasks?.find((task) => task.threadId === bot.threadId)) : null} /></TeamHeader>;
}
