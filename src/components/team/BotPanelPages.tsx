import { useEffect, useRef, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";

import { t } from "@/lib/i18n";
import { userBotMenu } from "@/lib/own-team-bot";
import type { LocaleKey } from "@/locales";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { BotEditorContext } from "../bot-settings/BotEditorContext";
import { CheckWorkSetting } from "../bot-settings/CheckWorkSetting";
import { PackageProvenance } from "../bot-settings/PackageProvenance";
import { AllBotsLibrary } from "../bot-panel/AllBotsLibrary";
import { useBotActions } from "../bot-panel/bot-actions";
import { BrowserLogins } from "../bot-panel/browser-logins";
import { ComputerCard, useOpenComputer, WherePage } from "../bot-panel/ComputerTab";
import { HeavyBotRow } from "../bot-panel/HeavyBotRow";
import { LibraryTab } from "../bot-panel/LibraryTab";
import { AppsPage, FolderPage, MemoryPage, SkillsPage } from "../bot-panel/pages";
import { PendingCard } from "../bot-panel/Pending";
import { RoutinesPage } from "../bot-panel/Routines";
import { LinkRow, PageIntro } from "../bot-panel/rows";
import { PopupSection } from "../bot-panel/SettingPopup";
import { ManageConfirm } from "../bot-panel/SettingsPage";
import { useModelSubject } from "../bot-panel/use-setting-bodies";
import { DefaultBotHideNavRow } from "../DefaultBotControls";
import { Layer } from "../Layer";
import { usePublishItem } from "../publish-template";
import { VaultSettings } from "../VaultSettings";
import { BotConversationActions, useConversationActions } from "./BotConversationActions";
import { BotConversations } from "./BotConversations";
import type { BotPageContext } from "./BotPanelHome";
import { moreRows, type BotPage } from "./BotPages";
import { BotRow } from "./BotRow";
import { GROUP_LABEL } from "./look";

export const PAGE_TITLE: Record<BotPage, LocaleKey> = {
  instructions: "botSettings.simple.instructions", memory: "botPanel.page.memory", model: "model.simple.model", apps: "botPanel.page.apps",
  automations: "botPanel.page.automations", computer: "botPanel.tab.computer", files: "botPanel.library.files", approvals: "botPanel.page.approvals",
  conversations: "botPanel.conversations.title", conversation: "botPanel.page.conversation", more: "botPanel.page.more", skills: "botSettings.simple.skills",
  voice: "botPanel.page.voice", vault: "botSettings.sections.vault", checks: "botSettings.checkWork.title", connect: "botPanel.connect.title",
};

/** The history of a bot's instructions is its admins' to read, so for anyone else nothing asks for it. */
const NOT_ASKED = { request: () => Promise.reject(new Error("not asked")) } as unknown as Parameters<typeof BotEditorContext.Provider>[0]["value"];

function InstructionsPage({ bot, bodies, reach }: BotPageContext) {
  const { commitJob } = bodies, latest = useRef(commitJob);
  latest.current = commitJob;
  useEffect(() => () => latest.current(), []);
  // The title has its own field only while the description is what stands under the name.
  const body = bodies.instructions({ job: Boolean(bot.description.trim()), history: reach.admin });
  return <div className="flex flex-col gap-4 px-[9px] [&_:is(input,textarea)]:border-ink/10 [&_:is(input,textarea)]:bg-app [&_:is(input,textarea)]:text-[15px]">{reach.admin ? body : <BotEditorContext.Provider value={NOT_ASKED}>{body}</BotEditorContext.Provider>}</div>;
}

/** Takes the box from around a page of cards, which here sit on the column itself. */
const NO_BOX = "[&_[data-settings-rows]]:bg-transparent [&_.bg-card]:bg-transparent [&_.bg-card]:px-[9px] [&_.bg-card]:py-0 [&_.font-medium]:font-normal [&_.font-semibold]:font-normal";

const sameModel = (a: object, b: object) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

function ModelPage({ bot, bodies, reach }: BotPageContext) {
  const dispatch = useStoreDispatch();
  const { shown, threadId } = useModelSubject(bot);
  const edits = reach.level === "edit";
  return (
    <>
      {bodies.model({ backups: edits })}
      {edits && threadId && !sameModel(shown.modelSelection, bot.modelSelection) && (
        <BotRow data-bot-action="model-everywhere" label={t("botPanel.model.everywhere")} opens={false} onClick={() => dispatch({ type: "setModel", botId: bot.id, selection: shown.modelSelection })} />
      )}
    </>
  );
}

function AutomationsPage({ bot, derived, reach }: BotPageContext) {
  const [adding, setAdding] = useState(false);
  return (
    <>
      {reach.admin && <PendingCard key={bot.id} bot={bot} />}
      <RoutinesPage bot={bot} derived={derived} adding={adding} onAdding={setAdding} />
      <LinkRow data-panel-link="new-automation" icon={Plus} onClick={() => setAdding(true)}>{t("botPanel.automations.new")}</LinkRow>
    </>
  );
}

function ComputerPage({ bot, derived }: BotPageContext) {
  const openComputer = useOpenComputer(bot);
  return (
    <>
      <div className="[&_[data-card-label]]:hidden"><ComputerCard bot={bot} /></div>
      <PopupSection title={t("computer.simple.whereWorks", { name: bot.name })}><WherePage bot={bot} derived={derived} /></PopupSection>
      {derived.browserEnabled && derived.desktopBrowser && <PopupSection title={t("settings.sites.title")}><BrowserLogins bot={bot} browserEnabled onOpenBrowser={() => openComputer("browser")} /></PopupSection>}
    </>
  );
}

function FilesPage({ bot, derived, reach }: BotPageContext) {
  const bots = useStoreSelector((state) => state.bots);
  const [everyBot, setEveryBot] = useState(false);
  const listed = bots.filter((each) => !each.hidden);
  return (
    <>
      <LibraryTab bot={bot} />
      {reach.admin && bot.cwd && <PopupSection title={t("computer.files.folder")}><FolderPage bot={bot} derived={derived} /></PopupSection>}
      {listed.length > 1 && <BotRow data-bot-action="all-bots" label={t("botPanel.library.allBots")} onClick={() => setEveryBot(true)} />}
      {everyBot && <AllBotsLibrary bots={listed} onClose={() => setEveryBot(false)} />}
    </>
  );
}

function MorePage({ bot, bodies, reach, onOpen }: BotPageContext & { onOpen: (page: BotPage) => void }) {
  const team = useTeamPeople();
  const actions = useBotActions(bot);
  const publishItem = usePublishItem(bot), publish = reach.admin ? publishItem : null;
  const [publishing, setPublishing] = useState(false);
  const inConversation = useConversationActions(bot).length > 0;
  const own = !bot.defaultBot;
  const archives = own && team?.admin === true && !actions.archiveBlocked;
  const deletes = own && (team?.admin === true || userBotMenu(bot, team?.me?.email).delete === "own");
  const value: Partial<Record<BotPage, ReactNode>> = { voice: bodies.values.call, checks: t(bot.checkWork ? "botPanel.on" : "botPanel.off") };
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col">
        <PackageProvenance bot={bot} />
        {moreRows(reach).map((page) => <BotRow key={page} data-bot-page={page} label={t(PAGE_TITLE[page])} value={value[page]} onClick={() => onOpen(page)} />)}
      </div>
      {inConversation && (
        <section className="flex flex-col">
          <h4 className={`${GROUP_LABEL} mb-1`}>{t("botPanel.page.conversation")}</h4>
          <BotConversationActions bot={bot} />
        </section>
      )}
      <div className="flex flex-col empty:hidden">
        {publish && <BotRow data-bot-action="publish" label={publish.label} aria-expanded={publishing} opens={!publishing} onClick={() => setPublishing(!publishing)} />}
        {publishing && publish?.submenu?.map((item) => <div key={item.key} className="ps-4"><BotRow data-bot-action={item.key} label={item.label} opens={false} onClick={item.onSelect} /></div>)}
        <DefaultBotHideNavRow bot={bot} />
        {archives && <BotRow data-bot-action="archive" label={t("sidebar.bot.archive")} opens={false} onClick={actions.requestArchive} />}
        {deletes && <BotRow data-bot-action="delete" label={t("common.delete")} danger opens={false} disabled={actions.deleting} onClick={actions.requestDelete} />}
      </div>
      {actions.confirm && <ManageConfirm bot={bot} kind={actions.confirm} actions={actions} />}
    </div>
  );
}

