import { memo, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useAdvancedMode } from "@/lib/interface-mode";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { ThreadLinkContext } from "@/components/ThreadLinkMenu";
import { useShowThreads } from "@/lib/thread-preferences";
import { AlertTriangle, ChevronRight, Monitor, RefreshCw, Square, Webhook } from "lucide-react";
import { WorkingDots } from "@/components/WorkingIndicator";
import { ChatBusyContext, CopyButton, MESSAGE_ROW, MessageActions, messageActionClass, ReplyAction } from "@/components/MessageActions";
import { ReactAction, ReactionChips } from "@/components/Reactions";
import { replyAndCopy, useBotMessageMenu, userMessageMenu } from "@/components/message-menu";
import { forkMessageItem, ForkLinks, useForkedMessages } from "@/components/ForkMessage";
import { VersionSwitch } from "@/components/VersionSwitch";
import { savesToTeamMemory, TEAM_MEMORY_ITEM, TeamMemorySavesContext } from "@/components/conversation-share/conversation-share";
import { useSpeech } from "@/lib/tts/useSpeech";
import { localSystemVoiceActive } from "@/lib/local-voice";
import { computerStartLine, useScreensWhile } from "@/lib/computer-start";
import { rememberComputerPanelOpen } from "@/lib/computer-panel-focus";
import { useCaptionChrome, useDesktopCapabilities } from "@/components/DesktopCapabilities";
import {
  api,
  currentTaskBot,
  formatTime,
  openThread,
  visibleMessages,
  type Bot,
  type InstanceInfo,
  type Message,
  awayFromMainThread,
  openBot,
} from "@/state/store";
import { EngineSetup } from "./EngineSetup";
import { CHATGPT_USAGE_URL, ManageUsageLink } from "./ChatGptPlanStatus";
import { CODEX_USAGE_URL, codexUsageLimitReached } from "../../shared/codex-usage-limit";
import { ClaudeUpdatePrompt } from "./ClaudeUpdatePrompt";
import { MacCuaRecoveryActions } from "./MacCuaRecoveryActions";
import { macCuaPermissionMessage, missingMacCuaPermissions } from "@/lib/mac-cua-permissions";
import { claudeUpdateTarget, failedTurnCause, failedTurnNotice, signedOutEngine } from "@/lib/failed-turn";
import { plainErrorLine } from "@/lib/plain-error";
import { openPlaceAction, placeRowViewFor, usePlaceSeat, worksOnSimpleLabel } from "@/lib/place-view";
import type { PlaceRow } from "../../shared/place-view";
import { trialCreditKind, type TrialCreditRefusal } from "../../shared/trial-credit";
import { TrialCreditNotice } from "./TrialCreditNotice";
import { PartlyDoneRow } from "./PartlyDoneRow";
import { isPureLeakedSystemHarnessMessage, stripLeakedSystemHarnessMessages } from "../../shared/system-message-guard.ts";
import { ConversationalReply, QuickModelNote, isConversational, useReplySegments, useThreadOpenedAt } from "./ConversationalReply";
import type { LocaleKey } from "@/locales";
import { isProviderSafetyBlock, PROVIDER_SAFETY_HELP_URL } from "../../shared/provider-safety";
import { isCancelledTranscriptRow, PERSON_STOPPED_TURN_NAME } from "../../shared/client-cancel";
import { stopNoticeDue, useStoppedAt } from "@/lib/stop-turn";
import { THIS_COMPUTER_NOT_READY } from "../../shared/your-computer";
import { BotAvatar } from "./Avatar";
import { TurnPresence } from "./TurnPresence";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { stateForBot } from "@/lib/mascot";
import { flatPreview, peerLine, peerPreview, peerRequest } from "@/lib/peer-message"; import { PeerCompactRow, PeerLabel, PeerMessagesContext, PeerOpenedActions } from "./PeerExchange"; import { earlierAnswers } from "@/lib/check-rounds";
import { lastRequests } from "@/lib/automation-note"; import { automationNoteRow } from "./AutomationNoteRow"; import { teammateNamed } from "./RoomClusterLabel";
import { regenerateTarget, showWorkingDots } from "@/lib/turn-tail";
import { lastNonReceipt } from "@/lib/receipts";
import { useTurnLive } from "@/state/turn-status"; import { isLiveReply, StreamingReplyContext, streamedReply, useHasLiveReply, useLiveRow, useLiveTranscriptLayout } from "@/state/live-reply"; import { useTurnNow } from "./NowCard"; import { useThreadRoutineRun } from "@/state/older-routine-runs";
import { ChatMarkdown } from "./ChatMarkdown";
import { LiveToolsContext, useLiveToolIds } from "@/hooks/use-live-tool-ids";
import { VoiceNoteBubble, type VoiceNoteAttachment } from "./VoiceNoteBubble";
import { RawMarkdownView, RawToggleAction } from "./RawMarkdownToggle";
import { useTeammates } from "@/state/team-people";
import { NewConversationInstead } from "./NewConversationInstead";
import { SkillBurgerSlot } from "./lazy-views"; import { useFeature } from "@/lib/use-feature";
import { useColorUserBubbles } from "@/lib/user-bubble-preference";
import { userBubbleStyle } from "@/lib/user-bubble-tone";
import { DataResultChip } from "./DataResultChip"; import { PublishedPageCard } from "./PublishedPageCard"; import { LazyTemplateChatCard } from "./lazy-overlays"; import { PublishedSiteCards } from "./published-apps/PublishedSiteCards";
import { ThreadRefText } from "./ThreadRefs"; import { WatchScreenButton } from "./WatchScreenButton";
import { optionsCardRow } from "./OptionsCardRow";
import { MessageBoundary } from "./MessageBoundary";
import { RichMessageRow, UserLineNote, richRowKind } from "./RichMessageRow"; import { SetupOffer } from "./SetupOffer"; import { SavedStepsChip } from "./SavedStepsChip";
import { Composer } from "./Composer";
import { ChatErrorBanner, ChatNotice } from "./ChatErrorBanner";
import { ThreadContextWarning } from "./ContextWarning";
import { UsageAlert, useLimitResetContinue, usePastLimitNotice } from "./EngineUsage";
import { ChatFindBar } from "./ChatFindBar";
import { ReplyQuote } from "./ReplyQuote";
import { ConnectorCard } from "./ConnectorCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { SignInRequestCard } from "./SignInRequestCard";
import { isPinnedSignIn, NO_PINNED_SIGN_INS, PinnedSignInSlot } from "./PinnedSignInSlot";
import { ActivityChip, ChatRowsContext, useChatRows, type ChatRows } from "./ChatRows"; import { useMotionBeat } from "./mascot-beat"; import { isPlanStep, planCardRowIds } from "@/lib/task-plan"; import { PlanRetryContext } from "./TaskPlanCard";
import { AutomationCaption, RoutineRunRow } from "./RoutineRunCard"; import { InboxAnswers, InboxCaption, RelayLabel } from "./InboxLine"; import { InboxCardSlot } from "./inbox/InboxCard";
import { CallRecordRow } from "./CallRecordRow";
import { AttachedFilesCard, AttachmentGallery, collectMessageFiles, replyAttachmentGroup, splitMessageAttachments } from "./AttachmentGallery"; import { pickPictures } from "./browser/annotation-target";
import { ScreenFrame } from "./ScreenFrame";
import { CompactionChip, DigestChip } from "./DigestChip";
import { RenameTitle } from "./RenameTitle"; import { ChatHeadRole, chiefOfStaffBadge } from "./BotRole"; import { MemoryLimitMark, useMemoryLimitLabel } from "./MemoryLimitMark";
import { BotActivityPicker } from "./TaskPicker"; import { ChatHeadPill } from "./ChatHeadPill"; import { HeaderShare } from "./bot-access/HeaderShare"; import { isPlaceId } from "@/lib/place-chat"; import { PlacedModelPill } from "./PlacedBotMenu"; import { ThreadPresenceFaces } from "./TeamPresence"; import { useStoreRef } from "@/state/store-ref"; import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select"; import { sameDrawnBots } from "@/lib/drawn-bots"; import { ChatActivityControls, chatActivityMessages, useChatActivity } from "./ChatActivity"; import { useSubagentsFor } from "@/lib/subagent-rows";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated"; import { NewThreadHeaderButton } from "./NewThreadHeaderButton"; import { HeaderThreadTabs, useThreadTabsShown } from "./HeaderThreadTabs";
import { ModelPicker } from "./ModelPicker"; import { useFailedTurnFix } from "./FailedTurnFix"; import { UpgradeCardSlot } from "./UpgradeCard";
import { useHeaderFade } from "@/lib/use-header-fade"; import { ChatHeaderMenu, ChatMoreMenu } from "./ChatMoreMenu"; import { sharedDepartmentName, TeamOwnHelperHeader, TeamPrivateFirstLine, TeamPrivateHeader, TeamSharedHeader } from "./TeamPrivateChatsLine"; import { ownChatStarted } from "@/state/team-chats"; import { isNewChatThread } from "@/state/new-chat"; import { NewChatUnsent } from "./NewChatUnsent";
import { useChatFindRequests, useChatFindShortcut } from "@/lib/chat-find";
import { CitationSelectionToolbar, SentCitations } from "./CitationUI";
import { SpeakButton, speakReady } from "./SpeakButton";
import { CallOverlay } from "./CallView";
import { LiveCallBar } from "./LiveCallBar";
import { BotExchangeLine } from "./BotExchangeLine";
import { LiveCallChip } from "./LiveCallPill";
import { effectivePlace, type EffectivePlace } from "@/lib/place";
import { cn } from "@/lib/cn";
import { activeLocale, intlLocale, t } from "@/lib/i18n";
import { COMPACT_BUBBLE } from "@/lib/compact-chip";
import { groupTranscript, isStatusActivity, itemIndexOf, turnDurations, workedLabel } from "@/lib/activity-runs";
import { StatusActivityRow } from "@/components/StatusActivityRow";
import { CancelledTurnRow } from "./CancelledTurnRow";
import { ActivityRun } from "./ActivityRun";
import { TurnNarrationRun } from "./TurnNarrationRun";
import { BubbleEditor } from "./BubbleEditor";
import { ReplyBlocks } from "./ReplyBlocks";
import { webhookMessageView } from "@/lib/webhook-message";
import { routineMessageView } from "@/lib/routine-message";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { useComposerDockPad } from "@/lib/composer-dock";
import { ChatBackdrop, GlassBar, GlassScrollFrame } from "./GlassScrollFrame";
import { PagePaneContext } from "./app/PageTools";
import { useTranscriptViewport } from "@/hooks/use-transcript-viewport"; import { useAwaitingTurn } from "@/hooks/use-awaiting-turn"; import { staysInView } from "../../shared/person-wait";
import { useUnreadDivider } from "@/hooks/use-unread-divider"; import { useTabsFrameOnRoot } from "@/hooks/use-tabs-frame-on-root";
import { NewMessagesDivider } from "./NewMessagesDivider";
import { unreadMessageIds } from "@/lib/unread-divider"; import { UnreadContextOverlay } from "./UnreadContextOverlay";
import { addCitationToDraft, useReplyDraft } from "@/lib/drafts";
import { botLineText, localDay, transcriptLookups, type TranscriptLookups } from "@/lib/transcript-derivations"; import { DaySeparator } from "./DaySeparator"; import { MediaRow } from "./MediaCard"; import { workingFileStrips } from "@/lib/media-card"; import { TranscriptImageQueueProvider } from "./TranscriptImageQueue";
import { splitTranscriptCitations, type CitationAttachment } from "@/lib/citations";
import { EmptyChat } from "./ChatEmptyState"; import { ChatWelcomeHead, ChatWelcomeStarters, NO_ROWS, useChatWelcome, WELCOME_DOCK } from "./ChatWelcome";
import { PinnedMessagesMenu, pinnedPreview } from "./PinnedMessagesMenu";
import { highlightCitationSource } from "@/lib/citations-dom";
import { useCanWriteIn, useSpeakerViewer } from "@/lib/cloud-guest";
import { formattedReplyWidth, isFormattedReply, splitReplyBlocks } from "@/lib/formatted-reply";
import { otherSpeaker } from "@/lib/own-profile"; import { useSharedRun } from "./SharedQueueLine";
import { latestFailure, latestReply, type TranscriptSnapshot } from "@/lib/transcript-announcer"; import { transcriptRowKeys } from "@/lib/transcript-row-keys";
import { pendingApprovals } from "./PendingApproval";
import { TranscriptAnnouncer } from "./TranscriptAnnouncer";
import { JumpToLatestButton } from "./JumpToLatestButton";
import { BOT_BUBBLE_FINISH, isBotTextRow, joinedCorners, needsStamp, quietRow, simpleRowLayout, SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, SIMPLE_BUBBLE_TEXT, SIMPLE_STACKED, SIMPLE_USER_BUBBLE, type BubbleJoin } from "./chat-bubble";
import { ThreadGoals } from "./ThreadGoals";
const USER_COLLAPSE_CHARS = 600;
const USER_COLLAPSE_LINES = 8;

