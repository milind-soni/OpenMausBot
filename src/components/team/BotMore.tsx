import { useState } from "react";
import { ExternalLink } from "lucide-react";

import { holdOf, setPaused } from "@/lib/bot-pause";
import { t } from "@/lib/i18n";
import { requestNotificationPermission } from "@/lib/notify";
import { userBotMenu } from "@/lib/own-team-bot";
import { failureWords } from "@/lib/team-apps";
import { api } from "@/state/store";
import { useStoreActions, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { useBotActions } from "../bot-panel/bot-actions";
import { PackageProvenance } from "../bot-settings/PackageProvenance";
import { useSlackManagementUrl } from "../bot-settings/useSlackManagement";
import { showDefaultBot } from "../DefaultBotControls";
import { usePublishItem } from "../publish-template";
import type { BotPageContext } from "./BotPanelHome";
import { moreRows, PAGE_TITLE, type BotPage } from "./BotPages";
import { DeleteSheet } from "./DeleteSheet";
import { PanelRow, MenuRow, SwitchRow } from "./PanelRows";
import { COLUMN_ROW } from "./look";

export function MorePage({ bot, derived, reach, connected, onOpen }: BotPageContext & { onOpen: (page: BotPage) => void }) {
  const team = useTeamPeople(), dispatch = useStoreDispatch(), { flushBotPatches } = useStoreActions();
  const actions = useBotActions(bot), slack = useSlackManagementUrl(bot.id);
  const publishItem = usePublishItem(bot), publish = reach.admin ? publishItem : null;
  const [publishing, setPublishing] = useState(false), [deleting, setDeleting] = useState(false);
  const own = !bot.defaultBot;
  const archives = own && team?.admin === true && !actions.archiveBlocked;
  const deletes = own && (team?.admin === true || userBotMenu(bot, team?.me?.email).delete === "own");
  const hold = holdOf(useStoreSelector((state) => state.config), bot);
  const notify = () => {
    if (!bot.notifications) void requestNotificationPermission();
    derived.patch({ notifications: !bot.notifications });
  };
  const pause = () => void setPaused("bot", bot.id, !hold).catch((cause: unknown) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
  const remove = async () => {
    try {
      await flushBotPatches(bot.id);
      const answer = await api<{ notice?: string } | null>(`/api/bots/${bot.id}`, { method: "DELETE" });
      if (answer?.notice) dispatch({ type: "notice", notice: { kind: "note", botName: null, text: answer.notice } });
    } catch (cause) { return failureWords(cause); }
  };
  return (
    <>
      <div className="flex flex-col">
        {moreRows(reach, { checks: Boolean(bot.checkWork), connect: connected }).map((page) => <PanelRow key={page} data-bot-page={page} label={t(PAGE_TITLE[page])} value={page === "checks" ? t("botPanel.on") : undefined} onClick={() => onOpen(page)} />)}
        {slack && <a data-bot-action="slack" href={slack} target="_blank" rel="noopener noreferrer" className={COLUMN_ROW}><span className="flex-1">{t("botPanel.page.slack")}</span><ExternalLink size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary" /></a>}
        <SwitchRow data-bot-item="notifications" label={t("voice.notifications.title")} checked={bot.notifications} onChange={notify} />
      </div>
      <div className="flex flex-col empty:hidden">
        {publish && <PanelRow data-bot-action="publish" label={publish.label} aria-expanded={publishing} opens={!publishing} onClick={() => setPublishing(!publishing)} />}
        {publishing && publish?.submenu?.map((item) => <div key={item.key} className="ps-4"><PanelRow data-bot-action={item.key} label={item.label} opens={false} onClick={item.onSelect} /></div>)}
        {bot.defaultBot && !bot.sidebarHidden && <PanelRow data-bot-action="hide" label={t("defaultBot.hide")} opens={false} onClick={() => showDefaultBot(dispatch, bot, false)} />}
        {own && team?.admin === true && (!hold || hold.by === "bot") && <PanelRow data-bot-action="pause" label={t(hold ? "pause.resumeBot" : "pause.pauseBot")} opens={false} onClick={pause} />}
        {archives && <PanelRow data-bot-action="archive" label={t("sidebar.bot.archive")} opens={false} onClick={actions.requestArchive} />}
        {deletes && <PanelRow data-bot-action="delete" label={t("common.delete")} danger opens={false} disabled={actions.deleting} onClick={() => setDeleting(true)} />}
      </div>
      <PackageProvenance bot={bot} className="px-[9px] text-[13px] leading-5 text-ink-secondary" />
      {deleting && <DeleteSheet name={bot.name} line={t("teamList.deleteBot")} onDelete={remove} onClose={() => setDeleting(false)} />}
    </>
  );
}

const OWN_CONVERSATION = "";

export function ChecksPage({ bot }: BotPageContext) {
  const dispatch = useStoreDispatch(), bots = useStoreSelector((state) => state.bots);
  const set = (checkWork: BotPageContext["bot"]["checkWork"]) => dispatch({ type: "updateBot", botId: bot.id, patch: { checkWork } });
  return (
    <div className="flex flex-col">
      <SwitchRow data-bot-item="checks" label={t("botSettings.checkWork.title")} checked={Boolean(bot.checkWork)} onChange={() => set(bot.checkWork ? null : {})} />
      {bot.checkWork && (
        <MenuRow label={t("botSettings.checkWork.checker")} value={bot.checkWork.checker ?? OWN_CONVERSATION} onChoose={(checker) => set(checker === OWN_CONVERSATION ? {} : { checker })}
          choices={[{ value: OWN_CONVERSATION, label: t("botPanel.checks.anotherAi") }, ...bots.filter((other) => other.id !== bot.id && !other.hidden).map((other) => ({ value: other.id, label: other.name }))]} />
      )}
    </div>
  );
}
