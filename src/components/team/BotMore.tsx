import { useState } from "react";
import { ExternalLink } from "lucide-react";

import { holdOf, setPaused } from "@/lib/bot-pause";
import { t } from "@/lib/i18n";
import { userBotMenu } from "@/lib/own-team-bot";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { useBotActions } from "../bot-panel/bot-actions";
import { ManageConfirm } from "../bot-panel/SettingsPage";
import { PackageProvenance } from "../bot-settings/PackageProvenance";
import { useSlackManagementUrl } from "../bot-settings/useSlackManagement";
import { showDefaultBot } from "../DefaultBotControls";
import { usePublishItem } from "../publish-template";
import type { BotPageContext } from "./BotPanelHome";
import { moreRows, PAGE_TITLE, type BotPage } from "./BotPages";
import { BotRow, MenuRow, SwitchRow } from "./BotRow";
import { COLUMN_ROW } from "./look";

export function MorePage({ bot, reach, connected, onOpen }: BotPageContext & { onOpen: (page: BotPage) => void }) {
  const team = useTeamPeople(), dispatch = useStoreDispatch();
  const actions = useBotActions(bot), slack = useSlackManagementUrl(bot.id);
  const publishItem = usePublishItem(bot), publish = reach.admin ? publishItem : null;
  const [publishing, setPublishing] = useState(false);
  const own = !bot.defaultBot;
  const archives = own && team?.admin === true && !actions.archiveBlocked;
  const deletes = own && (team?.admin === true || userBotMenu(bot, team?.me?.email).delete === "own");
  const hold = holdOf(useStoreSelector((state) => state.config), bot);
  const pause = () => void setPaused("bot", bot.id, !hold).catch((cause: unknown) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
  return (
    <>
      <div className="flex flex-col">
        {moreRows(reach, { checks: Boolean(bot.checkWork), connect: connected }).map((page) => <BotRow key={page} data-bot-page={page} label={t(PAGE_TITLE[page])} value={page === "checks" ? t("botPanel.on") : undefined} onClick={() => onOpen(page)} />)}
        {slack && <a data-bot-action="slack" href={slack} target="_blank" rel="noopener noreferrer" className={COLUMN_ROW}><span className="flex-1">{t("botPanel.page.slack")}</span><ExternalLink size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary" /></a>}
      </div>
      <div className="flex flex-col empty:hidden">
        {publish && <BotRow data-bot-action="publish" label={publish.label} aria-expanded={publishing} opens={!publishing} onClick={() => setPublishing(!publishing)} />}
        {publishing && publish?.submenu?.map((item) => <div key={item.key} className="ps-4"><BotRow data-bot-action={item.key} label={item.label} opens={false} onClick={item.onSelect} /></div>)}
        {bot.defaultBot && !bot.sidebarHidden && <BotRow data-bot-action="hide" label={t("defaultBot.hide")} opens={false} onClick={() => showDefaultBot(dispatch, bot, false)} />}
        {own && team?.admin === true && (!hold || hold.by === "bot") && <BotRow data-bot-action="pause" label={t(hold ? "pause.resumeBot" : "pause.pauseBot")} opens={false} onClick={pause} />}
        {archives && <BotRow data-bot-action="archive" label={t("sidebar.bot.archive")} opens={false} onClick={actions.requestArchive} />}
        {deletes && <BotRow data-bot-action="delete" label={t("common.delete")} danger opens={false} disabled={actions.deleting} onClick={actions.requestDelete} />}
      </div>
      <PackageProvenance bot={bot} className="px-[9px] text-[13px] leading-5 text-ink-secondary" />
      {actions.confirm && <ManageConfirm bot={bot} kind={actions.confirm} actions={actions} />}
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
