import type { ReactNode } from "react";
import { AppWindow, Archive, AudioLines, CircleCheck, ExternalLink, FileText, LockKeyhole, Monitor, Plug, ShieldCheck, Sparkles, Trash2 } from "lucide-react";

import { t } from "@/lib/i18n";
import { mcpServersForBot, useMcpServers } from "@/lib/mcp-servers";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { isPlaceId, openPlacedBotThere, placedWords } from "@/lib/place-chat";
import type { Bot } from "@/state/store";
import { botConfirmProps } from "../ArchivedBotsPanel";
import { ConfirmDialog } from "../ConfirmDialog";
import { DefaultBotHideNavRow } from "../DefaultBotControls";
import { Layer } from "../Layer";
import { CheckWorkSetting } from "../bot-settings/CheckWorkSetting";
import { PackageProvenance } from "../bot-settings/PackageProvenance";
import { useShowsBotVault, VaultSettings } from "../VaultSettings";
import { useBotApps } from "../bot-settings/useBotApps";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { AdvancedSettingsRow } from "./AdvancedSettingsRow";
import { useBotActions } from "./bot-actions";
import { BrowserLogins } from "./browser-logins";
import { useOpenComputer, usePlaceChoices, WherePage } from "./ComputerTab";
import { HeavyBotRow } from "./HeavyBotRow";
import { BotKeeps } from "./Keeps";
import { PAGES, type SettingPopupId, type SimplePageId } from "./page-registry";
import { buttonCls, NavRow, PageIntro, SettingsGroup } from "./rows";
import { useSettingBodies } from "./use-setting-bodies";
import { PopupSection, SettingPopup } from "./SettingPopup";
import { useStoreActions, useStoreDispatch, useStoreSelector } from "@/state/store-select";

type Derived = ReturnType<typeof useBotSettingsDerived>;
type BotActions = ReturnType<typeof useBotActions>;
type PagePopup = Extract<SettingPopupId, SimplePageId>;

