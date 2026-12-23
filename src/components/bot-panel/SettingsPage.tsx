import { useState, type ReactNode } from "react";
import { AppWindow, Archive, AudioLines, Bell, CircleCheck, ExternalLink, FileText, LockKeyhole, Monitor, Plug, ShieldCheck, Slack, Sparkles, Trash2 } from "lucide-react";

import { cn } from "@/lib/cn";
import { simpleApprovalName } from "@/lib/approval-mode-options";
import { t } from "@/lib/i18n";
import { modelLabel } from "@/lib/model-label";
import { mcpServersForBot, useMcpServers } from "@/lib/mcp-servers";
import { CALL_MODES, callModeHint, effectiveCallMode, setCallMode, useCallMode, type CallMode } from "@/lib/call-mode";
import { callCapabilityHelp } from "@/lib/call-capability";
import { listensHere, missingListenKey, speechBridge } from "@/lib/speech";
import { requestNotificationPermission } from "@/lib/notify";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { isPlaceId, openPlacedBotThere, placedWords } from "@/lib/place-chat";
import { currentTaskBot, type Bot } from "@/state/store";
import type { ApprovalMode } from "../../../shared/approval-mode";
import { BOT_PROFILE_LIMITS } from "../../../shared/bot-profile";
import { REPLY_STYLES, type ReplyStyle } from "../../../shared/reply-style";
import { botConfirmProps } from "../ArchivedBotsPanel";
import { ApprovalChip, simpleApprovalLabel } from "../ComposerPlusMenu";
import { ConfirmDialog } from "../ConfirmDialog";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { DefaultBotHideNavRow } from "../DefaultBotControls";
import { Layer } from "../Layer";
import { offersReasoning } from "../model-picker-reasoning";
import { SoulField } from "../SoulField";
import { BotApiCard } from "../bot-settings/BotApiCard";
import { ChatChannelsSection } from "../bot-settings/ChatChannelsSection";
import { CheckWorkSetting } from "../bot-settings/CheckWorkSetting";
import { PackageProvenance } from "../bot-settings/PackageProvenance";
import { REPLY_STYLE_LABELS } from "../bot-settings/ReplyStyleField";
import { useChoosesVisibility, VisibilitySection } from "../bot-settings/VisibilitySection";
import { useShowsBotVault, VaultSettings } from "../VaultSettings";
import { useBotApps } from "../bot-settings/useBotApps";
import { useSlackManagementUrl } from "../bot-settings/useSlackManagement";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { useThreadApproval } from "../thread-approval";
import { AdvancedSettingsRow } from "./AdvancedSettingsRow";
import { BackupAis } from "./BackupAis";
import { useBotActions } from "./bot-actions";
import { BrowserLogins } from "./browser-logins";
import { useOpenComputer, usePlaceChoices, WherePage } from "./ComputerTab";
import { ModelRows } from "./DetailsTab";
import { HeavyBotRow } from "./HeavyBotRow";
import { BotKeeps } from "./Keeps";
import { PAGES, type SettingPopupId, type SimplePageId } from "./page-registry";
import { GrantDetails, grantLabel } from "../GrantDetails";
import { buttonCls, Card, NavRow, PageIntro, RowIcon, rowCls, RowText, Segmented, SettingsGroup, SwitchRow, TrashButton, type SegmentOption } from "./rows";
import { PopupSection, SettingPopup } from "./SettingPopup";
import { SoulChanges } from "./SoulChanges";
import { sameFields, useStoreActions, useStoreDispatch, useStoreSelector } from "@/state/store-select";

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
  const state = useStoreSelector((s) => ({ config: s.config, instances: s.instances, modelVariantSessions: s.modelVariantSessions }), sameFields), dispatch = useStoreDispatch(), { flushBotPatches } = useStoreActions();
  const { capabilities, ready } = useDesktopCapabilities();
  const apps = useBotApps(bot);
  const { servers: allServers } = useMcpServers(!isPlaceId(bot.id));
  const approval = useThreadApproval(currentTaskBot(bot));
  const storedCallMode = useCallMode();
  const slackUrl = useSlackManagementUrl(bot.id);
  const choosesVisibility = useChoosesVisibility();
  const ownerOrAdmin = useOwnerOrAdmin();
  const actions = useBotActions(bot);
  const openComputer = useOpenComputer(bot);
  const places = usePlaceChoices(bot);
  // A bot of another place open in place: what would be this computer's own (its vault, its MCP servers and browser
  // sign-ins, how it calls) is left out; the rest is the bot's own, at its place.
  const placed = isPlaceId(bot.id);
  const showsVault = useShowsBotVault() && !placed;
  const [jobDraft, setJobDraft] = useState<string | null>(null);
  const { patch, approvalMode, engine } = derived;
  const name = bot.name;
  const open = (next: SettingPopupId | null) => onPopup?.(next);
  const commitJob = () => {
    if (jobDraft !== null && jobDraft.trim() !== bot.title.trim()) patch({ title: jobDraft.trim() });
    setJobDraft(null);
  };

  // Antigravity's old Auto still executes as Ask: show that without changing the saved mode or granting Full.
  const displayedMode: ApprovalMode = engine?.driverKind === "antigravityAgent" && approvalMode === "auto" ? "ask" : approvalMode;
  const actsLabel = (mode: ApprovalMode) => simpleApprovalName(mode, engine?.driverKind);
  const actsOptions: SegmentOption<ApprovalMode>[] = [
    { value: "ask", label: actsLabel("ask"), tooltip: t("botSettings.simple.askHint") },
    { value: "full", label: actsLabel("full"), tooltip: t("botSettings.simple.fullHint") },
    ...(displayedMode === "ask" || displayedMode === "full"
      ? []
      : [{ value: displayedMode, label: actsLabel(displayedMode), disabled: true, tooltip: displayedMode === "custom" ? t("botPanel.acts.customHint") : undefined }]),
  ];
  const chooseActs = (mode: ApprovalMode) => {
    if (mode === approvalMode || (mode !== "ask" && mode !== "full")) return;
    dispatch({ type: "updateBot", botId: bot.id, patch: { approvalMode: mode, applyToAllThreads: true } });
  };
  const accessValue = [...new Set([actsLabel(displayedMode), ...(approval.choice ? [simpleApprovalLabel(approval.choice)] : [])])].join(" · ");

  const turnsCanRun = !ready || capabilities.dictation.available;
  const callMode = effectiveCallMode(storedCallMode, { turnsCanRun, canLive: true });
  const turnsHelp = !ready || listensHere(capabilities, state.config) ? null : callCapabilityHelp(capabilities, Boolean(speechBridge(state.config)?.speechStart), missingListenKey(capabilities, state.config));
  const callOptions: SegmentOption<CallMode>[] = CALL_MODES.map((entry) => ({
    value: entry.id,
    label: t(entry.label),
    disabled: entry.id === "turns" && !turnsCanRun,
    tooltip: entry.id === "turns" && turnsHelp ? `${turnsHelp.label}. ${turnsHelp.reason}` : entry.id === "live" ? t("call.mode.liveHint") : callModeHint("turns", { config: state.config }),
  }));

  const replyStyle = bot.replyStyle ?? "default";
  const replyOptions: SegmentOption<ReplyStyle>[] = REPLY_STYLES.map((style) => ({
    value: style,
    label: t(REPLY_STYLE_LABELS[style][0]),
    tooltip: t(REPLY_STYLE_LABELS[style][1]),
  }));
  const toggleNotifications = () => {
    const enabled = !bot.notifications;
    if (enabled) void requestNotificationPermission();
    patch({ notifications: enabled });
  };
  const alwaysAllow = bot.alwaysAllow ?? [];
  const aiName = (id: string) => state.instances.find((instance) => instance.instanceId === id)?.displayName;

  const selection = bot.modelSelection;
  const instance = state.instances.find((candidate) => candidate.instanceId === selection.instanceId);
  const reasoningShown = Boolean(instance && offersReasoning(state, instance, selection, bot.threadId));

  const enabledApps = [
    ...apps.apps.filter((app) => app.scope !== null).map((app) => app.label),
    ...(allServers ? mcpServersForBot(allServers, bot.mcpServers, bot.id).map((server) => server.name) : []),
  ];
  const manages = !bot.defaultBot && ownerOrAdmin !== false;

  const finishInstructions = () => {
    commitJob();
    void flushBotPatches(bot.id);
    open(null);
  };
  const pageBody = (page: PagePopup) => (
    <>
      {PAGES[page].intro && <PageIntro>{t(PAGES[page].intro, { name })}</PageIntro>}
      {renderPage?.(page)}
    </>
  );
  const jobField = (
    <input
      data-panel-job
      value={jobDraft ?? bot.title}
      placeholder={t("botSettings.simple.jobPlaceholder")}
      aria-label={t("botSettings.simple.job")}
      maxLength={BOT_PROFILE_LIMITS.title}
      onChange={(event) => setJobDraft(event.target.value)}
      onBlur={commitJob}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === "Escape" && jobDraft !== null) {
          event.preventDefault();
          event.stopPropagation();
          setJobDraft(null);
        }
      }}
      className="h-9 w-full rounded-xl border border-hairline bg-inset px-3 text-[14px] text-ink outline-none placeholder:text-ink-tertiary focus:border-accent-border"
    />
  );

  const popupOf = (id: SettingPopupId): { title: string; body: ReactNode } => {
    switch (id) {
      case "instructions":
        return {
          title: t("botSettings.simple.instructions"),
          body: <>
            <SoulField bot={bot} onPatch={patch} simple={{ label: t("botSettings.simple.instructions"), placeholder: t("botSettings.simple.instructionsPlaceholder", { name }) }} />
            <SoulChanges bot={bot} />
            <PopupSection title={t("botSettings.simple.job")}>{jobField}</PopupSection>
            <div className="flex justify-end">
              <button type="button" data-panel-done="soul" onClick={finishInstructions} className={buttonCls}>{t("botSettings.simple.done")}</button>
            </div>
          </>,
        };
      case "model":
        return {
          title: t("model.simple.model"),
          body: <>
            <Card><ModelRows bot={bot} show="model" /></Card>
            {reasoningShown && <PopupSection data-popup-section="reasoning" title={t("model.simple.reasoning")}><ModelRows bot={bot} show="reasoning" /></PopupSection>}
            <PopupSection data-popup-section="backups" title={t("botPanel.backups.title")}><BackupAis bot={bot} onChange={(fallback) => patch({ fallback })} /></PopupSection>
          </>,
        };
      case "voice":
        return {
          title: t("botPanel.page.voice"),
          body: <>
            {!placed && <PopupSection title={t("call.mode.menu")}>
              <Segmented attr="data-call-mode" label={t("call.mode.menu")} value={callMode} onChange={setCallMode} options={callOptions} />
            </PopupSection>}
            <PopupSection title={t("botSettings.replyStyle.title")}>
              <Segmented attr="data-reply-style" label={t("botSettings.replyStyle.title")} value={replyStyle} onChange={(style) => patch({ replyStyle: style })} options={replyOptions} />
            </PopupSection>
            <Card>
              <SwitchRow data-panel-row="notifications" icon={Bell} title={t("voice.notifications.title")} color={bot.color} checked={bot.notifications} onChange={toggleNotifications} />
            </Card>
          </>,
        };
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
        return {
          title: t("botPanel.access.title"),
          body: <>
            <PopupSection data-popup-section="approval" title={t("botSettings.simple.beforeActs", { name })}>
              {bot.busy && <p className="px-1 text-[13px] text-ink-secondary">{t("approvalMode.whileWorking")}</p>}
              <Segmented attr="data-approval-choice" label={t("botSettings.simple.beforeActs", { name })} value={displayedMode} onChange={chooseActs} options={actsOptions} />
              {alwaysAllow.length > 0 && (
                <div data-panel-row="always-allow" className="flex min-w-0 flex-col gap-1 px-1">
                  <span className="text-[13px] text-ink-secondary">{t("botAccess.always.title")}</span>
                  {alwaysAllow.map((entry) => (
                    <div key={entry} className="flex min-w-0 items-center gap-2">
                      <GrantDetails entry={entry} aiName={aiName} instances={state.instances.map((instance) => instance.instanceId)} />
                      <TrashButton
                        data-panel-action={`always-allow:${entry}`}
                        label={t("botAccess.always.remove", { entry: grantLabel(entry, aiName, state.instances.map((instance) => instance.instanceId)) })}
                        onClick={() => patch({ alwaysAllow: alwaysAllow.filter((key) => key !== entry) })}
                      />
                    </div>
                  ))}
                </div>
              )}
            </PopupSection>
            {approval.choice && (
              <PopupSection data-popup-section="thread-approval" title={t("botPanel.thisConversation")}>
                <div data-panel-row="thread-approval" className="flex"><ApprovalChip choice={approval.choice} /></div>
              </PopupSection>
            )}
            {choosesVisibility && (
              <PopupSection data-popup-section="visibility" title={t("botSettings.visibility.title")}><VisibilitySection bot={bot} /></PopupSection>
            )}
          </>,
        };
      case "check-work":
        return { title: t("botSettings.checkWork.title"), body: <CheckWorkSetting bot={bot} bare /> };
      case "connect":
        return {
          title: t("botPanel.connect.title"),
          body: <>
            {!placed && ownerOrAdmin !== false && <ChatChannelsSection bot={bot} />}
            {slackUrl && (
              <Card>
                <a data-panel-row="slack" href={slackUrl} target="_blank" rel="noopener noreferrer" title={t("botSlack.manage")} className={cn(rowCls, "hover:bg-ink/[0.03]")}>
                  <RowIcon icon={Slack} />
                  <RowText title={t("botPanel.page.slack")} />
                  <ExternalLink size={14} className="shrink-0 text-ink-tertiary" aria-hidden="true" />
                </a>
              </Card>
            )}
            <BotApiCard bot={bot} webhooksLink={!placed} />
          </>,
        };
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
        <NavRow data-panel-row="model" icon={Sparkles} title={t("model.simple.model")} value={modelLabel(instance, selection.model)} onClick={() => open("model")} />
        <NavRow data-panel-row="voice" icon={AudioLines} title={t("botPanel.page.voice")} value={placed ? replyOptions.find((option) => option.value === replyStyle)?.label : callOptions.find((option) => option.value === callMode)?.label} onClick={() => open("voice")} />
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
        <NavRow data-panel-row="access" icon={ShieldCheck} title={t("botPanel.access.title")} value={accessValue} onClick={() => open("access")} />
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
      <Layer>{approval.dialogs}</Layer>
    </div>
  );
}

function ManageConfirm({ bot, kind, actions }: { bot: Bot; kind: NonNullable<BotActions["confirm"]>; actions: BotActions }) {
  const bots = useStoreSelector((s) => s.bots);
  return (
    <ConfirmDialog
      {...botConfirmProps({ kind, bot }, bots, { archive: actions.confirmed, remove: actions.confirmed, archiveInstead: actions.archiveInstead })}
      onCancel={actions.cancelConfirm}
    />
  );
}