export function ErrorRow({
  message,
  headline: plainHeadline,
  onRetry,
  action, control, quiet,
  setupInstance,
  claudeUpdateInstance,
}: {
  message: string;
  headline?: string;
  onRetry?: () => void;
  action?: { label: string; onClick: () => void } | null; /** a setting's own control that fixes this failure, below the row's action */ control?: ReactNode; /** a later message came after this failure: it is history, so it reads as a note, not an alarm */ quiet?: boolean;
  setupInstance?: InstanceInfo;
  claudeUpdateInstance?: InstanceInfo;
}) {
  const { capabilities, ready } = useDesktopCapabilities();
  const failedPermissions = missingMacCuaPermissions(message);
  const currentPermissions = missingMacCuaPermissions(capabilities.localComputer.message);
  const macCuaReason = ready && capabilities.host.platform === "darwin" &&
    capabilities.localComputer.available === false && capabilities.localComputer.reasonCode !== "remote-server" &&
    message.startsWith(THIS_COMPUTER_NOT_READY) &&
    failedPermissions.length > 0 && failedPermissions.join(",") === currentPermissions.join(",")
    ? macCuaPermissionMessage(currentPermissions)
    : null;
  const headline = macCuaReason ?? plainHeadline ?? message;
  const button = cn("ui-button ui-button-md mt-1.5 rounded-full", !quiet && "border-danger/30 bg-transparent text-danger hover:bg-danger/15");
  const usageUrl = action ? null : message.includes("subscription_sharing_usage_limit_exceeded") ? CHATGPT_USAGE_URL : codexUsageLimitReached(message) ? CODEX_USAGE_URL : null;
  return (
    <div className="flex justify-start">
      <div data-error-row={quiet ? "past" : "current"} className={cn("w-fit max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] rounded-xl border px-3.5 py-2.5 text-[14px]", quiet ? "border-hairline/40 bg-panel text-ink-secondary" : "border-danger/30 bg-danger/10 text-danger")}>
        <div className="flex items-start gap-2">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{headline}</span>
        </div>
        {headline !== message && <details className="mt-2 text-[12px] text-ink-secondary"><summary className="cursor-pointer">{macCuaReason ? t("computer.mac.permission.driverDetail") : t("chat.error.details")}</summary><p className="mt-1 break-words">{message}</p></details>}
        {macCuaReason &&
          <MacCuaRecoveryActions reason={message} />}
        {usageUrl ? (
          <ManageUsageLink href={usageUrl} className="ui-button ui-button-md mt-2 border-transparent bg-ink text-app hover:brightness-110" />
        ) : claudeUpdateInstance ? (
          <ClaudeUpdatePrompt instance={claudeUpdateInstance} onRetry={onRetry} />
        ) : isProviderSafetyBlock(message) ? (
          <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">
            {t("chat.providerSafety.guidance")}{" "}
            <a href={PROVIDER_SAFETY_HELP_URL} target="_blank" rel="noreferrer" className="underline">{t("chat.providerSafety.about")}</a>
          </p>
        ) : setupInstance &&
        !(setupInstance.snapshot.state === "available" && setupInstance.snapshot.authenticated !== false) ? (
          <EngineSetup instance={setupInstance} className="mt-2 text-ink-secondary" />
        ) : action !== undefined ? (
          action && (
            <button type="button" onClick={action.onClick} className={button}>{action.label}</button>
          )
        ) : (
          onRetry && (
            <button onClick={onRetry} className={button}><RefreshCw size={12} /> {t("chat.retry")}</button>
          )
        )}{control}
      </div>
    </div>
  );
}

function PlaceFailedRow({ place, botId, threadId, onRetry, quiet }: {
  place: PlaceRow;
  botId: string;
  threadId?: string;
  onRetry?: () => void; quiet?: boolean;
}) {
  const dispatch = useStoreDispatch(), config = useStoreSelector((state) => state.config);
  const { capabilities } = useDesktopCapabilities();
  const seat = usePlaceSeat(config, capabilities);
  const computer = useStoreSelector((state) => state.bots.find((candidate) => candidate.id === botId)?.computer);
  const view = placeRowViewFor(place, seat, worksOnSimpleLabel(computer, capabilities.host.platform));
  const id = view.action?.id;
  const onClick = !id ? undefined
    : id === "try-again" ? onRetry
    : () => { openPlaceAction(id, { botId, threadId }, dispatch); };
  return <ErrorRow message={view.line} quiet={quiet} action={view.action && onClick ? { label: view.action.label, onClick } : null} />;
}

const TRIAL_CREDIT_LINE: Record<"paused" | "too_low", LocaleKey> = { paused: "engines.trialCreditPaused", too_low: "engines.trialCreditTooLow" };
function TrialCreditFailedRow({ kind, onRetry }: { kind: TrialCreditRefusal; onRetry?: () => void }) {
  const dispatch = useStoreDispatch();
  if (kind === "used_up" || kind === "ended") return <TrialCreditNotice kind={kind} />;
  if (kind === "paused") return <ErrorRow message={t(TRIAL_CREDIT_LINE[kind])} onRetry={onRetry} />;
  return <ErrorRow message={t(TRIAL_CREDIT_LINE[kind])} action={{ label: t("chat.error.connectOwnAi"), onClick: () => dispatch({ type: "toggleAppSettings", open: true, section: "engines" }) }} />;
}

export function FailedTurnRow({ tool, engine, onRetry, botId, threadId, messageAt, quiet }: { tool: NonNullable<Message["tool"]>; engine: InstanceInfo | undefined; onRetry?: () => void; quiet?: boolean; botId?: string; threadId?: string; messageAt?: number }) {
  const resume = useLimitResetContinue(botId, threadId, tool.limitResetsAt), fix = useFailedTurnFix(tool, botId, threadId);
  const past = usePastLimitNotice(tool, messageAt);
  if (tool.place && botId) return <PlaceFailedRow place={tool.place} botId={botId} threadId={threadId} onRetry={onRetry} quiet={quiet} />;
  const credit = trialCreditKind(failedTurnCause(tool.name) ?? "");
  if (credit) return <TrialCreditFailedRow kind={credit} onRetry={onRetry} />;
  const { cause, notice } = failedTurnNotice(tool);
  if (tool.partial) return <PartlyDoneRow cause={notice ?? cause} onRetry={onRetry} />;
  if (past) return past;
  const signedOut = signedOutEngine(tool, engine);
  return (
    <ErrorRow
      message={notice ?? cause}
      headline={signedOut ? t("chat.error.signedOut", { name: signedOut.displayName }) : notice ?? plainErrorLine(cause)}
      onRetry={onRetry} quiet={quiet}
      action={resume ?? fix.action} control={fix.control}
      setupInstance={tool.setup ? engine : undefined}
      claudeUpdateInstance={tool.claudeUpdate ? claudeUpdateTarget(engine) : undefined}
    />
  );
}

export { MessageBoundary };

