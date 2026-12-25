import { Archive, CheckCheck, Play, Settings, Trash2, UserPlus } from "lucide-react";

import { holdOf } from "@/lib/bot-pause";
import { botShowsUnread } from "@/lib/bot-unread";
import { markBotRead } from "@/lib/folder-read";
import { groupDisplayName } from "@/lib/group-name";
import { t } from "@/lib/i18n";
import { userBotMenu } from "@/lib/own-team-bot";
import { openRoomPanel } from "@/lib/room-panel";
import { openTeamSheet } from "@/lib/team-sheets";
import { api, type Bot, type Group } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { canShare } from "../bot-access/access";
import { RowMenu, type RowMenuItem } from "./RowMenu";

export type RowMenuTarget = { x: number; y: number } & ({ bot: Bot } | { group: Group });

const RESUME = { bot: "pause.resumeBot", department: "pause.resumeDepartment", all: "pause.resumeAll" } as const;

/** A row's own menu, on a right click: nothing on the row says it is there, so everything in it has another way too. */
export function TeamRowMenu({ target, lastBot, onArchive, onDelete, onClose }: {
  target: RowMenuTarget;
  /** The only bot left on the team, which can't be archived. */
  lastBot: boolean;
  onArchive: (bot: Bot) => void;
  onDelete: (target: { bot: Bot } | { group: Group }) => void;
  onClose: () => void;
}) {
  const dispatch = useStoreDispatch();
  const team = useTeamPeople(), config = useStoreSelector((state) => state.config);

  const failed = (error: unknown) => dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
  const held = team?.admin === true && "bot" in target ? holdOf(config, target.bot) : null;
  const forBot = (bot: Bot): Array<RowMenuItem | false> => [
    held !== null && { label: t(RESUME[held.by]), icon: <Play size={16} />, onSelect: () => void held.resume().catch(failed) },
    botShowsUnread(bot) && { label: t("sidebar.bot.simple.markRead"), icon: <CheckCheck size={16} />, onSelect: () => void markBotRead(bot, api, (updated) => dispatch({ type: "botPatched", bot: updated })).catch(failed) },
    !bot.defaultBot && canShare(bot) && { label: t("botAccess.share"), icon: <UserPlus size={16} />, onSelect: () => openTeamSheet({ kind: "share", botId: bot.id }) },
    !bot.defaultBot && team?.admin === true && !lastBot && { label: t("sidebar.bot.archive"), icon: <Archive size={16} />, onSelect: () => onArchive(bot) },
    !bot.defaultBot && (team?.admin === true || userBotMenu(bot, team?.me?.email).delete === "own") && { label: t("sidebar.bot.delete"), icon: <Trash2 size={16} />, danger: true, onSelect: () => onDelete({ bot }) },
  ];
  const forGroup = (group: Group): Array<RowMenuItem | false> => [
    { label: t("sidebar.menu.settings"), icon: <Settings size={16} />, onSelect: () => { dispatch({ type: "select", id: group.id }); openRoomPanel(group.id); } },
    (team?.admin === true || group.youManage === true) && !group.defaultKind && { label: t("sidebar.room.deleteChannel"), icon: <Trash2 size={16} />, danger: true, onSelect: () => onDelete({ group }) },
  ];
  const items = ("bot" in target ? forBot(target.bot) : forGroup(target.group)).filter((item): item is RowMenuItem => item !== false);
  const name = "bot" in target ? target.bot.name : groupDisplayName(target.group);
  return <RowMenu at={target} label={t("sidebar.bot.actions", { name })} items={items} onClose={onClose} data-team-row-menu="" />;
}
