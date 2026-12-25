import { Lock } from "lucide-react";

import { t } from "@/lib/i18n";
import { openTeamSheet } from "@/lib/team-sheets";
import type { Bot, Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { teamsBot } from "@/state/team-side";
import { BotAvatar } from "../Avatar";
import { canShare } from "../bot-access/access";
import { BOT_PANEL_ID } from "../bot-panel/side-panel";
import type { HeadAvatar } from "../ChatHeadPill";
import { HEADER_BUTTON, HEADER_PILL } from "./look";
import { TeamHeader } from "./TeamHeader";

/** Who can use this bot, said by the one thing to do about it: nothing for someone who may not share it. An unshared bot
 * is Private only over a conversation that is the person's `own`: an admin may read its main chat. */
function BotReach({ bot, own }: { bot: Bot; own: boolean }) {
  const lock = <Lock size={15} aria-hidden="true" className="text-ink-secondary" />;
  if (bot.defaultBot?.person) return <span data-bot-reach="own" className="flex h-9 items-center gap-2 px-1 text-[15px] leading-5 text-ink-secondary">{lock}{t("chat.kind.private")}</span>;
  if (!canShare(bot)) return null;
  const mine = own && !teamsBot(bot);
  return (
    <button type="button" data-bot-reach={mine ? "private" : "share"} aria-haspopup="dialog" onClick={() => openTeamSheet({ kind: "share", botId: bot.id })} className={HEADER_BUTTON}>
      {mine ? <>{lock}{t("chat.kind.private")}</> : t("botAccess.share")}
    </button>
  );
}

/** Over a team's bot chat: who it is with, and who else can use them. */
export function TeamChatHeader({ bot, own, avatar }: {
  bot: Bot;
  messages: Message[];
  /** The conversation is this person's alone. */
  own: boolean;
  avatar: HeadAvatar;
}) {
  const open = useStoreSelector((state) => state.settingsOpen), dispatch = useStoreDispatch();
  return (
    <TeamHeader end={<BotReach bot={bot} own={own} />}>
      <button type="button" data-chathead-pill="" aria-expanded={open} aria-controls={open ? BOT_PANEL_ID : undefined} onClick={() => dispatch({ type: "toggleSettings", open: !open })} className={HEADER_PILL}>
        <span className="-m-0.5 flex shrink-0"><BotAvatar bot={bot} size={28} {...avatar} /></span>
        <span className="truncate">{bot.name}</span>
        {!own && teamsBot(bot) && <span className="shrink-0 text-ink-tertiary">{t("task.sharedChat")}</span>}
      </button>
    </TeamHeader>
  );
}