const Bubble = memo(function Bubble({
  message: row,
  emerging = false,
  eagerAttachments = false,
  joinAbove = false,
  joinBelow = false,
  workedFor,
  editing,
  pinned,
  versions,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRegenerate,
  replyTarget,
  onReply,
  forked = false, earlierRound, fileGroup,
}: {
  message: Message;
  /** A conversation was forked from this message. */
  forked?: boolean; /** Check before done sent this answer back for fixing in this round: it shows as one line until opened. */ earlierRound?: number; /** The files-only lines this one draws as one card, itself first. */ fileGroup?: readonly Message[];
  emerging?: boolean;
  eagerAttachments?: boolean;
  /** Simple mode: this bubble meets the one above (or below) in its sender's group. */
  joinAbove?: boolean;
  joinBelow?: boolean;
  /** Simple mode: how long the turn this answer ends took, for its tooltip. */
  workedFor?: number;
  editing: boolean;
  pinned: boolean;
  versions?: readonly Message[];
  onStartEdit: (messageId: string) => void;
  onCancelEdit: () => void;
  onSubmitEdit: (messageId: string, text: string) => void;
  onRegenerate?: () => void;
  replyTarget?: Message;
  onReply: (message: Message) => void;
}) {
  const { botId, threadId, botName, voiceId, tts, localVoice, playbackRate, bots, mentionPeers, mentionPerson, focus, dispatch, onBranch, bubbleStyle, conversational, simple, canReact, openedAt, speakerViewer, phone } = useChatRows();
  const message = useLiveRow(threadId, row);
  const forkAction = !phone && message.kind === "text" && !message.id.startsWith("optimistic-")
    ? [{ ...forkMessageItem({ kind: "bot", ownerId: botId, threadId, messageId: message.id }, dispatch, false), disabledWhileBusy: true }] : [];
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const peer = peerLine(message) ?? peerRequest(message, botId);
  const user = message.role === "user" && !peer;
  const speaker = user ? otherSpeaker(message, speakerViewer ?? null) : null;
  const ownBubbleStyle = speaker ? undefined : bubbleStyle;
  // Only a message that arrives while the chat is open plays the entrance; decided once, so the server's copy of a send cannot replay it.
  const [expanded, setExpanded] = useState(false), [folded, setFolded] = useState(false), [entering] = useState(() => message.at >= openedAt);
  const focusedHere = focus?.messageId === message.id, focusedSearch = focusedHere && Boolean(focus.matchText);
  const [viewRaw, setViewRaw] = useState(false);
  const speech = useSpeech();
  const speaking = speech.messageId === message.id && speech.status !== "idle";
  const rawText = peer ? peer.body : botLineText(message);
  const text = user ? rawText : stripLeakedSystemHarnessMessages(rawText);
  const botMenu = useBotMessageMenu({
    text,
    botId, threadId,
    messageId: message.id,
    voiceId, playbackRate,
    tts,
    localVoice,
    canSpeak: message.kind === "text" && !peer,
    viewRaw,
    onToggleRaw: () => setViewRaw((raw) => !raw),
    onRegenerate,
    pin: remoteClient ? undefined : {
      pinned,
      onToggle: () => dispatch({ type: "updateTask", botId, threadId, patch: { pinnedMessageId: pinned ? "" : message.id } }),
    },
  });
  const attached = useMemo(() => splitMessageAttachments(message.attachments), [message.attachments]);
  const generatedPaths = attached.images;
  const linkedFiles = useMemo(
    () => user || isLiveReply(message) ? [] : [...attached.files, ...collectMessageFiles(text, [...attached.images, ...attached.files.map((file) => file.path)])],
    [user, text, attached],
  );
  const group = useMemo(
    () => !user && !isLiveReply(message) && text.trim() ? replyAttachmentGroup(text, message.attachments) : null,
    [user, text, message.attachments],
  );
  const voiceNotes = useMemo(
    () => message.attachments?.filter((attachment): attachment is VoiceNoteAttachment => attachment.kind === "audio") ?? [],
    [message.attachments],
  );
  const join: BubbleJoin = { above: joinAbove, below: joinBelow };
  const reply = useReplySegments(conversational && !user && !peer && !viewRaw && !replyTarget && message.kind === "text", text, message.at, openedAt, message.id);
  const split = reply.segments.length > 1;
  const blocks = useMemo(() => simple && !user && !peer && !viewRaw && !split && text ? splitReplyBlocks(text, isLiveReply(message)) : null, [simple, user, peer, viewRaw, split, text, message.id]);
  const gallery = group && group.images.length + group.files.length > 0 && <AttachmentGallery images={group.images} files={group.files} originals={group.originals} message={{ threadId, messageId: message.id }} eager={eagerAttachments} beneath className={blocks ? "mt-0 w-full" : undefined} />;
  const tabled = Boolean(blocks && (gallery || blocks.some((block) => block.kind !== "prose")));
  const formatted = !simple && !user && !split && isFormattedReply(text);
  const webhookView = user ? webhookMessageView(text) : null;
  const routineView = user && !webhookView ? routineMessageView(text) : null, shownText = routineView?.prompt ?? text;
  const cited = user && !webhookView ? splitTranscriptCitations(shownText) : null;
  const attachments = user && !webhookView ? splitTranscriptAttachments(cited?.display ?? shownText) : null;
  const visibleText = webhookView?.task ?? attachments?.display ?? shownText;
  const hasAttachments = Boolean(cited?.citations.length || (attachments && (attachments.images.length || attachments.files.length)));
  const attachmentsOnly = !webhookView && !replyTarget && !visibleText.trim() &&
    (user ? hasAttachments : generatedPaths.length + linkedFiles.length > 0);
  const collapsible =
    user && !webhookView && !expanded && (visibleText.length > USER_COLLAPSE_CHARS || visibleText.split("\n").length > USER_COLLAPSE_LINES);
  useEffect(() => {
    setFolded(false);
    if ((focusedSearch && (collapsible || peer)) || (focusedHere && earlierRound !== undefined)) setExpanded(true);
  }, [focusedSearch, focusedHere, collapsible, Boolean(peer), earlierRound, focus?.nonce]);

  if (user && editing && !webhookView && !hasAttachments) {
    return (
      <div className="flex w-full justify-end">
        <BubbleEditor initial={text} bubbleStyle={bubbleStyle} onCancel={onCancelEdit} onSubmit={(edited) => onSubmitEdit(message.id, edited)} />
      </div>
    );
  }

  // A long request from another bot is one line until opened.
  const peerLong = peer ? peerPreview(text) : null;
  if (peer && peerLong && !expanded && (!focusedSearch || folded)) return <div {...{ [MESSAGE_ROW]: "" }} className="group flex w-full flex-col items-start"><PeerLabel peer={peer} bots={bots} /><PeerCompactRow preview={peerLong} onOpen={() => setExpanded(true)} /></div>; if (earlierRound && !expanded) return <div {...{ [MESSAGE_ROW]: "" }} className="group flex w-full flex-col items-start"><PeerCompactRow label={t("chat.checkWork.earlierAnswer", { round: earlierRound })} preview={flatPreview(text)} testId="earlier-answer" onOpen={() => setExpanded(true)} /></div>;
  const forks = user && versions ? versions : [message];
  const versionIndex = forks.findIndex((v) => v.id === message.id);
  const switchTo = (v: Message) => {
    if (!v.id.startsWith("optimistic-")) dispatch({ type: "switchBranch", botId, threadId, messageId: v.id });
  };
  const togglePin = () =>
    dispatch({ type: "updateTask", botId, threadId, patch: { pinnedMessageId: pinned ? "" : message.id } });
  const botActions = !user && (
    <MessageActions side="bot" forceOpen={viewRaw || speaking} menu={simple ? [...replyAndCopy(() => onReply(message), text), ...botMenu, ...forkAction] : [...botMenu, ...forkAction]} contextItems={simple ? undefined : replyAndCopy(() => onReply(message), text)}>
      {!simple && <ReplyAction onReply={() => onReply(message)} />}
      {canReact && !peer && <ReactAction threadId={threadId} message={message} />}
      {!simple && text && <CopyButton text={text} className={messageActionClass} />}
      {text && viewRaw && <RawToggleAction active onToggle={() => setViewRaw(false)} className={messageActionClass} />}
      {text && (speaking || (message.kind === "text" && !peer && speakReady(tts, voiceId, localVoice))) && <SpeakButton text={text} botId={botId} messageId={message.id} voiceId={voiceId} playbackRate={playbackRate} tts={tts} localVoice={localVoice} className={cn(messageActionClass, speaking && "text-accent")} />}
    </MessageActions>
  );

  return (
    <div {...{ [MESSAGE_ROW]: "" }} data-look={user ? "message-user" : "message-bot"} className={cn("group flex w-full flex-col has-[[data-shown=true]]:relative has-[[data-shown=true]]:z-20", user ? cn(entering && "animate-msg-in", "items-end") : "items-start", simple && join?.above && SIMPLE_STACKED)}>
      {message.relay ? <RelayLabel message={message} /> : peer && <PeerLabel peer={peer} bots={bots} />}
      {speaker && <div className="mb-0.5 px-1 text-right text-[13px] [overflow-wrap:anywhere] font-semibold text-ink-secondary">{speaker}</div>}
      {routineView && <div data-routine-label className="mb-0.5 px-1 text-right text-[11px] [overflow-wrap:anywhere] text-ink-tertiary"><bdi dir="auto">{t("routines.kind.routine")} · {routineView.name}</bdi></div>}
      <div className={cn("relative flex w-full items-center gap-1.5 has-[[data-force-open]]:max-md:pb-9 has-[[data-force-open]]:touch:pb-9", user ? "justify-end" : "justify-start")}>
        {user && (
          <MessageActions
            side="user" contextItems={simple ? undefined : replyAndCopy(() => onReply(message), visibleText)}
            menu={[
              ...(simple ? replyAndCopy(() => onReply(message), visibleText) : []),
              ...userMessageMenu({
                messageId: message.id, save: botMenu.filter((item) => item.key === TEAM_MEMORY_ITEM),
                onEdit: !speaker && message.kind === "text" && !webhookView && !hasAttachments && !message.id.startsWith("optimistic-")
                  ? () => onStartEdit(message.id) : undefined,
                pin: remoteClient ? undefined : { pinned, onToggle: togglePin },
              }),
              ...forkAction,
            ]}
          >
            {!simple && <ReplyAction onReply={() => onReply(message)} />}
            {!simple && Boolean(visibleText.trim()) && <CopyButton text={visibleText} className={messageActionClass} />}
          </MessageActions>
        )}
        <div
          data-chat-bubble={simple ? "simple" : ""} data-look={user ? "user-bubble" : "bot-bubble"}
          className={cn(
            tabled ? "w-full" : "w-fit",
            simple ? !tabled && SIMPLE_BUBBLE_MAX : "max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] rounded-2xl text-[15px] leading-relaxed",
            emerging && !streamedReply(message.id) && "turn-answer",
            user && webhookView
              ? cn("overflow-hidden border border-accent/25 bg-card text-ink", simple ? cn("rounded-[18px]", SIMPLE_BUBBLE_TEXT) : "shadow-[0_10px_30px_rgba(0,0,0,0.18)]")
              : attachmentsOnly || split || tabled
                ? cn("text-ink", simple && SIMPLE_BUBBLE_TEXT)
                : user
                  ? cn("whitespace-pre-wrap [overflow-wrap:anywhere] text-ink", simple ? SIMPLE_USER_BUBBLE : "bg-bubble-user px-4 py-2.5", ownBubbleStyle && "user-bubble-colored")
                  : formatted
                    ? cn(formattedReplyWidth(text), "px-1 text-ink")
                    : simple ? SIMPLE_BOT_BUBBLE : cn("bg-card px-4 py-2.5 text-ink", BOT_BUBBLE_FINISH),
            simple && join && !split && !attachmentsOnly && !tabled && joinedCorners(user ? "end" : "start", join),
          )}
          style={user && !webhookView && !attachmentsOnly ? ownBubbleStyle : undefined}
          title={workedFor === undefined ? new Date(message.at).toLocaleString(intlLocale()) : `${workedLabel(workedFor)} · ${new Date(message.at).toLocaleString(intlLocale())}`}
        >
          {replyTarget && (
            <div className="mb-2">
              <ReplyQuote
                message={replyTarget}
                fallbackName={botName}
                compact
                onJump={() =>
                  dispatch({ type: "focusMessage", threadId, messageId: replyTarget.id })
                }
              />
            </div>
          )}
          {user && webhookView ? (
            <div className="min-w-[300px] max-w-[520px]">
              <div className="flex items-center gap-2 border-b border-accent/15 bg-accent/[0.055] px-4 py-2.5 text-[12px] font-medium text-accent">
                <Webhook size={13} />
                <span>{webhookView.app ? t("chat.appTask", { source: webhookView.app }) : t("chat.webhookTask")}</span>
              </div>
              <div className="chat-text px-4 py-3 whitespace-pre-wrap">{webhookView.task}</div>
              {webhookView.payload && (
                <details className="border-t border-hairline/30 bg-inset/25 px-4 py-2.5 text-[12px] text-ink-secondary">
                  <summary className="cursor-pointer select-none hover:text-ink">{t("chat.viewPayload")}</summary>
                  <pre className="mt-2 max-h-48 overflow-auto rounded-lg border border-hairline/25 bg-black/25 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-ink-secondary">{webhookView.payload}</pre>
                </details>
              )}
            </div>
          ) : user ? (
            <>
              {attachments && attachments.images.length + attachments.files.length > 0 && <AttachmentGallery images={attachments.images} files={attachments.files} message={{ threadId, messageId: message.id }} wholePictures={pickPictures(message.pointed)} eager={eagerAttachments} className={!visibleText ? "mb-0" : undefined} />}
              {visibleText && (
                <div
                  className={cn("chat-text", collapsible && "max-h-40 overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]")}
                  data-citation-source={message.id}
                  data-citation-owner-type="bot"
                  data-citation-owner={botId}
                  data-citation-thread={threadId}
                >
                  <ThreadRefText text={visibleText} peers={mentionPeers} />
                </div>
              )}
              {cited && <SentCitations
                citations={cited.citations}
                onNavigate={async (citation: CitationAttachment) => {
                  if (citation.source.ownerType !== "bot" || !onBranch(citation.source.messageId)) return false;
                  dispatch({ type: "focusMessage", threadId, messageId: citation.source.messageId });
                  return highlightCitationSource(citation);
                }}
              />}
              {message.steered && (
                <div className="mt-1 text-[12px] leading-4 text-ink-tertiary">
                  {t("chat.sentMidTurn")}
                </div>
              )}
              {message.quickModel && <QuickModelNote model={message.quickModel} />}
              <UserLineNote message={message} />
              {collapsible && (
                <button onClick={() => setExpanded(true)} className="mt-1 text-[13px] text-ink-secondary hover:text-ink">
                  {t("chat.showFull")}
                </button>
              )}
              {expanded && (
                <button onClick={() => setExpanded(false)} className="mt-1 text-[13px] text-ink-secondary hover:text-ink">
                  {t("chat.showLess")}
                </button>
              )}
            </>
          ) : (
            <MessageBoundary key={viewRaw ? "raw" : "rendered"} fallbackText={text || t("chat.generatedImage")}>
              {voiceNotes.length > 0 && (
                <div className={cn("flex flex-col", (text || generatedPaths.length > 0 || linkedFiles.length > 0) && "mb-2")}>
                  {voiceNotes.map((note) => (
                    <VoiceNoteBubble key={note.path} attachment={note} playbackRate={playbackRate} />
                  ))}
                </div>
              )}
              {fileGroup ? <AttachedFilesCard threadId={threadId} messages={fileGroup} eager={eagerAttachments} /> : !group && generatedPaths.length + linkedFiles.length > 0 && <AttachmentGallery images={generatedPaths} files={linkedFiles} originals={attached.originals} message={{ threadId, messageId: message.id }} className={text ? undefined : "mb-0"} eager={eagerAttachments} />}
              {split ? (
                <ConversationalReply simple={simple} join={join} segments={reply.segments} firstNew={reply.firstNew} citation={{ messageId: message.id, botId, threadId }}
                  renderSegment={(segment) => <ChatMarkdown text={segment} mentionPeers={mentionPeers} mentionPerson={mentionPerson} message={{ threadId, messageId: message.id }} delivered={group?.delivered} originals={group?.originals} />} />
              ) : tabled && blocks ? (
                <ReplyBlocks blocks={blocks} join={join} tray={botActions} after={gallery} citation={{ messageId: message.id, ownerType: "bot", ownerId: botId, threadId }}
                  render={(block) => <ChatMarkdown text={block} mentionPeers={mentionPeers} mentionPerson={mentionPerson} message={{ threadId, messageId: message.id }} delivered={group?.delivered} originals={group?.originals} />} />
              ) : viewRaw && text ? (
                <div data-citation-source={message.id} data-citation-owner-type="bot" data-citation-owner={botId} data-citation-thread={threadId}><RawMarkdownView text={text} /></div>
              ) : text ? (
                <div data-citation-source={message.id} data-citation-owner-type="bot" data-citation-owner={botId} data-citation-thread={threadId}><ChatMarkdown text={text} mentionPeers={mentionPeers} mentionPerson={mentionPerson} message={{ threadId, messageId: message.id }} delivered={group?.delivered} originals={group?.originals} /></div>
              ) : null}
              {!tabled && gallery}
            </MessageBoundary>
          )}
        </div>
        {!tabled && botActions}
        <span
          className={cn(
            "self-end pb-1 text-[12px] font-medium leading-4 tabular-nums whitespace-nowrap text-ink-tertiary opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 touch:hidden",
            user ? "order-first me-2" : "ms-2",
          )}
        >
          {formatTime(message.at)}
        </span>
      </div>
      {Boolean(message.reactions?.length) && <ReactionChips threadId={threadId} message={message} bots={bots} align={user ? "end" : "start"} canReact={canReact} />}
      {peer && expanded && peerLong && <PeerOpenedActions peer={peer} bots={bots} botId={botId} botName={botName} onFold={() => { setExpanded(false); setFolded(true); }} />}{earlierRound !== undefined && expanded && <button type="button" onClick={() => setExpanded(false)} className="mt-1 pl-0.5 text-[13px] text-ink-secondary hover:text-ink">{t("chat.showLess")}</button>}
      {forked && <ForkLinks kind="bot" ownerId={botId} threadId={threadId} messageId={message.id} phone={phone} />}
      {forks.length > 1 && <VersionSwitch versions={forks} index={versionIndex} onSwitch={switchTo} />}
    </div>
  );
});