const BODIES: Record<BotPage, (context: BotPageContext & { onOpen: (page: BotPage) => void }) => ReactNode> = {
  instructions: InstructionsPage,
  memory: ({ bot, derived, reach }) => <>
    {reach.admin && <HeavyBotRow bot={bot} />}
    <MemoryPage bot={bot} derived={derived} labels={{ everywhere: t("botPanel.memory.mine"), team: t("botPanel.memory.shared", { name: bot.name }) }} />
  </>,
  model: ModelPage,
  apps: ({ bot, derived }) => <><PageIntro>{t("botPanel.apps.intro", { name: bot.name })}</PageIntro><AppsPage bot={bot} derived={derived} /></>,
  automations: AutomationsPage,
  computer: ComputerPage,
  files: FilesPage,
  approvals: ({ bodies }) => <>{bodies.access()}<Layer>{bodies.dialogs}</Layer></>,
  conversations: ({ bot }) => <div><BotConversations bot={bot} /></div>,
  conversation: ({ bot }) => <div><BotConversationActions bot={bot} /></div>,
  more: MorePage,
  skills: SkillsPage,
  voice: ({ bodies }) => bodies.voice(),
  vault: ({ bot }) => <div className={`-mx-[7px] ${NO_BOX}`}><VaultSettings key={bot.id} botId={bot.id} /></div>,
  checks: ({ bot }) => <div className="px-[9px]"><CheckWorkSetting bot={bot} bare /></div>,
  connect: ({ bodies }) => <div className={`flex flex-col gap-4 ${NO_BOX}`}>{bodies.connect()}</div>,
};

export function BotPanelPage({ page, ...context }: BotPageContext & { page: BotPage; onOpen: (page: BotPage) => void }) {
  const Body = BODIES[page];
  return <div data-bot-page-view={page} className="flex flex-col gap-4"><Body {...context} /></div>;
}
