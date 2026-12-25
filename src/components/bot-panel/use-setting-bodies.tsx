import { useState, type ReactNode } from "react";
import { Bell, ExternalLink, Slack } from "lucide-react";

import { cn } from "@/lib/cn";
import { simpleApprovalName } from "@/lib/approval-mode-options";
import { callCapabilityHelp } from "@/lib/call-capability";
import { CALL_MODES, callModeHint, effectiveCallMode, setCallMode, useCallMode, type CallMode } from "@/lib/call-mode";
import { t } from "@/lib/i18n";
import { modelLabel } from "@/lib/model-label";
import { requestNotificationPermission } from "@/lib/notify";
import { isPlaceId } from "@/lib/place-chat";
import { listensHere, missingListenKey, speechBridge } from "@/lib/speech";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { currentTaskBot, type Bot } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { ApprovalMode } from "../../../shared/approval-mode";
import { BOT_PROFILE_LIMITS } from "../../../shared/bot-profile";
import { REPLY_STYLES, type ReplyStyle } from "../../../shared/reply-style";
import { ApprovalChip, simpleApprovalLabel } from "../ComposerPlusMenu";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { GrantDetails, grantLabel } from "../GrantDetails";
import { offersReasoning } from "../model-picker-reasoning";
import { SoulField } from "../SoulField";
import { useThreadApproval } from "../thread-approval";
import { BotApiCard } from "../bot-settings/BotApiCard";
import { REPLY_STYLE_LABELS } from "../bot-settings/ReplyStyleField";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { useSlackManagementUrl } from "../bot-settings/useSlackManagement";
import { useChoosesVisibility, VisibilitySection } from "../bot-settings/VisibilitySection";
import { BackupAis } from "./BackupAis";
import { ModelRows } from "./DetailsTab";
import { Card, RowIcon, rowCls, RowText, Segmented, SwitchRow, TrashButton, type SegmentOption } from "./rows";
import { PopupSection } from "./SettingPopup";
import { SoulChanges } from "./SoulChanges";

type Derived = ReturnType<typeof useBotSettingsDerived>;

/** Whose model a bot's settings show and change: the bot's own, or, for someone on a team who may not change that, the
 * open conversation's, which is all the server lets them change. */
export function useModelSubject(bot: Bot): { shown: Bot; threadId: string | undefined } {
  const onTeam = useStoreSelector((state) => Boolean(state.config?.team)), ownerOrAdmin = useOwnerOrAdmin();
  const member = onTeam && ownerOrAdmin === false && !isPlaceId(bot.id);
  return member ? { shown: currentTaskBot(bot), threadId: bot.threadId } : { shown: bot, threadId: undefined };
}