const MessagesList = memo(function MessagesList({
  messages: saved, drawFrom,
  transcript,
  pinnedSignInIds = NO_PINNED_SIGN_INS,
  lookups,
  place,
  pinnedMessageId,
  today,
  editingId,
  lastBotTextId,
  emergingId,
  canRetryLast,
  engine,
  unreadDividerId,
  unreadDividerFading,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRegenerate,
  onReply,
}: {
  messages: Message[];
  /** The oldest row this commit draws; the rows above it keep their places for the next. */
  drawFrom?: string;
  transcript: Message[];
  pinnedSignInIds?: ReadonlySet<string>;
  lookups: TranscriptLookups;
  place: EffectivePlace;
  pinnedMessageId?: string;
  today: number;
  editingId: string | null;
  lastBotTextId: string | undefined;
  emergingId?: string | null;
  canRetryLast: boolean;
  engine: InstanceInfo | undefined;
  unreadDividerId: string | null;
  unreadDividerFading: boolean;
  onStartEdit: (id: string) => void;
  onCancelEdit: () => void;
  onSubmitEdit: (id: string, text: string) => void;
  onRegenerate: () => void;
  onReply: (message: Message) => void;
}) {
  const { botId, threadId, botName, botColor, bots, hasMore, focus, showToolCalls, locale, dispatch, canReact, simple = false } = useChatRows(), busy = use(ChatBusyContext);
  const messages = useLiveTranscriptLayout(threadId, saved, transcript), forked = useForkedMessages("bot", botId, threadId), subagentsFor = useSubagentsFor(transcript);
  // A finished turn keeps the bot's progress lines and folds only its tool steps under "Worked for", in both modes.
  const items = useMemo(() => groupTranscript(messages), [messages, locale]), earlier = useMemo(() => earlierAnswers(messages), [messages]);
  const drawnFrom = useMemo(() => drawFrom ? Math.max(0, itemIndexOf(items, drawFrom)) : 0, [items, drawFrom]);
  const newestMessageId = messages.at(-1)?.id, rowKeys = useMemo(() => transcriptRowKeys(messages), [messages]), strips = useMemo(() => workingFileStrips(messages), [messages]);
  let newestUserMessageId: string | undefined;
  for (let i = messages.length - 1; i >= 0 && !newestUserMessageId; i--) {
    if (messages[i]!.role === "user") newestUserMessageId = messages[i]!.id;
  }
  const latestFrom = newestUserMessageId ? itemIndexOf(items, newestUserMessageId) : -1;
  const focusedId = focus && !focus.consumed ? focus.messageId : null;
  const unreadIds = useMemo(() => unreadMessageIds(messages, unreadDividerId), [messages, unreadDividerId]);
  let dividerPlaced = false;
  const planRows = useMemo(() => planCardRowIds(transcript), [transcript]), planRetry = useMemo(() => ({ retryableId: canRetryLast ? lookups.retryableId : undefined, retry: onRegenerate }), [canRetryLast, lookups.retryableId, onRegenerate]);
  const layout = useMemo(() => simple ? simpleRowLayout(items, { botId, showToolCalls, unreadIds }) : null, [simple, items, unreadIds, showToolCalls, botId]);
  const durations = useMemo(() => simple ? turnDurations(messages) : null, [messages, simple]);
  const stepChip = useCallback((step: Message) => <div key={step.id} className="contents" data-mid={step.id}><ActivityChip message={step} place={place} subagents={subagentsFor(step)} /></div>, [place, subagentsFor]);
  const dividerAbove = (rows: readonly Message[]) => {
    if (!unreadIds || dividerPlaced || !rows.some((row) => unreadIds.has(row.id))) return null;
    dividerPlaced = true;
    return <NewMessagesDivider fading={unreadDividerFading} />;
  };
  return (
    <PeerMessagesContext value={transcript}><PlanRetryContext value={planRetry}>
      {items.map((item, i) => {
        const previous = items[i - 1];
        const prev = previous && (previous.kind === "message" ? previous.message : previous.messages.at(-1));
        const first = item.kind === "message" ? item.message : item.messages[0];
        const newDay = needsStamp(prev, first, simple);
        const divider = dividerAbove(item.kind === "message" ? [item.message] : item.messages);
        if (i < drawnFrom) return null;
        if (item.kind === "turn" || item.kind === "run") {
          if (!showToolCalls) return divider && <div key={item.id} className="contents">{divider}</div>;
          const forceOpen = item.messages.some((step) => step.id === focusedId);
          return (
            <div key={item.id} className="contents" data-earlier={i < latestFrom ? "" : undefined}>
              {newDay && <DaySeparator at={first.at} today={today} simple={simple} />}
              {divider}
              {item.kind === "turn"
                ? <TurnNarrationRun label={item.label} title={t("chat.run.showSteps")} forceOpen={forceOpen} steps={item.messages} step={stepChip} />
                : <ActivityRun messages={item.messages} forceOpen={forceOpen}>{item.messages.map(stepChip)}</ActivityRun>}
            </div>
          );
        }
        const m = item.kind === "files" ? item.messages[0]! : item.message;
        const row = (() => {
          if (isCancelledTranscriptRow(m)) {
            if (planRows.has(m.id)) return null;
            return (
              <CancelledTurnRow
                onRetry={m.id === lookups.retryableId && canRetryLast ? onRegenerate : undefined} name={m.tool?.name} stoppedBy={m.stoppedBy}
              />
            );
          }
          switch (richRowKind(m)) {
            case "secret":
              return m.secret ? <SecretRequestCard botId={botId} botName={botName} color={botColor} threadId={threadId} message={m} /> : null;
            case "signin":
              return m.signIn && !pinnedSignInIds.has(m.id) ? <SignInRequestCard botId={botId} botName={botName} color={botColor} threadId={threadId} message={m} /> : null;
            case "connector":
              return m.connector ? <ConnectorCard botId={botId} color={botColor} threadId={threadId} message={m} /> : null;
            case "options":
              return optionsCardRow({ message: m, transcript, botId, botName, botColor: bots.find((one) => one.id === m.inbox?.from.botId)?.color ?? botColor, threadId, asker: bots.find((one) => one.id === (m.inbox?.from.botId ?? botId)) });
            case "widget":
            case "app":
              return <RichMessageRow botId={botId} botName={botName} threadId={threadId} message={m} />;
            case "routine.run":
              return <RoutineRunRow message={m} botId={botId} />;
            case "call":
              return m.call ? <CallRecordRow message={m} transcript={transcript} botName={botName} threadId={threadId} busy={busy} hasMore={hasMore} /> : null;
            case "activity": {
              if (m.dataResult) return <DataResultChip message={m} />;
              if (isStatusActivity(m)) return planRows.has(m.id) ? null : <StatusActivityRow message={m} />;
              if (m.tool && failedTurnCause(m.tool.name) !== null) {
                return (
                  <FailedTurnRow
                    tool={m.tool} messageAt={m.at} quiet={m.id !== lookups.retryableId}
                    engine={engine}
                    botId={botId}
                    threadId={threadId}
                    onRetry={m.id === lookups.retryableId && canRetryLast ? onRegenerate : undefined}
                  />
                );
              }
              if (!showToolCalls && !m.comm && !m.threadRef && !m.relay && !m.handoffRefused && !m.checkBack && !m.dataResult && !isPlanStep(m)) return null;
              return <ActivityChip message={m} place={place} subagents={subagentsFor(m)} />;
            }
            case "digest": case "subagent":
              return showToolCalls && m.kind === "digest" ? <DigestChip message={m} /> : null;
            case "compaction":
              return <CompactionChip message={m} onNewChat={m.id === lookups.newChatHintId && canReact ? () => dispatch({ type: "newTask", botId }) : undefined} />;
            case "screen":
              return <ScreenFrame threadId={threadId} message={m} />;
            default: {
              if (m.media) return <MediaRow message={m} strips={strips} threadId={threadId} />; if (m.publishedPage || m.template) return m.template ? <LazyTemplateChatCard message={m} botId={botId} threadId={threadId} /> : <PublishedPageCard message={m} />;
              const note = automationNoteRow(m, transcript);
              if (note) return note;
              const peer = peerLine(m) ?? peerRequest(m, botId);
              const user = m.role === "user" && !peer;
              if (!user && isPureLeakedSystemHarnessMessage(m.text) && !m.attachments?.length) return null;
              return teammateNamed(m, botId, bots, (
                <Bubble
                  message={m}
                  emerging={m.id === emergingId}
                  eagerAttachments={m.id === newestMessageId || m.id === newestUserMessageId}
                  joinAbove={layout?.joins[i]?.above}
                  joinBelow={layout?.joins[i]?.below}
                  workedFor={durations?.get(m.id)}
                  editing={editingId === m.id}
                  pinned={m.id === pinnedMessageId}
                  versions={lookups.editVersions(m)}
                  onStartEdit={onStartEdit}
                  onCancelEdit={onCancelEdit}
                  onSubmitEdit={onSubmitEdit}
                  onRegenerate={m.id === lastBotTextId && !m.automation && canRetryLast ? onRegenerate : undefined}
                  replyTarget={lookups.replyTarget(m)}
                  onReply={onReply} forked={forked.has(m.id)} earlierRound={earlier.get(m.id)} fileGroup={item.kind === "files" ? item.messages : undefined}
                />
              ));
            }
          }
        })();
        if (!row) return divider && <div key={rowKeys.get(m.id) ?? m.id} className="contents">{divider}</div>;
        return (
          <div key={rowKeys.get(m.id) ?? m.id} className="contents" data-mid={m.id} data-tuck={layout?.tucks[i] ? "" : undefined} data-earlier={i < latestFrom ? "" : undefined}>
            {newDay && <DaySeparator at={m.at} today={today} simple={simple} />}
            {divider}
            {m.automation && prev?.automation?.runId !== m.automation.runId && <AutomationCaption message={m} line={m.automation} botId={botId} />}{m.inbox && <InboxCaption message={m} />}
            <StreamingReplyContext value={isLiveReply(m)}>{row}</StreamingReplyContext>{m.role === "bot" && m.kind === "text" && <PublishedSiteCards message={m} />}{m.inbox?.answers && <InboxAnswers message={m} />}{m.inbox && <InboxCardSlot threadId={threadId} messageId={m.id} />}{m.setupOffer && <SetupOffer botId={botId} threadId={threadId} message={m} transcript={transcript} />}{m.savedSteps && <SavedStepsChip botId={botId} message={m} />}
          </div>
        );
      })}
    </PlanRetryContext></PeerMessagesContext>
  );
});