export function SettingsPage({ bot, derived, renderPage, popup = null, onPopup }: {
  bot: Bot;
  derived: Derived;
  renderPage?: (page: SimplePageId) => ReactNode;
  popup?: SettingPopupId | null;
  onPopup?: (popup: SettingPopupId | null) => void;
}) {
  const dispatch = useStoreDispatch(), { flushBotPatches } = useStoreActions();
  const apps = useBotApps(bot);
  const { servers: allServers } = useMcpServers(!isPlaceId(bot.id));
  const bodies = useSettingBodies(bot, derived);
  const ownerOrAdmin = useOwnerOrAdmin();
  const actions = useBotActions(bot);
  const openComputer = useOpenComputer(bot);
  const places = usePlaceChoices(bot);
  // A bot of another place open in place: what would be this computer's own (its vault, its MCP servers and browser
  // sign-ins, how it calls) is left out; the rest is the bot's own, at its place.
  const placed = isPlaceId(bot.id);
  const showsVault = useShowsBotVault() && !placed;
  const name = bot.name;
  const open = (next: SettingPopupId | null) => onPopup?.(next);

  const enabledApps = [
    ...apps.apps.filter((app) => app.scope !== null).map((app) => app.label),
    ...(allServers ? mcpServersForBot(allServers, bot.mcpServers, bot.id).map((server) => server.name) : []),
  ];
  const manages = !bot.defaultBot && ownerOrAdmin !== false;

  const finishInstructions = () => {
    bodies.commitJob();
    void flushBotPatches(bot.id);
    open(null);
  };
  const pageBody = (page: PagePopup) => (
    <>
      {PAGES[page].intro && <PageIntro>{t(PAGES[page].intro, { name })}</PageIntro>}
      {renderPage?.(page)}
    </>
  );
  const popupOf = (id: SettingPopupId): { title: string; body: ReactNode } => {
    switch (id) {
      case "instructions":
        return {
          title: t("botSettings.simple.instructions"),
          body: bodies.instructions({ end: (
            <div className="flex justify-end">
              <button type="button" data-panel-done="soul" onClick={finishInstructions} className={buttonCls}>{t("botSettings.simple.done")}</button>
            </div>
          ) }),
        };
      case "model":
        return { title: t("model.simple.model"), body: bodies.model() };
      case "voice":
        return { title: t("botPanel.page.voice"), body: bodies.voice() };
      case "vault":
        return { title: t("botSettings.sections.vault"), body: <VaultSettings key={bot.id} botId={bot.id} /> };
      case "where":
        return { title: t("computer.simple.whereWorks", { name }), body: <WherePage bot={bot} derived={derived} /> };
      case "apps":
        return {
          title: t(PAGES.apps.title),
          body: <>
            {pageBody("apps")}
            {!placed && <PopupSection data-popup-section="browser" title={t("settings.sites.title")}>
              <BrowserLogins bot={bot} browserEnabled={derived.browserEnabled} onOpenBrowser={() => { open(null); openComputer("browser"); }} />
            </PopupSection>}
          </>,
        };
      case "access":
        return { title: t("botPanel.access.title"), body: bodies.access() };
      case "check-work":
        return { title: t("botSettings.checkWork.title"), body: <CheckWorkSetting bot={bot} bare /> };
      case "connect":
        return { title: t("botPanel.connect.title"), body: bodies.connect() };
      default:
        return { title: t(PAGES[id].title, { name }), body: pageBody(id) };
    }
  };
  const shown = popup ? popupOf(popup) : null;

  return (
    <div data-panel-settings className="flex flex-col gap-3">
      {!placed && <PackageProvenance bot={bot} />}
      <HeavyBotRow bot={bot} />

      <SettingsGroup label={t("botPanel.group.how", { name })} anchor="model">
        <NavRow
          data-panel-edit="soul"
          icon={FileText}
          title={t("botSettings.simple.instructions")}
          hint={bot.soulDrift ? <span data-panel-soul-drift className="text-warning">{t("botIdentity.soul.externalEdit")}</span> : undefined}
          onClick={() => open("instructions")}
        />
        <NavRow data-panel-row="model" icon={Sparkles} title={t("model.simple.model")} value={bodies.values.model} onClick={() => open("model")} />
        <NavRow data-panel-row="voice" icon={AudioLines} title={t("botPanel.page.voice")} value={placed ? bodies.values.reply : bodies.values.call} onClick={() => open("voice")} />
      </SettingsGroup>

      <SettingsGroup label={t("botPanel.group.uses")} anchor="computer">
        <BotKeeps bot={bot} onOpen={open} />
        <NavRow
          data-panel-row="where"
          icon={Monitor}
          title={t("computer.simple.whereWorks", { name })}
          value={places.options.find((option) => option.value === places.current)?.label}
          onClick={() => open("where")}
        />
        <NavRow
          data-panel-page="apps"
          icon={AppWindow}
          title={t("botPanel.appsRow")}
          value={enabledApps.length > 0 ? enabledApps.join(", ") : t("botPanel.appsNoneYet")}
          onClick={() => open("apps")}
        />
        {showsVault && <NavRow data-panel-row="vault" icon={LockKeyhole} title={t("botSettings.sections.vault")} onClick={() => open("vault")} />}
      </SettingsGroup>

      <SettingsGroup label={t("botPanel.group.permissions")} anchor="approval">
        <NavRow data-panel-row="access" icon={ShieldCheck} title={t("botPanel.access.title")} value={bodies.values.access} onClick={() => open("access")} />
        <NavRow data-panel-row="check-work" icon={CircleCheck} title={t("botSettings.checkWork.title")} value={t(bot.checkWork ? "botPanel.on" : "botPanel.off")} onClick={() => open("check-work")} />
        <AdvancedSettingsRow />
      </SettingsGroup>

      <SettingsGroup label={t("botPanel.group.manage")} anchor="manage">
        <NavRow data-panel-row="connect" icon={Plug} title={t("botPanel.connect.title")} onClick={() => open("connect")} />
        <DefaultBotHideNavRow bot={bot} />
        {/* What stays on the place's own page (its vault, voices, apps it can reach, a live screen) is a click away. */}
        {placed && <NavRow data-panel-row="open-there" icon={ExternalLink} title={placedWords(bot.id, "openThere")} drill={false}
          onClick={() => { dispatch({ type: "toggleSettings", open: false }); openPlacedBotThere(bot.id); }} />}
        {manages && (
          <NavRow data-panel-row="archive" icon={Archive} title={t("sidebar.bot.archive")} disabled={actions.archiveBlocked} tooltip={actions.archiveHint} drill={false} onClick={actions.requestArchive} />
        )}
        {manages && <NavRow data-panel-row="delete" icon={Trash2} title={t("common.delete")} danger drill={false} disabled={actions.deleting} onClick={actions.requestDelete} />}
      </SettingsGroup>

      {popup && shown && (
        <SettingPopup data-setting-popup={popup} title={shown.title} onClose={popup === "instructions" ? finishInstructions : () => open(null)}>
          {shown.body}
        </SettingPopup>
      )}
      {actions.confirm && <ManageConfirm bot={bot} kind={actions.confirm} actions={actions} />}
      <Layer>{bodies.dialogs}</Layer>
    </div>
  );
}

export function ManageConfirm({ bot, kind, actions }: { bot: Bot; kind: NonNullable<BotActions["confirm"]>; actions: BotActions }) {
  const bots = useStoreSelector((s) => s.bots);
  return (
    <ConfirmDialog
      {...botConfirmProps({ kind, bot }, bots, { archive: actions.confirmed, remove: actions.confirmed, archiveInstead: actions.archiveInstead })}
      onCancel={actions.cancelConfirm}
    />
  );
}