/** The controls of a bot's settings that have no component of their own, as the pop-ups and a team's pages draw them. */
export function useSettingBodies(bot: Bot, derived: Derived) {
  const state = useStoreSelector((s) => ({ config: s.config, instances: s.instances, modelVariantSessions: s.modelVariantSessions }), sameFields), dispatch = useStoreDispatch();
  const { capabilities, ready } = useDesktopCapabilities();
  const approval = useThreadApproval(currentTaskBot(bot));
  const storedCallMode = useCallMode();
  const slackUrl = useSlackManagementUrl(bot.id);
  const choosesVisibility = useChoosesVisibility();
  const subject = useModelSubject(bot);
  const [jobDraft, setJobDraft] = useState<string | null>(null);
  const placed = isPlaceId(bot.id);
  const { patch, approvalMode, engine } = derived;
  const name = bot.name;

  const commitJob = () => {
    if (jobDraft !== null && jobDraft.trim() !== bot.title.trim()) patch({ title: jobDraft.trim() });
    setJobDraft(null);
  };

  const actsLabel = (mode: ApprovalMode) => simpleApprovalName(mode, engine?.driverKind);
  const actsOptions: SegmentOption<ApprovalMode>[] = [
    { value: "ask", label: actsLabel("ask"), tooltip: t("botSettings.simple.askHint") },
    { value: "full", label: actsLabel("full"), tooltip: t("botSettings.simple.fullHint") },
    ...(approvalMode === "ask" || approvalMode === "full"
      ? []
      : [{ value: approvalMode, label: actsLabel(approvalMode), disabled: true, tooltip: approvalMode === "custom" ? t("botPanel.acts.customHint") : undefined }]),
  ];
  const chooseActs = (mode: ApprovalMode) => {
    if (mode === approvalMode || (mode !== "ask" && mode !== "full")) return;
    dispatch({ type: "updateBot", botId: bot.id, patch: { approvalMode: mode, applyToAllThreads: true } });
  };
  const alwaysAllow = bot.alwaysAllow ?? [];
  const aiIds = state.instances.map((instance) => instance.instanceId);
  const aiName = (id: string) => state.instances.find((instance) => instance.instanceId === id)?.displayName;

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

  const selection = subject.shown.modelSelection;
  const instance = state.instances.find((candidate) => candidate.instanceId === selection.instanceId);
  const reasoningShown = Boolean(instance && offersReasoning(state, instance, selection, bot.threadId));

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

  /** `history`: who changed them and when, which a team keeps for its admins. */
  const instructions = ({ job = true, history = true, end }: { job?: boolean; history?: boolean; end?: ReactNode } = {}): ReactNode => (
    <>
      <SoulField bot={bot} onPatch={patch} simple={{ label: t("botSettings.simple.instructions"), placeholder: t("botSettings.simple.instructionsPlaceholder", { name }) }} />
      {history && <SoulChanges bot={bot} />}
      {job && <PopupSection title={t("botSettings.simple.job")}>{jobField}</PopupSection>}
      {end}
    </>
  );

  const modelCard = <Card><ModelRows bot={subject.shown} threadId={subject.threadId} show="model" /></Card>;
  const model = ({ backups = true }: { backups?: boolean } = {}): ReactNode => (
    <>
      {subject.threadId ? <PopupSection data-popup-section="conversation-model" title={t("botPanel.thisConversation")}>{modelCard}</PopupSection> : modelCard}
      {reasoningShown && <PopupSection data-popup-section="reasoning" title={t("model.simple.reasoning")}><ModelRows bot={subject.shown} threadId={subject.threadId} show="reasoning" /></PopupSection>}
      {backups && <PopupSection data-popup-section="backups" title={t("botPanel.backups.title")}><BackupAis bot={bot} onChange={(fallback) => patch({ fallback })} /></PopupSection>}
    </>
  );

  const voice = (): ReactNode => (
    <>
      {!placed && <PopupSection title={t("call.mode.menu")}>
        <Segmented attr="data-call-mode" label={t("call.mode.menu")} value={callMode} onChange={setCallMode} options={callOptions} />
      </PopupSection>}
      <PopupSection title={t("botSettings.replyStyle.title")}>
        <Segmented attr="data-reply-style" label={t("botSettings.replyStyle.title")} value={replyStyle} onChange={(style) => patch({ replyStyle: style })} options={replyOptions} />
      </PopupSection>
      <Card>
        <SwitchRow data-panel-row="notifications" icon={Bell} title={t("voice.notifications.title")} color={bot.color} checked={bot.notifications} onChange={toggleNotifications} />
      </Card>
    </>
  );

  const access = (): ReactNode => (
    <>
      <PopupSection data-popup-section="approval" title={t("botSettings.simple.beforeActs", { name })}>
        {bot.busy && <p className="px-1 text-[13px] text-ink-secondary in-data-bot-column:px-[9px]">{t("approvalMode.whileWorking")}</p>}
        <Segmented attr="data-approval-choice" label={t("botSettings.simple.beforeActs", { name })} value={approvalMode} onChange={chooseActs} options={actsOptions} />
        {alwaysAllow.length > 0 && (
          <div data-panel-row="always-allow" className="flex min-w-0 flex-col gap-1 px-1 in-data-bot-column:px-[9px]">
            <span className="text-[13px] text-ink-secondary">{t("botAccess.always.title")}</span>
            {alwaysAllow.map((entry) => (
              <div key={entry} className="flex min-w-0 items-center gap-2">
                <GrantDetails entry={entry} aiName={aiName} instances={aiIds} />
                <TrashButton
                  data-panel-action={`always-allow:${entry}`}
                  label={t("botAccess.always.remove", { entry: grantLabel(entry, aiName, aiIds) })}
                  onClick={() => patch({ alwaysAllow: alwaysAllow.filter((key) => key !== entry) })}
                />
              </div>
            ))}
          </div>
        )}
      </PopupSection>
      {approval.choice && (
        <PopupSection data-popup-section="thread-approval" title={t("botPanel.thisConversation")}>
          <div data-panel-row="thread-approval" className="flex in-data-bot-column:px-[9px]"><ApprovalChip choice={approval.choice} /></div>
        </PopupSection>
      )}
      {choosesVisibility && (
        <PopupSection data-popup-section="visibility" title={t("botSettings.visibility.title")}><VisibilitySection bot={bot} /></PopupSection>
      )}
    </>
  );

  const connect = (): ReactNode => (
    <>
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
    </>
  );

  return {
    instructions, model, voice, access, connect, commitJob,
    /** The dialogs a conversation's approval level can open; the caller draws them. */
    dialogs: approval.dialogs,
    values: {
      model: modelLabel(instance, selection.model),
      call: callOptions.find((option) => option.value === callMode)?.label,
      reply: replyOptions.find((option) => option.value === replyStyle)?.label,
      approval: actsLabel(approvalMode),
      access: [...new Set([actsLabel(approvalMode), ...(approval.choice ? [simpleApprovalLabel(approval.choice)] : [])])].join(" · "),
    },
  };
}