const CHATHEAD_PILL = `flex min-w-0 items-center gap-2 rounded-full py-0.5 pl-1.5 text-ink ${ELEVATED_FLOAT}`;

export const ChatView = memo(function ChatView({ bot: profile, inForkPanel = false }: { bot: Bot; inForkPanel?: boolean }) {
  const bot = useMemo(() => currentTaskBot(profile), [profile]);
  const state = useStoreSelector((s) => ({ computerStart: s.computerStarts[profile.id], mascotMotion: s.mascotMotion?.botId === profile.id ? s.mascotMotion : null, instances: s.instances, config: s.config, focusMessage: s.focusMessage, forkPanelOpen: s.forkPanel !== null, settingsOpen: s.settingsOpen, computerOpen: s.computerOpen, error: s.error, notice: s.notice }), sameFields), dispatch = useStoreDispatch(), store = useStoreRef();
  const showThreads = useShowThreads();
  const remoteClient = window.ogb?.remoteClient?.active === true;
  const { dragProps: headerDragProps, noDragStyle: headerNoDragStyle } = useCaptionChrome();
  const composerDockRef = useRef<HTMLDivElement>(null);
  const composerDock = useComposerDockPad(composerDockRef);
  // An opened page fills the messages area, between the header and the message box, which stays usable.
  const [pagePane, setPagePane] = useState<HTMLDivElement | null>(null);
  const advanced = useAdvancedMode(), activity = useChatActivity(), skillBurger = useFeature("skillBurger");
  const phone = useMediaQuery(PHONE_LAYOUT);
  const phoneMenu = phone && !remoteClient;
  const simpleHead = !advanced && !remoteClient, headTabs = useThreadTabsShown() && !inForkPanel; useTabsFrameOnRoot(headTabs ? (simpleHead ? "simple" : "advanced") : undefined); const memoryAlert = useMemoryLimitLabel(bot.id, Boolean(bot.busy), state.settingsOpen);
  const canWrite = useCanWriteIn(bot.threadId, bot.yourAccess), mayWrite = canWrite !== false;

  const computerStarting = computerStartLine(state.computerStart, bot.name); useScreensWhile(Boolean(computerStarting));
  const mascotMotion = state.mascotMotion;
  const [findOpen, setFindOpen] = useState(false);
  const { replyTo, selectReply, clearReply, consumeReply, restoreReply } = useReplyDraft(
    bot.threadId,
    `bot:${bot.id}:${bot.threadId}`,
    bot.messages,
  );
  useEffect(() => setFindOpen(false), [bot.threadId]);
  useChatFindRequests(bot.threadId, findOpen, setFindOpen);
  useChatFindShortcut(inForkPanel, state.forkPanelOpen, setFindOpen);

  const { messages: allMessages, activeLeafId } = bot;
  const messages = useMemo(() => visibleMessages({ messages: allMessages, activeLeafId }), [allMessages, activeLeafId]), chatMessages = useMemo(() => chatActivityMessages(messages, advanced, activity, bot.pinnedMessageId), [advanced, activity, messages, bot.pinnedMessageId]);
  const pinnedSignIns = useMemo(() => messages.filter(isPinnedSignIn).map((m) => ({ message: m, botId: bot.id, botName: bot.name, color: bot.color, threadId: bot.threadId })), [messages, bot.id, bot.name, bot.color, bot.threadId]);
  const pinnedSignInIds = useMemo(() => new Set(pinnedSignIns.map((card) => card.message.id)), [pinnedSignIns]);
  const lookups = useMemo(() => transcriptLookups(allMessages, messages), [allMessages, messages]);
  const liveTools = useLiveToolIds(messages, bot);

  const {
    scrollRef,
    transcriptRef,
    topSentinelRef,
    transcriptKey,
    following, showJumpToLatest, atLatest,
    windowedMessages, drawFrom,
    hiddenCount,
    laterCount,
    olderPending,
    showLater,
    jumpToLatest,
    scrollHandlers,
  } = useTranscriptViewport({
    ownerId: bot.id,
    threadId: bot.threadId,
    messages: chatMessages,
    pinOn: [bot.busy, composerDock.pad],
    hasMore: bot.hasMore, rests: staysInView,
  });

  const lastBotTextId = useMemo(
    () => regenerateTarget(messages, bot.id),
    [messages, bot.id],
  ); const unreadDivider = useUnreadDivider({ threadId: bot.threadId, messages: chatMessages, following });

  const bots = useStoreSelector((s) => s.bots, sameDrawnBots);
  const teammates = useTeammates(); const mentionPeers = useMemo(() => [...bots.filter((peer) => peer.id !== bot.id), ...teammates.peers], [bots, bot.id, teammates]);
  const focus = state.focusMessage?.threadId === bot.threadId ? state.focusMessage : null;
  const showToolCalls = showToolCallsEnabled(state.config) && (!advanced || activity.tools);
  const tts = state.config?.tts;
  const localVoice = localSystemVoiceActive();
  const locale = activeLocale();
  const busy = Boolean(bot.busy);
  const stoppedAt = useStoppedAt(bot.threadId);
  const openedAt = useThreadOpenedAt(bot.threadId);
  // A beat the store still holds after it played is no beat: the face neither keeps moving nor replays it when a turn starts.
  const headerBeat = useMotionBeat(mascotMotion?.kind, mascotMotion?.nonce ?? 0), headerMotion = (headerBeat && mascotMotion?.kind) || "none";
  const headerAnimated = headerBeat || busy;
  const branch = useRef(messages); branch.current = messages;
  const onBranch = useCallback((messageId: string) => branch.current.some((m) => m.id === messageId), []);
  const colorMine = useColorUserBubbles();
  // Simple mode draws your bubble in one flat tone of the bot's colour.
  const bubbleStyle = useMemo(() => (colorMine ? userBubbleStyle(bot.color) : undefined), [colorMine, bot.color]);
  const hasMore = Boolean(bot.hasMore);
  const speakerViewer = useSpeakerViewer();
  const rows = useMemo<ChatRows>(
    () => ({ botId: bot.id, threadId: bot.threadId, botName: bot.name, botColor: bot.color, voiceId: bot.voice, tts, localVoice, playbackRate: bot.voicePlaybackRate ?? tts?.playbackRate ?? 1, hasMore, bots, mentionPeers, mentionPerson: { profileName: state.config?.profile?.name }, focus, showToolCalls, locale, dispatch, onBranch, bubbleStyle, conversational: isConversational(bot.replyStyle), simple: !advanced, canReact: mayWrite, openedAt, speakerViewer, phone }),
    [bot.id, bot.threadId, bot.name, bot.color, bot.voice, bot.voicePlaybackRate, tts, localVoice, hasMore, bots, mentionPeers, state.config?.profile?.name, focus, showToolCalls, locale, dispatch, onBranch, bubbleStyle, bot.replyStyle, advanced, mayWrite, openedAt, speakerViewer, phone],
  );
  const currentTask = bot.tasks?.find((task) => task.threadId === bot.threadId), place = effectivePlace(bot, currentTask), team = state.config?.team, privateChat = Boolean(team) && (currentTask?.private === true || isNewChatThread(bot.threadId) || (ownChatStarted(bot.threadId) && !currentTask?.shared)), ownHelper = Boolean(team) && !privateChat && Boolean(bot.defaultBot?.person), sharedChat = Boolean(team) && !privateChat && !ownHelper;

  const [editingId, setEditingId] = useState<string | null>(null);
  useEffect(() => setEditingId(null), [bot.id, bot.threadId]);
  const startEdit = useCallback((id: string) => setEditingId(id), []);
  const cancelEdit = useCallback(() => setEditingId(null), []);
  const submitEdit = useCallback(
    (messageId: string, text: string) => {
      setEditingId(null); // closes the editor first — a double Enter can't fork twice
      dispatch({ type: "editMessage", botId: bot.id, threadId: bot.threadId, messageId, text });
    },
    [bot.id, bot.threadId, dispatch],
  );
  const { answered: lastUserMessage, typed: lastTypedMessage } = useMemo(() => lastRequests(messages), [messages]);
  const lastTypedMessageHasAttachments = useMemo(() => {
    if (!lastTypedMessage?.text) return false;
    const cited = splitTranscriptCitations(lastTypedMessage.text);
    const attached = splitTranscriptAttachments(cited.display);
    return cited.citations.length > 0 || attached.images.length > 0 || attached.files.length > 0;
  }, [lastTypedMessage]);

  const lastMessage = lastNonReceipt(messages);
  const live = useTurnLive(bot.threadId), now = useTurnNow(bot, messages, lastMessage, live, advanced), awaiting = useAwaitingTurn(bot.threadId, lastMessage, Boolean(bot.busy));
  const toolInFlight = (lastMessage?.kind === "activity" && lastMessage.tool?.ok === undefined) || Boolean(live.status && live.status.activity !== "thinking" && live.status.activity !== "reply");
  // The mascot and its status line show from the send and stay for the whole turn; only its end hides them, never a timer.
  const waiting = bot.busy ? bot.activity !== "waiting-on-you" && showWorkingDots(bot.busy, lastMessage, undefined, live.ended) : awaiting;
  const wasWaiting = useRef(false);
  const [popping, setPopping] = useState<string | null>(null);
  const poppingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
  }, []);
  useLayoutEffect(() => {
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
    poppingTimer.current = null;
    wasWaiting.current = false;
    setPopping(null);
  }, [bot.id]);
  useEffect(() => {
    wasWaiting.current = waiting;
  }, [waiting]);
  useLayoutEffect(() => {
    if (lastMessage?.role !== "bot" || lastMessage.kind !== "text" || !wasWaiting.current) return;
    const messageId = lastMessage.id;
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
    setPopping(messageId);
    poppingTimer.current = setTimeout(() => {
      poppingTimer.current = null;
      setPopping((current) => current === messageId ? null : current);
    }, 520);
  }, [lastMessage?.id, lastMessage?.role, lastMessage?.kind]);
  const teammatesWorking = !advanced && !bot.busy && Boolean(bot.waitingForTeammates);
  const presenceVisible = waiting || popping !== null || teammatesWorking, sharedRun = useSharedRun(bot, advanced);
  const lastShownRow = windowedMessages.findLast((message) => !quietRow(message, showToolCalls));
  const presenceUnderBubble = useHasLiveReply(bot.threadId) || Boolean(lastShownRow && isBotTextRow(lastShownRow, bot.id));
  const announcement = useMemo((): TranscriptSnapshot => {
    const approval = pendingApprovals(messages)[0];
    return {
      busy: Boolean(bot.busy),
      reply: latestReply(messages, () => bot.name),
      failure: latestFailure(messages, () => bot.name),
      approval: approval ? { id: approval.requestId, name: bot.name } : undefined,
    };
  }, [messages, bot.busy, bot.name]);
  const [busySince, setBusySince] = useState<number | null>(null);
  useEffect(() => {
    setBusySince(bot.busy ? bot.turnStartedAt ?? Date.now() : null);
  }, [bot.busy, bot.id, bot.threadId, bot.turnStartedAt]);

  const regenerate = useCallback(() => {
    if (lastUserMessage?.text && !bot.busy && !lastUserMessage.id.startsWith("optimistic-")) {
      dispatch({ type: "editMessage", botId: bot.id, threadId: bot.threadId, messageId: lastUserMessage.id, text: lastUserMessage.text });
    }
  }, [lastUserMessage, bot.busy, bot.id, bot.threadId, dispatch]);

  const currentLink = profile.tasks?.find((task) => task.threadId === bot.threadId)?.link;
  const threadLink = useMemo(() => mayWrite
    ? { link: currentLink, assign: (link: string | null) => dispatch({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { link } }) }
    : null, [mayWrite, currentLink, bot.id, bot.threadId, dispatch]);

  const routineRun = useThreadRoutineRun(bot.id, bot.threadId);
  // A run inside its own results conversation (a wait finishing in this chat) is no execution thread: no banner.
  const routineExecution = routineRun && (routineRun.resultsThreadId ?? routineRun.sourceThreadId) !== bot.threadId ? routineRun : undefined;
  const resultsThreadId = routineExecution?.resultsThreadId ?? routineExecution?.sourceThreadId;
  const canOpenResults = useStoreSelector((s) => Boolean(resultsThreadId) && [...s.bots, ...s.groups].some((owner) => owner.threadId === resultsThreadId || owner.tasks?.some((task) => task.threadId === resultsThreadId)));

  // Simple on desktop: one round monitor button beside the model (Watch while a screen is live, this toggle otherwise).
  const simpleDesktop = !advanced && !phone, welcome = useChatWelcome(bot, messages, simpleDesktop && mayWrite && !inForkPanel), headerFade = useHeaderFade(scrollRef, simpleDesktop && !inForkPanel, bot.threadId);
  const computerButton = !phoneMenu && <button
    data-tour="computer"
    onClick={(event) => { if (!state.computerOpen) rememberComputerPanelOpen({ botId: bot.id, opener: event.currentTarget, tabs: event.detail === 0 }); dispatch({ type: "toggleComputer" }); }}
    className={cn(
      "relative",
      "flex size-9 items-center justify-center rounded-full", ELEVATED_FLOAT, ELEVATED_HOVER,
      state.computerOpen ? "text-accent" : "text-ink-secondary hover:text-ink",
    )}
    title={t("chat.computer")} aria-label={busy && place === "browser" ? `${t("chat.computer")}, ${t("place.live")}` : t("chat.computer")}
  >
    <Monitor size={16} />{busy && place === "browser" && <span aria-hidden="true" className="absolute right-1 top-1 size-1.5 animate-pulse motion-reduce:animate-none rounded-full bg-success" data-testid="computer-button-live" />}
  </button>;
  return (
    <ThreadLinkContext value={threadLink}>
    <main data-look="chat" className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      <ChatBackdrop />
      <GlassScrollFrame className="flex-1 [--glass-tint:var(--color-app)]">
      {/* z-[25]: above the room set-up card (z-20). */}
      <GlassBar edge="top" fade={!remoteClient} data-chathead-float={simpleHead ? "" : undefined} className="z-[25]">
      <div
        {...headerDragProps} data-look="chat-header" data-chathead-tabs={headTabs ? (simpleHead ? "simple" : "advanced") : undefined} data-chathead-faded={headerFade.faded ? "" : undefined} onMouseEnter={headerFade.show}
        className={cn("transition-opacity duration-[260ms] ease-[cubic-bezier(.2,.8,.2,1)] motion-reduce:transition-none", headerFade.faded && "opacity-0",
          // A container query never matches the container itself, so the row that wraps is the child below.
          "@container/chathead",
          simpleHead ? "px-5 pt-2.5 pb-2.5 max-md:pl-14 max-md:pr-3" : "px-5 py-3 pl-11 md:pl-5 max-md:pl-14 max-md:pr-3",
        )}
      >
        <div data-chathead-row className={cn("flex items-center justify-between", phone ? "gap-2" : cn("grid grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)]", !headTabs && "gap-x-6"))}>{advanced && !inForkPanel && <ChatActivityControls key={bot.threadId} activity={activity} botId={bot.id} style={headerNoDragStyle} />}
        <div data-chathead-identity className={cn("flex min-w-0 items-center gap-2", phone ? "flex-1" : "col-start-2 justify-center-safe", simpleHead && phone && "justify-center")} style={headerNoDragStyle}>{headTabs && <HeaderThreadTabs bot={bot} />}
          {simpleHead ? (
            <ChatHeadPill
              bot={bot} switcher={!inForkPanel} menu={simpleDesktop} memoryAlert={memoryAlert}
              avatar={{ state: stateForBot({ ...bot, messages }), motion: headerMotion, motionKey: mascotMotion?.nonce ?? 0, animated: headerAnimated }}
              privacy={privateChat ? { kind: "private" } : ownHelper ? { kind: "ownHelper" } : sharedChat && team ? { kind: "shared", team: team.name, onlyPeopleAdded: bot.onlyPeopleAdded, department: sharedDepartmentName(bot), plusPeople: bot.departmentPlusPeople, sharedWith: currentTask?.sharedWith?.name } : null}
              onToggle={() => { const open = !state.settingsOpen; dispatch({ type: "toggleSettings", open, section: open && memoryAlert ? "memory" : undefined }); }}
            />
          ) : advanced ? (
            <div data-chathead-pill className={cn(CHATHEAD_PILL, "pr-1")}>
              <button
                type="button"
                onClick={() => dispatch({ type: "toggleSettings", open: true, section: memoryAlert ? "memory" : undefined })}
                className="flex shrink-0 items-center justify-center rounded-full"
                title={t("chat.openProfile")}
                aria-label={t("chat.openProfileAria", { name: bot.name })}
              >
                <BotAvatar
                  bot={bot}
                  state={stateForBot({ ...bot, messages })}
                  size={24}
                  motion={headerMotion}
                  motionKey={mascotMotion?.nonce ?? 0}
                  animated={headerAnimated}
                />
              </button>
              <RenameTitle
                value={bot.name}
                onCommit={(name) => {
                  if (window.ogb?.remoteClient?.active) {
                    void api(`/api/bots/${bot.id}/profile`, { method: "PATCH", body: JSON.stringify({ name }) })
                      .then(({ bot: updated }) => dispatch({ type: "botPatched", bot: updated }))
                      .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
                  } else {
                    dispatch({ type: "updateBot", botId: bot.id, patch: { name } });
                  }
                }}
                onActivate={() => dispatch({ type: "toggleSettings", open: true, section: memoryAlert ? "memory" : undefined })}
                showEditButton editable
                className="truncate text-[14px] font-semibold text-ink"
                editButtonClassName="size-6 rounded-full"
                inputClassName="max-w-[220px] rounded-full bg-inset px-2 py-0.5 text-[14px] font-semibold"
              />
              {memoryAlert && <MemoryLimitMark label={memoryAlert} onOpen={() => dispatch({ type: "toggleSettings", open: true, section: "memory" })} />}{chiefOfStaffBadge(bot)}
            </div>
          ) : (
            <button
              type="button"
              data-chathead-pill data-tour="bot-pill"
              onClick={() => dispatch({ type: "toggleSettings", open: true, section: memoryAlert ? "memory" : undefined })}
              title={memoryAlert ?? t("chat.openProfile")}
              aria-label={[t("chat.openProfileAria", { name: bot.name }), memoryAlert].filter(Boolean).join(", ")}
              className={cn("group flex h-9 min-w-0 items-center gap-2.5 rounded-full py-0.5 pl-2 pr-3.5 text-ink", ELEVATED_FLOAT, ELEVATED_HOVER)}
            >
              <BotAvatar bot={bot} state={stateForBot({ ...bot, messages })} size={24}
                motion={headerMotion} motionKey={mascotMotion?.nonce ?? 0} animated={headerAnimated} />
              <span className="min-w-0 truncate text-[14px] font-medium text-ink">{bot.name}</span>
              {memoryAlert && <MemoryLimitMark label={memoryAlert} />}{chiefOfStaffBadge(bot)}
              <ChevronRight size={14} aria-hidden="true" className="-ml-2.5 w-0 shrink-0 text-ink-secondary opacity-0 transition-[width,margin,opacity] duration-150 group-hover:ml-0 group-hover:w-3.5 group-hover:opacity-100 group-focus-visible:ml-0 group-focus-visible:w-3.5 group-focus-visible:opacity-100" />
            </button>
          )}
          {!phone && !simpleHead && <ChatHeadRole bot={bot} />}<span role="status" className="sr-only" data-chathead-status>{[bot.busy ? t("sidebar.preview.working") : "", memoryAlert].filter(Boolean).join(" ")}</span>{!simpleHead && privateChat && <TeamPrivateHeader />}{!simpleHead && ownHelper && <TeamOwnHelperHeader />}{!simpleHead && sharedChat && team && <TeamSharedHeader team={team} onlyPeopleAdded={bot.onlyPeopleAdded} department={sharedDepartmentName(bot)} plusPeople={bot.departmentPlusPeople} sharedWith={currentTask?.sharedWith?.name} />}
          {!simpleHead && !bot.busy && bot.waitingForTeammates && <span className="truncate text-[12px] text-ink-secondary" role="status">{t("chat.teammatesWorking")}</span>}
          {(advanced || remoteClient) && awayFromMainThread(profile, showThreads) && (
            <button
              type="button"
              data-chathead-back
              onClick={() => openBot(dispatch, profile, false)}
              className="shrink-0 whitespace-nowrap rounded-full bg-raised px-2.5 py-0.5 text-[12px] font-medium text-ink-secondary hover:bg-raised-hover hover:text-ink"
            >
              {t("chat.backToMainThread")}
            </button>
          )}
        </div>
        <div
          data-chathead-controls
          className={cn("flex shrink-0 items-center gap-2", !phone && "col-start-3 justify-self-end")}
        >{sharedChat && <ThreadPresenceFaces threadId={bot.threadId} />}
          {!simpleHead && (bot.busy || bot.waitingForTeammates) && (
            <button
              onClick={() => dispatch({ type: "interrupt", botId: bot.id, threadId: bot.threadId })}
              className={cn(
                "flex h-9 items-center gap-1.5 rounded-full border border-hairline/40 bg-raised/60 px-3 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink",
                COMPACT_BUBBLE,
              )}
              title={t("chat.stopTurn")}
            >
              <Square size={12} className="fill-current" />
              <span className="@max-4xl/chathead:hidden">{t("chat.stop")}</span>
            </button>
          )}
          <ThreadContextWarning bot={bot} messages={messages} />
          {phone && <UsageAlert engine={bot.modelSelection?.instanceId} />}
          {/* Simple mode keeps the model here and moves only ⋯ into the bot panel; Advanced shows it under the composer's field. */}
          {!phone && (!advanced || canWrite === false) && (isPlaceId(bot.id) ? <PlacedModelPill bot={bot} /> : <ModelPicker key={bot.threadId} bot={bot} threadId={bot.threadId} folded={state.settingsOpen || state.computerOpen} plain={simpleDesktop} />)}
          {simpleDesktop && <WatchScreenButton botId={bot.id} messages={messages} liveTools={liveTools} place={place} idle={computerButton} />}
          <LiveCallChip currentBotId={bot.id} onOpen={(botId, threadId) => openThread(dispatch, { botId, threadId }, store.state(), showThreads)} />{!phoneMenu && !simpleDesktop && <WatchScreenButton botId={bot.id} messages={messages} liveTools={liveTools} place={place} />}
          <PinnedMessagesMenu
            pins={pinnedPreview(messages, bot.pinnedMessageId, bot.name)}
            triggerClassName={cn(ELEVATED_FLOAT, ELEVATED_HOVER)}
            onJump={(messageId) => dispatch({ type: "focusMessage", threadId: bot.threadId, messageId })}
            onUnpin={remoteClient ? undefined : () => dispatch({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { pinnedMessageId: "" } })}
          />
          {!simpleDesktop && computerButton}
          {!isPlaceId(bot.id) && <HeaderShare bot={bot} />}{!inForkPanel && <NewThreadHeaderButton botId={bot.id} />}{isPlaceId(bot.id) ? null : phoneMenu ? <ChatMoreMenu bot={bot} phoneHeader /> : (advanced || remoteClient) && <ChatHeaderMenu key={`menu:${bot.threadId}`} bot={bot} />}
        </div>
        </div>
      </div>

      {(advanced || remoteClient) && <BotActivityPicker bot={bot} />}{privateChat && team && <TeamPrivateFirstLine key={team.id} team={team} />}
      {routineExecution && <div className="mx-5 mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[12px] text-ink-secondary">
        <span className="min-w-0 flex-1 truncate">{t("routines.executionDetails", { name: routineExecution.routineName })}</span>
        {canOpenResults && resultsThreadId && <button type="button" onClick={() => openThread(dispatch, { botId: bot.id, threadId: resultsThreadId }, store.state(), showThreads)} className="rounded px-2 py-1 text-accent hover:bg-raised">{t("routines.results.back")}</button>}
        <button type="button" onClick={() => dispatch({ type: "showRoutines", section: "logs", routineId: routineExecution.routineId, botId: bot.id })} className="rounded px-2 py-1 hover:bg-raised hover:text-ink">{t("routines.logs")}</button>
      </div>}
      {findOpen && <ChatFindBar threadId={bot.threadId} inForkPanel={inForkPanel} onClose={() => setFindOpen(false)} />}

      <ChatErrorBanner message={state.error} onDismiss={() => dispatch({ type: "error", message: null })} />
      <ChatNotice notice={state.notice} />
      <UnreadContextOverlay messages={chatMessages} windowedMessages={windowedMessages} unreadMessageId={unreadDivider.messageId} scrollRef={scrollRef} visitKey={`${bot.id}:${bot.threadId}:${openedAt}`} onJump={(messageId) => dispatch({ type: "focusMessage", threadId: bot.threadId, messageId })} />
      <PinnedSignInSlot cards={pinnedSignIns} />
      {advanced && <ThreadGoals key={bot.threadId} thread={bot} botId={bot.id} canSwitchVersion={canWrite === true} inForkPanel={inForkPanel} />}
      </GlassBar>

      <div
        ref={scrollRef}
        className="glass-scroller h-full overflow-x-hidden overflow-y-auto overscroll-y-contain px-4 [overflow-anchor:none] [scrollbar-width:none]" data-top-fade={simpleHead && !headTabs ? "" : undefined}
        {...composerDock.cut({ scrollPaddingBottom: composerDock.pad })}
        {...scrollHandlers}
      >
        <div
          ref={transcriptRef}
          // Simple mode spaces groups 20px apart, Advanced 12px.
          data-simple-rows={advanced ? undefined : ""}
          className="glass-scroller-content chat-column relative flex w-full flex-col gap-3 data-[simple-rows]:gap-5"
          style={{ paddingBottom: welcome ? undefined : composerDock.pad }}
          role="log"
          // off: a polite log re-reads every tick and chip while the bot works; TranscriptAnnouncer speaks once when
          // done.
          aria-live="off"
          aria-label={t("chat.conversationWith", { name: bot.name })}
        >
          {olderPending ? (
            <div className="flex items-center justify-center gap-2 py-3 text-xs text-ink-tertiary">
              <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-accent border-t-transparent" />
              <span>{t("chat.loadingEarlier")}</span>
            </div>
          ) : hiddenCount > 0 || bot.hasMore ? (
            <div ref={topSentinelRef} className="h-2 w-full pointer-events-none" aria-hidden="true" />
          ) : null}
          {!welcome && windowedMessages.length === 0 && !bot.busy && <EmptyChat bot={bot} />}
          <ChatRowsContext.Provider value={rows}><TeamMemorySavesContext value={savesToTeamMemory(bot, Boolean(team))}><LiveToolsContext value={liveTools}><ChatBusyContext value={busy}><PagePaneContext value={pagePane}><TranscriptImageQueueProvider threadId={bot.threadId} messages={chatMessages}>
            <MessagesList
              messages={welcome ? NO_ROWS : windowedMessages} drawFrom={drawFrom}
              transcript={messages}
              pinnedSignInIds={pinnedSignInIds}
              lookups={lookups}
              place={place}
              pinnedMessageId={bot.pinnedMessageId}
              today={localDay(Date.now())}
              editingId={editingId}
              lastBotTextId={lastBotTextId}
              emergingId={popping}
              canRetryLast={!bot.busy && Boolean(lastUserMessage) && sharedRun.mayAct(lastUserMessage?.sender)}
              engine={state.instances.find((i) => i.instanceId === bot.modelSelection.instanceId)}
              unreadDividerId={unreadDivider.messageId}
              unreadDividerFading={unreadDivider.fading}
              onStartEdit={startEdit}
              onCancelEdit={cancelEdit}
              onSubmitEdit={submitEdit}
              onRegenerate={regenerate}
              onReply={selectReply}
            />
          </TranscriptImageQueueProvider></PagePaneContext></ChatBusyContext></LiveToolsContext></TeamMemorySavesContext></ChatRowsContext.Provider>
          {stopNoticeDue(messages, stoppedAt, busy) && <CancelledTurnRow name={PERSON_STOPPED_TURN_NAME} />}
          {laterCount > 0 && (
            <div className="flex justify-center">
              <button
                onClick={showLater}
                className="ui-pill"
              >
                {t("chat.showLater", { count: laterCount })}
              </button>
            </div>
          )}
          {computerStarting && (
            <div className="flex justify-start">
              <div className="ui-pill">
                <WorkingDots size={3.5} />
                {computerStarting}
              </div>
            </div>
          )}
          <TurnPresence
            avatar={
              <BotAvatar
                bot={bot}
                state={toolInFlight ? "working" : "thinking"}
                size={advanced ? 36 : 28}
                forward={false}
                lookAround={1}
                trackPointer={false}
              />
            }
            simple={!advanced}
            className={cn(!advanced && presenceUnderBubble && SIMPLE_STACKED)}
            label={teammatesWorking ? t("chat.teammatesWorking") : sharedRun.label}
            visible={presenceVisible} threadId={bot.threadId}
            {...now}
            phrases={teammatesWorking ? undefined : now.phrases}
            seed={`${bot.id}:${bot.threadId ?? ""}:${busySince ?? ""}`}
            answering={popping !== null}
            since={busySince} reserve={windowedMessages.length > 0}
          />{presenceVisible && sharedRun.line}{isNewChatThread(bot.threadId) && <NewChatUnsent botId={bot.id} />}
        </div>
      </div>

      <TranscriptAnnouncer threadKey={transcriptKey} snapshot={announcement} />
      <div ref={setPagePane} data-page-pane-slot className="contents" style={{ "--page-pane-bottom": `${composerDock.box}px` } as CSSProperties} />

      <div ref={composerDockRef} data-chat-welcome={welcome ? "" : undefined} className={welcome ? WELCOME_DOCK : "pointer-events-none absolute inset-x-0 bottom-0 z-[2] chat-column-dock"}>{welcome && <ChatWelcomeHead bot={bot} />}
      {skillBurger && <SkillBurgerSlot botId={bot.id} threadId={bot.threadId} busy={Boolean(bot.busy)} canWrite={mayWrite} messages={messages} liveTools={liveTools} transcriptKey={transcriptKey} />}
      {showJumpToLatest && <div className="relative"><JumpToLatestButton onClick={jumpToLatest} className="pointer-events-auto bottom-2" /></div>}
      {atLatest && <BotExchangeLine />}<UpgradeCardSlot bot={bot} messages={messages} show={atLatest} />
      <LiveCallBar bot={bot} /><CallOverlay bot={bot} />
      {canWrite === false ? (
        <NewConversationInstead bot={bot} onNew={() => dispatch({ type: "newTask", botId: bot.id })} />
      ) : (
      <Composer
        key={bot.threadId}
        bot={profile} welcome={welcome}
        replyTo={replyTo}
        onClearReply={clearReply}
        onConsumeReply={consumeReply}
        onRestoreReply={restoreReply}
        onEditLast={lastTypedMessage && !lastTypedMessageHasAttachments && !bot.busy && !lastTypedMessage.id.startsWith("optimistic-")
          ? () => setEditingId(lastTypedMessage.id)
          : undefined}
      />
      )}
      {canWrite !== false && (
      <CitationSelectionToolbar
        key={`${bot.id}:${bot.threadId}`}
        viewportRef={scrollRef}
        onAdd={(citation, send) => addCitationToDraft(`bot:${citation.source.ownerId}:${citation.source.threadId}`, citation, send)}
      />
      )}{welcome && <ChatWelcomeStarters bot={bot} place={place} />}
      </div>
      </GlassScrollFrame>

    </main>
    </ThreadLinkContext>
  );
});
