import { AnswerWorkflow, type AnswerAction } from "./workflows/AnswerWorkflow";
import { memo, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useAdvancedMode } from "@/lib/interface-mode";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { ThreadLinkContext } from "@/components/ThreadLinkMenu";
import { useShowThreads } from "@/lib/thread-preferences";
import { AppWindow, Monitor, RotateCcw, Square } from "lucide-react";
import { WebhookBubble } from "./WebhookBubble";
import { Comparison } from "./comparison/Comparison";
import { WorkingDots } from "@/components/WorkingIndicator";
import { ChatBusyContext, CopyButton, MESSAGE_ROW, MessageActions, messageActionClass, ReplyAction } from "@/components/MessageActions";
import { SendStatus } from "./SendStatus";
import { ReactAction, ReactionChips } from "@/components/Reactions";
import { ChangeAlerts } from "./routines/ChangeAlerts"; import { QuickActionsInMenuContext, shareWorkItems, replyAndCopy, useBotMessageMenu, userMessageMenu } from "@/components/message-menu";
import { forkMessageItem, ForkLinks, useForkedMessages } from "@/components/ForkMessage";
import { VersionSwitch } from "@/components/VersionSwitch";
import { savesToTeamMemory, TEAM_MEMORY_ITEM, TeamMemorySavesContext } from "@/components/conversation-share/conversation-share";
import { useSpeech } from "@/lib/tts/useSpeech";
import { localSystemVoiceActive } from "@/lib/local-voice";
import { computerStartLine, useScreensWhile } from "@/lib/computer-start";
import { rememberComputerPanelOpen } from "@/lib/computer-panel-focus";
import { useCaptionChrome } from "@/components/DesktopCapabilities";
import { api, currentTaskBot, formatTime, openThread, visibleMessages, type Bot, type InstanceInfo, type Message, awayFromMainThread, openBot } from "@/state/store";
import { failedTurnCause } from "@/lib/failed-turn";
import { ErrorRow, FailedTurnRow } from "./FailedTurnRow";
import { isPureLeakedSystemHarnessMessage, stripLeakedSystemHarnessMessages } from "../../shared/system-message-guard.ts"; import { splitChangeList } from "../../shared/check-work.ts";
import { ConversationalReply, QuickModelNote, isConversational, useReplySegments, useThreadOpenedAt } from "./ConversationalReply"; import { RetryAdvanced } from "./RetryAdvanced";
import { isCancelledTranscriptRow, PERSON_STOPPED_TURN_NAME } from "../../shared/client-cancel";
import { stopNoticeDue, useStoppedAt } from "@/lib/stop-turn";
import { BotAvatar } from "./Avatar";
import { TurnPresence } from "./TurnPresence";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { stateForBot } from "@/lib/mascot";
import { flatPreview, peerLine, peerPreview, peerRequest } from "@/lib/peer-message"; import { PeerCompactRow, PeerLabel, PeerMessagesContext, PeerOpenedActions } from "./PeerExchange"; import { earlierAnswers, fixLines } from "@/lib/check-rounds";
import { lastRequests } from "@/lib/automation-note"; import { useRunAgain, type RedoStep } from "@/lib/run-again"; import { automationNoteRow } from "./AutomationNoteRow"; import { teammateNamed } from "./RoomClusterLabel";
import { regenerateTarget, showWorkingDots } from "@/lib/turn-tail";
import { lastNonReceipt } from "@/lib/receipts";
import { useTurnLive } from "@/state/turn-status"; import { isLiveReply, StreamingReplyContext, streamedReply, useHasLiveReply, useLiveRow, useLiveTranscriptLayout } from "@/state/live-reply"; import { useTurnNow } from "./NowCard"; import { RoutineExecutionBanner } from "./RoutineExecutionBanner";
import { laterBotText } from "@/lib/steer-caption"; import { SteerNote } from "./SteerNote";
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
import { UsageAlert } from "./EngineUsage";
import { ChatFindBar } from "./ChatFindBar";
import { ReplyQuote } from "./ReplyQuote";
import { ConnectorCard } from "./ConnectorCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { SignInRequestCard } from "./SignInRequestCard";
import { isPinnedSignIn, NO_PINNED_SIGN_INS, PinnedSignInSlot } from "./PinnedSignInSlot";
import { ActivityChip, ChatRowsContext, useChatRows, type ChatRows } from "./ChatRows"; import { useMotionBeat } from "./mascot-beat"; import { PlanRetryContext, usePlanRetry } from "./TaskPlanCard"; import { isPlanStep } from "@/lib/task-plan";
import { AutomationCaption, RoutineRunRow } from "./RoutineRunCard"; import { InboxAnswers, InboxCaption, RelayLabel, SharedLine } from "./InboxLine"; import { InboxCardSlot, InboxFoot, SignInUnlessAsked } from "./inbox/InboxCard"; import { withoutWorkNews } from "./inbox/waiting";
import { CallRecordRow } from "./CallRecordRow";
import { AttachedFilesCard, AttachmentGallery, collectMessageFiles, replyAttachmentGroup, splitMessageAttachments } from "./AttachmentGallery"; import { pickPictures } from "./browser/annotation-target";
import { ScreenFrame } from "./ScreenFrame";
import { CompactionChip, DigestChip } from "./DigestChip";
import { ChatHeadRole, chiefOfStaffBadge } from "./BotRole"; import { MemoryLimitMark, useMemoryLimitLabel } from "./MemoryLimitMark";
import { BotActivityPicker } from "./TaskPicker"; import { ChatHeadPill, type HeadAvatar } from "./ChatHeadPill"; import { HeaderShare } from "./bot-access/HeaderShare"; import { isPlaceId } from "@/lib/place-chat"; import { PlacedModelPill } from "./PlacedBotMenu"; import { ThreadPresenceFaces } from "./TeamPresence"; import { useStoreRef } from "@/state/store-ref"; import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select"; import { sameDrawnBots } from "@/lib/drawn-bots"; import { ChatActivityControls, chatActivityMessages, useChatActivity } from "./ChatActivity"; import { useSubagentsFor } from "@/lib/subagent-rows";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated"; import { NewThreadHeaderButton } from "./NewThreadHeaderButton"; import { HeaderThreadTabs, useThreadTabsShown } from "./HeaderThreadTabs";
import { ResultSuggestion } from "./CloudSuggestion"; import { ModelPicker } from "./ModelPicker"; import { UpgradeCardSlot } from "./UpgradeCard"; import { CloudSignInLine } from "./CloudSignInLine"; import { NoAiLine } from "./NoAiLine";
import { useHeaderFade } from "@/lib/use-header-fade"; import { ChatHeaderMenu, ChatMoreMenu } from "./ChatMoreMenu"; import { sharedDepartmentName, TeamOwnHelperHeader, TeamPrivateFirstLine, TeamPrivateHeader, TeamSharedHeader } from "./TeamPrivateChatsLine"; import { ownChatStarted } from "@/state/team-chats"; import { teamsBot } from "@/state/team-side"; import { isNewChatThread } from "@/state/new-chat"; import { NewChatUnsent } from "./NewChatUnsent";
import { useChatFindRequests, useChatFindShortcut } from "@/lib/chat-find";
import { CitationSelectionToolbar, SentCitations } from "./CitationUI";
import { ProgressVoice } from "./ProgressVoice";
import { turnMilestones } from "@/lib/turn-milestones";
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
import { NewMessagesDivider } from "./NewMessagesDivider"; import { withModelSwitch } from "./ModelSwitchRow"; import { modelSwitchesByStart } from "@/lib/model-switch";
import { unreadMessageIds } from "@/lib/unread-divider"; import { UnreadContextOverlay } from "./UnreadContextOverlay";
import { addCitationToDraft, appendComposerDraft, useReplyDraft } from "@/lib/drafts";
import { botLineText, localDay, transcriptLookups, type TranscriptLookups } from "@/lib/transcript-derivations"; import { DaySeparator } from "./DaySeparator"; import { MediaRow } from "./MediaCard"; import { workingFileStrips } from "@/lib/media-card"; import { TranscriptImageQueueProvider } from "./TranscriptImageQueue";
import { splitTranscriptCitations, type CitationAttachment } from "@/lib/citations";
import { useTeamShell } from "@/lib/team-shell"; import { useOnline } from "@/lib/use-online"; import { TeamChatHeader } from "./team/TeamChatHeader"; import { TeamGreeting } from "./team/TeamGreeting"; import { BotPaused } from "./team/BotPaused"; import { TeamLimit } from "./team/TeamLimit"; import { useTeamLimit } from "@/lib/team-limit"; import { isBotHeld } from "@/lib/bot-pause"; import { botSpeaker, Said, saidLines, voiceOf } from "./team/Said"; import { EmptyChat } from "./ChatEmptyState"; import { ChatWelcomeHead, ChatWelcomeStarters, NO_ROWS, useChatWelcome, WELCOME_DOCK } from "./ChatWelcome";
import { PinnedMessagesMenu, pinnedPreview } from "./PinnedMessagesMenu";
import { highlightCitationSource } from "@/lib/citations-dom";
import { useCanWriteIn, useSpeakerViewer } from "@/lib/cloud-guest";
import { formattedReplyWidth, isFormattedReply, splitReplyBlocks } from "@/lib/formatted-reply";
import { otherSpeaker } from "@/lib/own-profile"; import { useSharedRun } from "./SharedQueueLine";
import { latestFailure, latestReply, type TranscriptSnapshot } from "@/lib/transcript-announcer"; import { transcriptRowKeys } from "@/lib/transcript-row-keys";
import { pendingApprovals } from "./PendingApproval";
import { TranscriptAnnouncer } from "./TranscriptAnnouncer";
import { JumpToLatestButton } from "./JumpToLatestButton";
import { BOT_BUBBLE_FINISH, bubbleGroup, isBotTextRow, joinedCorners, needsStamp, quietRow, chatTailAnchor, settledSkillCard, simpleRowLayout, SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, SIMPLE_BUBBLE_TEXT, SIMPLE_STACKED, SIMPLE_USER_BUBBLE, TEAM_STACKED, type BubbleJoin } from "./chat-bubble";
import { ThreadGoals } from "./ThreadGoals";
const USER_COLLAPSE_CHARS = 600;
const USER_COLLAPSE_LINES = 8;

export { ErrorRow, FailedTurnRow, MessageBoundary };
const Bubble = memo(function Bubble({
  message: row,
  emerging = false,
  eagerAttachments = false,
  joinAbove = false,
  joinBelow = false,
  timeBelow = false,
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
  forked = false, earlierRound, fixListOpen, fileGroup, steerContinued = false,
}: {
  message: Message;
  /** A conversation was forked from this message. */
  forked?: boolean; /** Check before done sent this answer back for fixing in this round: it shows as one line until opened. */ earlierRound?: number; /** Set on a line of that fix, whose list of changes is hidden: whether an earlier line left the list open. */ fixListOpen?: boolean; /** The files-only lines this one draws as one card, itself first. */ fileGroup?: readonly Message[]; steerContinued?: boolean;
  emerging?: boolean;
  eagerAttachments?: boolean;
  /** Simple mode: this bubble meets the one above (or below) in its sender's group. */
  joinAbove?: boolean;
  joinBelow?: boolean;
  timeBelow?: boolean;
  /** Simple mode: how long the turn this answer ends took, for its tooltip. */
  workedFor?: number;
  editing: boolean;
  pinned: boolean;
  versions?: readonly Message[];
  onStartEdit?: (messageId: string) => void;
  onCancelEdit: () => void;
  onSubmitEdit: (messageId: string, text: string) => void;
  onRegenerate?: () => void;
  replyTarget?: Message;
  onReply?: (message: Message) => void;
}) {
  const { botId, threadId, botName, voiceId, tts, localVoice, playbackRate, bots, mentionPeers, mentionPerson, focus, dispatch, onBranch, bubbleStyle, conversational, simple, canReact, openedAt, speakerViewer, phone, team, privateChat, shell } = useChatRows();
  const message = useLiveRow(threadId, row);
  const forkAction = !phone && !shell && message.kind === "text" && !message.id.startsWith("optimistic-")
    ? [{ ...forkMessageItem({ kind: "bot", ownerId: botId, threadId, messageId: message.id }, dispatch, false), disabledWhileBusy: true }] : [];
  const pinnable = window.ogb?.remoteClient?.active !== true && (pinned || !shell);
  const peer = peerLine(message) ?? peerRequest(message, botId);
  const user = message.role === "user" && !peer;
  const speaker = user ? otherSpeaker(message, speakerViewer ?? null) : null, mine = user && !(shell && speaker);
  const ownBubbleStyle = speaker ? undefined : bubbleStyle;
  // Only a message that arrives while the chat is open plays the entrance; decided once, so the server's copy of a send cannot replay it.
  const [expanded, setExpanded] = useState(false), [folded, setFolded] = useState(false), [entering] = useState(() => message.at >= openedAt);
  const focusedHere = focus?.messageId === message.id, focusedSearch = focusedHere && Boolean(focus.matchText);
  const [teaching, setTeaching] = useState<AnswerAction>();
  const [viewRaw, setViewRaw] = useState(false);
  const speech = useSpeech();
  const speaking = speech.messageId === message.id && speech.status !== "idle";
  const rawText = peer ? peer.body : botLineText(message);
  const cleanText = user ? rawText : stripLeakedSystemHarnessMessages(rawText), text = fixListOpen === undefined ? cleanText : splitChangeList(cleanText, fixListOpen).answer;
  const botMenu = useBotMessageMenu({
    text,
    botId, threadId,
    messageId: message.id,
    voiceId, playbackRate,
    tts,
    localVoice,
    canSpeak: message.kind === "text" && !peer && !shell, canWatch: message.kind === "text" && message.role === "bot" && !peer,
    viewRaw,
    onFinding: () => setTeaching("finding"), onRepeat: () => setTeaching("repeat"), onExplain: () => setTeaching("why"), onTeach: (!team || privateChat) && onReply && canReact && !user && !peer && !isLiveReply(message) && message.kind === "text" && message.role === "bot" ? () => setTeaching("teach") : undefined,
    onToggleRaw: () => setViewRaw((raw) => !raw),
    onRegenerate, reply: user || shell ? undefined : { author: peer?.name ?? message.from?.name ?? botName, at: message.at, text: fixListOpen === undefined ? stripLeakedSystemHarnessMessages(rawText, { preserveIndentation: true }) : splitChangeList(stripLeakedSystemHarnessMessages(rawText, { preserveIndentation: true }), fixListOpen, { preserveIndentation: true }).answer },
    pin: !pinnable ? undefined : {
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
  const fullTime = new Date(message.at).toLocaleString(intlLocale()), stampTitle = workedFor === undefined ? fullTime : `${workedLabel(workedFor)} · ${fullTime}`;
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
  const shareWork = shareWorkItems(Boolean(team), message.kind === "text" ? (user ? visibleText : text) : ""), quick = (words: string) => replyAndCopy(() => onReply?.(message), words).filter((item) => onReply || item.key !== "reply"), quickInMenu = use(QuickActionsInMenuContext) || simple;
  const attachmentsOnly = !webhookView && !replyTarget && !visibleText.trim() &&
    (user ? hasAttachments : generatedPaths.length + linkedFiles.length > 0);
  const collapsible = user && !webhookView && !expanded && (visibleText.length > USER_COLLAPSE_CHARS || visibleText.split("\n").length > USER_COLLAPSE_LINES);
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
  const draftId = `bot:${botId}:${threadId}`;
  if (!user && !peer && !shell && onReply && canReact && message.kind === "text" && !isLiveReply(message) && text.trim()) {
    botMenu.push({
      key: "result-page", label: t("result.page"), icon: <AppWindow size={17} />, idleOnly: true,
      onSelect: () => {
        onReply(message);
        appendComposerDraft(draftId, t("result.pageDraft"));
      },
    });
  }
  const botActions = !user && (
    <MessageActions side="bot" time={shell || !timeBelow ? formatTime(message.at) : undefined} forceOpen={viewRaw || speaking} menu={[...(quickInMenu ? quick(text) : []), ...botMenu, ...shareWork, ...forkAction]} contextItems={quickInMenu ? undefined : quick(text)}>
      {!quickInMenu && onReply && <ReplyAction onReply={() => onReply(message)} />}
      {canReact && !peer && <ReactAction threadId={threadId} message={message} />}
      {!quickInMenu && text && <CopyButton text={text} className={messageActionClass} />}
      {text && viewRaw && <RawToggleAction active onToggle={() => setViewRaw(false)} className={messageActionClass} />}
      {text && (speaking || (message.kind === "text" && !peer && speakReady(tts, voiceId, localVoice))) && <SpeakButton text={text} botId={botId} messageId={message.id} voiceId={voiceId} playbackRate={playbackRate} tts={tts} localVoice={localVoice} className={cn(messageActionClass, speaking && "text-accent")} />}
    </MessageActions>
  );

  return (
    <div {...{ [MESSAGE_ROW]: "" }} data-look={user ? "message-user" : "message-bot"} className={cn("group flex w-full flex-col has-[[data-shown=true]]:relative has-[[data-shown=true]]:z-20", user && entering && "animate-msg-in", mine ? "items-end" : "items-start", simple && join?.above && (shell ? TEAM_STACKED : SIMPLE_STACKED))}>
      {message.relay ? <RelayLabel message={message} /> : peer && <PeerLabel peer={peer} bots={bots} />}
      {speaker && !shell && <div className="mb-0.5 px-1 text-end text-[13px] [overflow-wrap:anywhere] font-semibold text-ink-secondary">{speaker}</div>}
      {routineView && <div data-routine-label className="mb-0.5 px-1 text-right text-[11px] [overflow-wrap:anywhere] text-ink-tertiary"><bdi dir="auto">{t("routines.kind.routine")} · {routineView.name}</bdi></div>}
      <div className={cn("relative flex w-full items-center gap-1.5 has-[[data-force-open]]:max-md:pb-9 has-[[data-force-open]]:touch:pb-9", mine ? "justify-end" : "justify-start")}>
        {user && (
          <MessageActions
            side={mine ? "user" : "bot"} className={mine ? undefined : "order-1"} time={shell ? formatTime(message.at) : undefined} contextItems={quickInMenu ? undefined : quick(visibleText)}
            menu={[
              ...(quickInMenu ? quick(visibleText) : []),
              ...(!team && mine && onReply && canReact && !webhookView && message.kind === "text" && visibleText.trim() ? [{
                key: "reuse-text", label: t("result.reuse"), icon: <RotateCcw size={17} />,
                onSelect: () => appendComposerDraft(draftId, visibleText),
              }] : []),
              ...userMessageMenu({
                messageId: message.id, save: botMenu.filter((item) => item.key === TEAM_MEMORY_ITEM),
                onEdit: onStartEdit && !speaker && message.kind === "text" && !webhookView && !hasAttachments && !message.id.startsWith("optimistic-")
                  ? () => onStartEdit(message.id) : undefined,
                pin: pinnable ? { pinned, onToggle: togglePin } : undefined,
              }),
              ...shareWork, ...forkAction,
            ]}
          >
            {!quickInMenu && onReply && <ReplyAction onReply={() => onReply(message)} />}
            {!quickInMenu && Boolean(visibleText.trim()) && <CopyButton text={visibleText} className={messageActionClass} />}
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
                  ? cn("whitespace-pre-wrap [overflow-wrap:anywhere] text-ink", simple ? shell && speaker ? SIMPLE_BOT_BUBBLE : SIMPLE_USER_BUBBLE : "bg-bubble-user px-4 py-2.5", ownBubbleStyle && "user-bubble-colored")
                  : formatted
                    ? cn(formattedReplyWidth(text), "px-1 text-ink")
                    : simple ? SIMPLE_BOT_BUBBLE : cn("bg-card px-4 py-2.5 text-ink", BOT_BUBBLE_FINISH),
            simple && join && !split && !attachmentsOnly && !tabled && joinedCorners(mine ? "end" : "start", join),
          )}
          style={user && !webhookView && !attachmentsOnly ? ownBubbleStyle : undefined}
          title={stampTitle}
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
            <WebhookBubble webhookView={webhookView} />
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
              {mine && visibleText.includes("| Stay | Check-in |") && <Comparison text={visibleText} draftId={onReply && canReact ? draftId : undefined} />}
              {cited && <SentCitations
                citations={cited.citations}
                onNavigate={async (citation: CitationAttachment) => {
                  if (citation.source.ownerType !== "bot" || !onBranch(citation.source.messageId)) return false;
                  dispatch({ type: "focusMessage", threadId, messageId: citation.source.messageId });
                  return highlightCitationSource(citation);
                }}
              />}
              {message.steered && (!shell || message.steerUnconfirmed) && (
                <SteerNote message={message} continued={steerContinued} />
              )}
              {(message.quickModel || message.taskRoute) && <QuickModelNote model={message.quickModel} route={message.taskRoute} />}{message.taskRoute && <RetryAdvanced botId={botId} threadId={threadId} message={message} />}
              <UserLineNote message={message} />
              {(collapsible || expanded) && (
                <button onClick={() => setExpanded(!expanded)} className="mt-1 text-[13px] text-ink-secondary hover:text-ink">
                  {t(expanded ? "chat.showLess" : "chat.showFull")}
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
              {!peer && !viewRaw && !isLiveReply(message) && /stay|hotel|lodging/i.test(text) && <Comparison text={text} draftId={onReply && canReact && !shell ? draftId : undefined} />}
              {split ? (
                <ConversationalReply simple={simple} join={join} segments={reply.segments} firstNew={reply.firstNew} citation={{ messageId: message.id, botId, threadId }}
                  renderSegment={(segment, start) => <ChatMarkdown text={segment} sourceStart={start} mentionPeers={mentionPeers} mentionPerson={mentionPerson} message={{ threadId, messageId: message.id }} delivered={group?.delivered} originals={group?.originals} />} />
              ) : tabled && blocks ? (
                <ReplyBlocks blocks={blocks} join={join} tray={botActions} after={gallery} citation={{ messageId: message.id, ownerType: "bot", ownerId: botId, threadId }}
                  render={(block, start) => <ChatMarkdown text={block} sourceStart={start} mentionPeers={mentionPeers} mentionPerson={mentionPerson} message={{ threadId, messageId: message.id }} delivered={group?.delivered} originals={group?.originals} />} />
              ) : viewRaw && text ? (
                <div data-citation-source={message.id} data-citation-owner-type="bot" data-citation-owner={botId} data-citation-thread={threadId}><RawMarkdownView text={text} /></div>
              ) : text ? (
                <div data-citation-source={message.id} data-citation-owner-type="bot" data-citation-owner={botId} data-citation-thread={threadId}><ChatMarkdown text={text} mentionPeers={mentionPeers} mentionPerson={mentionPerson} message={{ threadId, messageId: message.id }} delivered={group?.delivered} originals={group?.originals} /></div>
              ) : null}
              {!tabled && gallery}
            </MessageBoundary>
          )}
          {teaching && (!team || privateChat) && onReply && canReact && <AnswerWorkflow key={message.id+teaching} action={teaching} message={message} threadId={threadId} botId={botId} answer={text} onClose={()=>setTeaching(undefined)}/> }
        </div>
        {!tabled && botActions}
        {!timeBelow && (user || shell) && <span data-message-time-side
          className={cn(
            "select-none self-end pb-1 text-[12px] font-medium leading-4 tabular-nums whitespace-nowrap text-ink-tertiary opacity-0 transition-opacity motion-reduce:transition-none group-hover:opacity-100 touch:hidden",
            shell && "pb-2.5 text-[13px] font-normal leading-5 group-has-[:focus-visible]:opacity-100", mine ? "order-first me-2" : "order-2 ms-2",
          )}
        >
          {formatTime(message.at)}
        </span>}
      </div>
      {user && message.id.startsWith("optimistic-") && <SendStatus message={message} />}
      {Boolean(message.reactions?.length) && <ReactionChips threadId={threadId} message={message} bots={bots} align={mine ? "end" : "start"} canReact={canReact} />}
      {timeBelow && <span data-message-time title={stampTitle} className="mt-0.5 px-1 text-[12px] font-medium leading-4 tabular-nums whitespace-nowrap text-ink-tertiary">{formatTime(message.at)}</span>}
      {peer && expanded && peerLong && <PeerOpenedActions peer={peer} bots={bots} botId={botId} botName={botName} onFold={() => { setExpanded(false); setFolded(true); }} />}{earlierRound !== undefined && expanded && <button type="button" onClick={() => setExpanded(false)} className="mt-1 pl-0.5 text-[13px] text-ink-secondary hover:text-ink">{t("chat.showLess")}</button>}
      {forked && <ForkLinks kind="bot" ownerId={botId} threadId={threadId} messageId={message.id} phone={phone} />}
      {forks.length > 1 && <VersionSwitch versions={forks} index={versionIndex} onSwitch={switchTo} />}
    </div>
  );
});

const MessagesList = memo(function MessagesList({
  messages: saved, drawFrom, named,
  transcript,
  pinnedSignInIds = NO_PINNED_SIGN_INS,
  lookups,
  place,
  pinnedMessageId,
  today,
  editingId,
  lastBotTextId,
  emergingId,
  canRetryLast, redo,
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
  drawFrom?: string; /** Several people talk here, so every line but the reader's own says whose it is. */ named: boolean;
  transcript: Message[];
  pinnedSignInIds?: ReadonlySet<string>;
  lookups: TranscriptLookups;
  place: EffectivePlace;
  pinnedMessageId?: string;
  today: number;
  editingId: string | null;
  lastBotTextId: string | undefined;
  emergingId?: string | null;
  canRetryLast: boolean; redo: RedoStep | undefined;
  engine: InstanceInfo | undefined;
  unreadDividerId: string | null;
  unreadDividerFading: boolean;
  onStartEdit?: (id: string) => void;
  onCancelEdit: () => void;
  onSubmitEdit: (id: string, text: string) => void;
  onRegenerate: () => void;
  onReply?: (message: Message) => void;
}) {
  const { botId, threadId, botName, botColor, bots, hasMore, focus, showToolCalls, locale, dispatch, canReact, simple = false, shell, speakerViewer = null } = useChatRows(), busy = use(ChatBusyContext);
  const messages = useLiveTranscriptLayout(threadId, saved, transcript), forked = useForkedMessages("bot", botId, threadId), subagentsFor = useSubagentsFor(transcript);
  // A finished turn keeps the bot's progress lines and folds only its tool steps under "Worked for", in both modes.
  const items = useMemo(() => groupTranscript(messages), [messages, locale]), earlier = useMemo(() => earlierAnswers(messages), [messages]), fixes = useMemo(() => fixLines(messages), [messages]);
  const drawnFrom = useMemo(() => drawFrom ? Math.max(0, itemIndexOf(items, drawFrom)) : 0, [items, drawFrom]);
  const newestMessageId = messages.at(-1)?.id, rowKeys = useMemo(() => transcriptRowKeys(messages), [messages]), strips = useMemo(() => workingFileStrips(messages), [messages]), modelSwitches = useMemo(() => modelSwitchesByStart(messages), [messages]);
  let newestUserMessageId: string | undefined;
  for (let i = messages.length - 1; i >= 0 && !newestUserMessageId; i--) {
    if (messages[i]!.role === "user") newestUserMessageId = messages[i]!.id;
  }
  const latestFrom = newestUserMessageId ? itemIndexOf(items, newestUserMessageId) : -1;
  const focusedId = focus && !focus.consumed ? focus.messageId : null;
  const unreadIds = useMemo(() => unreadMessageIds(messages, unreadDividerId), [messages, unreadDividerId]);
  let dividerPlaced = false; const said = saidLines(named), self = botSpeaker(bots.find((one) => one.id === botId), { botId, name: botName, color: botColor });
  const rowLayout = useMemo(() => simpleRowLayout(items, { botId, showToolCalls, unreadIds, speaker: shell ? (line) => otherSpeaker(line, speakerViewer) : undefined }), [items, unreadIds, showToolCalls, botId, shell, speakerViewer]), layout = simple ? rowLayout : null;
  const durations = useMemo(() => simple ? turnDurations(messages) : null, [messages, simple]), planRetry = usePlanRetry(transcript, canRetryLast ? lookups.retryableId : undefined, onRegenerate);
  const stepChip = useCallback((step: Message) => <div key={step.id} className="contents" data-mid={step.id}><ActivityChip message={step} place={place} subagents={subagentsFor(step)} /></div>, [place, subagentsFor]);
  const dividerAbove = (rows: readonly Message[]) => {
    if (!unreadIds || dividerPlaced || !rows.some((row) => unreadIds.has(row.id))) return null;
    dividerPlaced = true;
    return <NewMessagesDivider fading={unreadDividerFading} />;
  };
  return (
    <PeerMessagesContext value={transcript}><PlanRetryContext value={planRetry.value}>
      {items.map((item, i) => {
        const previous = items[i - 1];
        const prev = previous && (previous.kind === "message" ? previous.message : previous.messages.at(-1));
        const first = item.kind === "message" ? item.message : item.messages[0];
        const newDay = needsStamp(prev, first, simple);
        const divider = withModelSwitch(modelSwitches.get(first.id), dividerAbove(item.kind === "message" ? [item.message] : item.messages));
        if (i < drawnFrom) return null;
        if (item.kind === "turn" || item.kind === "run") {
          if (!showToolCalls) return divider && <div key={item.id} className="contents">{divider}</div>;
          const forceOpen = item.messages.some((step) => step.id === focusedId);
          return (
            <div key={item.id} className="contents" data-earlier={i < latestFrom ? "" : undefined}>
              {newDay && <DaySeparator at={first.at} today={today} simple={simple} />}
              {divider}
              {said(self, newDay || Boolean(divider), item.kind === "turn"
                ? <TurnNarrationRun label={item.label} title={t("chat.run.showSteps")} forceOpen={forceOpen} steps={item.messages} step={stepChip} />
                : <ActivityRun messages={item.messages} forceOpen={forceOpen}>{item.messages.map(stepChip)}</ActivityRun>)}
            </div>
          );
        }
        const m = item.kind === "files" ? item.messages[0]! : item.message;
        const row = (() => {
          if (isCancelledTranscriptRow(m)) { if (planRetry.stopped.has(m.id)) return null;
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
              return !showToolCalls && settledSkillCard(m) ? null : optionsCardRow({ message: m, transcript, botId, botName, botColor: bots.find((one) => one.id === m.inbox?.from.botId)?.color ?? botColor, threadId, asker: bots.find((one) => one.id === (m.inbox?.from.botId ?? botId)) });
            case "widget":
            case "app":
              return <RichMessageRow botId={botId} botName={botName} threadId={threadId} message={m} />;
            case "routine.run":
              return <RoutineRunRow message={m} botId={botId} />;
            case "call":
              return m.call ? <CallRecordRow message={m} transcript={transcript} botName={botName} threadId={threadId} busy={busy} hasMore={hasMore} /> : null;
            case "activity": {
              if (m.dataResult) return <DataResultChip message={m} />;
              if (isStatusActivity(m)) return <StatusActivityRow message={m} />;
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
              if (!showToolCalls && !m.comm && !m.threadRef && !m.relay && !m.handoffRefused && !m.checkBack && !m.appFollow && !m.dataResult && !isPlanStep(m)) return null;
              return <ActivityChip message={m} place={place} subagents={subagentsFor(m)} />;
            }
            case "digest": case "subagent":
              return showToolCalls && m.kind === "digest" ? <DigestChip message={m} canPutBack={canReact} onRedo={canRetryLast && redo && m.turnId === redo.turnId ? redo.run : undefined} /> : null;
            case "compaction":
              return <CompactionChip message={m} onNewChat={m.id === lookups.newChatHintId && canReact ? () => dispatch({ type: "newTask", botId }) : undefined} />;
            case "screen":
              return <ScreenFrame threadId={threadId} message={m} />;
            default: {
              if (m.media) return <MediaRow message={m} strips={strips} threadId={threadId} />; if (m.publishedPage || m.template) return m.template ? <LazyTemplateChatCard message={m} botId={botId} threadId={threadId} /> : <PublishedPageCard message={m} />;
              const note = shell && m.inbox?.reason === "shared" ? <SharedLine message={m} /> : automationNoteRow(m, transcript);
              if (note) return note;
              const peer = peerLine(m) ?? peerRequest(m, botId);
              const user = m.role === "user" && !peer;
              if (!user && isPureLeakedSystemHarnessMessage(m.text) && !m.attachments?.length) return null;
              return teammateNamed(m, named ? m.from?.botId ?? botId : botId, bots, (
                <Bubble
                  message={m}
                  emerging={m.id === emergingId}
                  eagerAttachments={m.id === newestMessageId || m.id === newestUserMessageId}
                  joinAbove={layout?.joins[i]?.above}
                  joinBelow={layout?.joins[i]?.below}
                  timeBelow={!shell && rowLayout.timeBelow[i]}
                  workedFor={durations?.get(m.id)}
                  editing={editingId === m.id}
                  pinned={m.id === pinnedMessageId}
                  versions={lookups.editVersions(m)}
                  onStartEdit={onStartEdit}
                  onCancelEdit={onCancelEdit}
                  onSubmitEdit={onSubmitEdit}
                  onRegenerate={m.id === lastBotTextId && !m.automation && canRetryLast ? onRegenerate : undefined}
                  replyTarget={lookups.replyTarget(m)}
                  onReply={onReply} forked={forked.has(m.id)} earlierRound={earlier.get(m.id)} fixListOpen={fixes.get(m.id)} fileGroup={item.kind === "files" ? item.messages : undefined}
                  steerContinued={m.steered ? laterBotText(transcript, m.id) : false}
                />
              ));
            }
          }
        })();
        if (!row) return divider && <div key={rowKeys.get(m.id) ?? m.id} className="contents">{divider}</div>;
        return (
          <div key={rowKeys.get(m.id) ?? m.id} className="contents" data-mid={m.id} data-tuck={layout?.tucks[i] ? "" : undefined} data-earlier={i < latestFrom ? "" : undefined}>
            {newDay && <DaySeparator at={m.at} today={today} simple={simple} />}{shell && !hasMore && m.id === transcript[0]?.id && bubbleGroup(m, botId) === "user" && said(self, true, <TeamGreeting botId={botId} canAsk={canReact} />)}
            {divider}
            {said(voiceOf(m, { viewer: speakerViewer, bots, bot: { id: botId, name: botName } }), newDay || Boolean(divider), <>{m.automation && prev?.automation?.runId !== m.automation.runId && <AutomationCaption message={m} line={m.automation} botId={botId} />}{m.inbox && <InboxCaption message={m} botId={botId} />}
            <StreamingReplyContext value={isLiveReply(m)}>{row}</StreamingReplyContext>{m.role === "bot" && m.kind === "text" && <PublishedSiteCards message={m} />}{m.inbox?.answers && <InboxAnswers message={m} />}{m.inbox && <InboxCardSlot threadId={threadId} messageId={m.id} />}{m.setupOffer && !shell && <SetupOffer botId={botId} threadId={threadId} message={m} transcript={transcript} />}{m.savedSteps && <SavedStepsChip botId={botId} message={m} />}</>)}
            {!shell && !busy && m.id === newestMessageId && (m.automation || m.routineRun) && <ResultSuggestion key={m.id} message={m} botId={botId} />}
          </div>
        );
      })}
    </PlanRetryContext></PeerMessagesContext>
  );
});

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
  const shell = useTeamShell() && !inForkPanel, limit = useTeamLimit(), paused = shell && isBotHeld(state.config, bot.id), stopped = paused || limit !== null, simpleHead = !advanced && !remoteClient, headTabs = useThreadTabsShown() && !inForkPanel; useTabsFrameOnRoot(headTabs ? (simpleHead ? "simple" : "advanced") : undefined); const memoryAlert = useMemoryLimitLabel(shell ? "" : bot.id, Boolean(bot.busy), state.settingsOpen);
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
  const messages = useMemo(() => visibleMessages({ messages: allMessages, activeLeafId }), [allMessages, activeLeafId]), chatMessages = useMemo(() => chatActivityMessages(shell ? withoutWorkNews(messages) : messages, advanced, activity, bot.pinnedMessageId), [shell, advanced, activity, messages, bot.pinnedMessageId]);
  const pinnedSignIns = useMemo(() => messages.filter(isPinnedSignIn).map((m) => ({ message: m, botId: bot.id, botName: bot.name, color: bot.color, threadId: bot.threadId })), [messages, bot.id, bot.name, bot.color, bot.threadId]);
  const pinnedSignInIds = useMemo(() => new Set(pinnedSignIns.map((card) => card.message.id)), [pinnedSignIns]);
  const lookups = useMemo(() => transcriptLookups(allMessages, messages), [allMessages, messages]);
  const liveTools = useLiveToolIds(messages, bot);
  const showToolCalls = showToolCallsEnabled(state.config) && (!advanced || activity.tools);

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
    messages: chatMessages, tailAnchor: useMemo(() => chatTailAnchor(messages, liveTools, showToolCalls), [messages, liveTools, showToolCalls]),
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
  const tts = state.config?.tts;
  const localVoice = localSystemVoiceActive();
  const locale = activeLocale();
  const busy = Boolean(bot.busy);
  const stoppedAt = useStoppedAt(bot.threadId);
  const openedAt = useThreadOpenedAt(bot.threadId);
  // A beat the store still holds after it played is no beat: the face neither keeps moving nor replays it when a turn starts.
  const headerBeat = useMotionBeat(mascotMotion?.kind, mascotMotion?.nonce ?? 0), headerMotion = (headerBeat && mascotMotion?.kind) || "none";
  const headAvatar: HeadAvatar = { state: stateForBot({ ...bot, messages }), motion: headerMotion, motionKey: mascotMotion?.nonce ?? 0, animated: headerBeat || busy };
  const branch = useRef(messages); branch.current = messages;
  const onBranch = useCallback((messageId: string) => branch.current.some((m) => m.id === messageId), []);
  const colorMine = useColorUserBubbles();
  // Simple mode draws your bubble in one flat tone of the bot's colour.
  const bubbleStyle = useMemo(() => (colorMine ? userBubbleStyle(bot.color) : undefined), [colorMine, bot.color]);
  const hasMore = Boolean(bot.hasMore);
  const speakerViewer = useSpeakerViewer(), inTeam = Boolean(state.config?.team);
  const currentTask = bot.tasks?.find((task) => task.threadId === bot.threadId), place = effectivePlace(bot, currentTask), team = state.config?.team, privateChat = Boolean(team) && (currentTask?.private === true || isNewChatThread(bot.threadId) || (ownChatStarted(bot.threadId) && !currentTask?.shared)), ownHelper = Boolean(team) && !privateChat && Boolean(bot.defaultBot?.person), sharedChat = Boolean(team) && !privateChat && !ownHelper;
  const rows = useMemo<ChatRows>(
    () => ({ botId: bot.id, threadId: bot.threadId, botName: bot.name, botColor: bot.color, voiceId: bot.voice, tts, localVoice, playbackRate: bot.voicePlaybackRate ?? tts?.playbackRate ?? 1, hasMore, bots, mentionPeers, mentionPerson: { profileName: state.config?.profile?.name }, focus, showToolCalls, locale, dispatch, onBranch, bubbleStyle, conversational: isConversational(bot.replyStyle), simple: !advanced, canReact: mayWrite, openedAt, speakerViewer, phone, team: inTeam, privateChat, shell }),
    [bot.id, bot.threadId, bot.name, bot.color, bot.voice, bot.voicePlaybackRate, tts, localVoice, hasMore, bots, mentionPeers, state.config?.profile?.name, focus, showToolCalls, locale, dispatch, onBranch, bubbleStyle, bot.replyStyle, advanced, mayWrite, openedAt, speakerViewer, phone, inTeam, privateChat, shell],
  );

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
  const progress = useMemo(() => turnMilestones(messages, live.turnId, live.status, lastMessage), [messages, live.turnId, live.status, lastMessage]);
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
  }, [bot.id, bot.threadId]);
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
  const online = useOnline(), presenceVisible = (online || !shell) && (waiting || popping !== null || teammatesWorking), sharedRun = useSharedRun(bot, advanced);
  const lastShownRow = windowedMessages.findLast((message) => !quietRow(message, showToolCalls));
  const presenceUnderBubble = useHasLiveReply(bot.threadId) || shell || Boolean(lastShownRow && isBotTextRow(lastShownRow, bot.id));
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

  const { regenerate, redo } = useRunAgain(messages, lastUserMessage, bot, dispatch);

  const currentLink = profile.tasks?.find((task) => task.threadId === bot.threadId)?.link;
  const threadLink = useMemo(() => mayWrite
    ? { link: currentLink, assign: (link: string | null) => dispatch({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { link } }) }
    : null, [mayWrite, currentLink, bot.id, bot.threadId, dispatch]);

  // Simple on desktop: one round monitor button beside the model (Watch while a screen is live, this toggle otherwise).
  const simpleDesktop = !advanced && !phone, welcome = useChatWelcome(bot, messages, simpleDesktop && mayWrite && !inForkPanel && !shell), headerFade = useHeaderFade(scrollRef, simpleDesktop && !inForkPanel, bot.threadId, following && Boolean(bot.busy));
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
    <main data-look="chat" data-team-chat={shell ? "" : undefined} className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      <ChatBackdrop />
      <GlassScrollFrame data-chathead-faded={headerFade.faded ? "" : undefined} className="flex-1 [--glass-tint:var(--color-app)]">
      {/* z-[25]: above the room set-up card (z-20). */}
      <GlassBar edge="top" fade={!remoteClient} data-chathead-float={simpleHead ? "" : undefined} className="z-[25]">
      {shell ? <TeamChatHeader bot={bot} messages={messages} own={privateChat || ownHelper} avatar={headAvatar} /> : <div
        {...headerDragProps} data-look="chat-header" data-chathead-tabs={headTabs ? (simpleHead ? "simple" : "advanced") : undefined} onMouseEnter={headerFade.show}
        className={cn("transition-opacity duration-[260ms] ease-[cubic-bezier(.2,.8,.2,1)] motion-reduce:transition-none", headerFade.faded && "opacity-0",
          // A container query never matches the container itself, so the row that wraps is the child below.
          "@container/chathead",
          simpleHead ? "px-5 pt-2.5 pb-2.5 max-md:pl-14 max-md:pr-3" : "px-5 py-3 pl-11 md:pl-5 max-md:pl-14 max-md:pr-3",
        )}
      >
        <div data-chathead-row className={cn("flex items-center justify-between has-[[data-chathead-stacked]]:items-start", phone ? advanced ? "gap-1" : "gap-2" : cn("grid grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)]", !headTabs && "gap-x-6", advanced && "@max-2xl/chathead:gap-x-1"))}>{advanced && !inForkPanel && <ChatActivityControls key={bot.threadId} activity={activity} botId={bot.id} style={headerNoDragStyle} />}
        <div data-chathead-identity className={cn("flex min-w-0 items-center gap-2", phone ? "flex-1" : "col-start-2", simpleHead && phone ? "justify-center" : "justify-center-safe")} style={headerNoDragStyle}>{headTabs && <HeaderThreadTabs bot={bot} />}
          {/* One pill everywhere: Advanced keeps its rename pencil, its memory mark that opens Memory and the Chief badge
              beside it, where a button may sit that could not sit inside the pill's own button. */}
          <ChatHeadPill
            allowPhoneHandoff={!isNewChatThread(bot.threadId) && simpleDesktop && !remoteClient && messages.length > 0 && !bot.switchingTo && !isPlaceId(bot.id)}
            bot={bot} switcher={!inForkPanel} memoryAlert={advanced ? null : memoryAlert} activityDot={simpleHead} stacked={simpleHead && phone && Boolean(bot.chiefOfStaff) && !headTabs && !inForkPanel && !sharedChat && !awayFromMainThread(bot, false)}
            avatar={headAvatar}
            privacy={!simpleHead ? null : privateChat ? { kind: "private" } : ownHelper ? { kind: "ownHelper" } : sharedChat && team ? { kind: "shared", team: team.name, onlyPeopleAdded: bot.onlyPeopleAdded, department: sharedDepartmentName(bot), plusPeople: bot.departmentPlusPeople, sharedWith: currentTask?.sharedWith?.name } : null}
            onToggle={() => { const open = !state.settingsOpen; dispatch({ type: "toggleSettings", open, section: open && memoryAlert ? "memory" : undefined }); }}
            onRename={advanced ? (name) => {
              if (window.ogb?.remoteClient?.active) {
                void api(`/api/bots/${bot.id}/profile`, { method: "PATCH", body: JSON.stringify({ name }) })
                  .then(({ bot: updated }) => dispatch({ type: "botPatched", bot: updated }))
                  .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
              } else {
                dispatch({ type: "updateBot", botId: bot.id, patch: { name } });
              }
            } : undefined}
          />
          {advanced && memoryAlert && <MemoryLimitMark label={memoryAlert} onOpen={() => dispatch({ type: "toggleSettings", open: true, section: "memory" })} />}{!simpleHead && chiefOfStaffBadge(bot)}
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
          className={cn("flex shrink-0 items-center gap-2", advanced && "@max-2xl/chathead:gap-1", !phone && "col-start-3 justify-self-end")}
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
          {phone && <UsageAlert engine={bot.modelSelection?.instanceId} model={bot.modelSelection?.model} />}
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
      </div>}

      {(advanced || remoteClient) && <BotActivityPicker bot={bot} />}{privateChat && team && !shell && <TeamPrivateFirstLine key={team.id} team={team} />}
      <RoutineExecutionBanner bot={bot} />
      {findOpen && <ChatFindBar threadId={bot.threadId} inForkPanel={inForkPanel} onClose={() => setFindOpen(false)} />}

      <ChatErrorBanner message={state.error === limit ? null : state.error} team={shell} onDismiss={() => dispatch({ type: "error", message: null })} />
      <ChatNotice notice={state.notice} threadId={bot.threadId} />
      {!shell && <UnreadContextOverlay messages={chatMessages} windowedMessages={windowedMessages} unreadMessageId={unreadDivider.messageId} scrollRef={scrollRef} visitKey={`${bot.id}:${bot.threadId}:${openedAt}`} onJump={(messageId) => dispatch({ type: "focusMessage", threadId: bot.threadId, messageId })} />}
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
          className="glass-scroller-content chat-column relative flex w-full flex-col gap-3 data-[simple-rows]:gap-5 has-[[data-team-intro][aria-busy=true]]:invisible"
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
          {!welcome && windowedMessages.length === 0 && !bot.busy && (!shell ? <EmptyChat bot={bot} /> : !bot.awaitingThreadSnapshot && (sharedChat ? <Said who={botSpeaker(bot, { botId: bot.id, name: bot.name })} opens><TeamGreeting botId={bot.id} canAsk={mayWrite} /></Said> : <TeamGreeting botId={bot.id} canAsk={mayWrite} onlyYou={privateChat && teamsBot(bot)} />))}
          <ChangeAlerts bot={bot} enabled={mayWrite && !remoteClient && !shell}><ChatRowsContext.Provider value={rows}><TeamMemorySavesContext value={savesToTeamMemory(bot, Boolean(team))}><LiveToolsContext value={liveTools}><ChatBusyContext value={busy}><PagePaneContext value={pagePane}><TranscriptImageQueueProvider threadId={bot.threadId} messages={chatMessages}>
            <MessagesList
              messages={welcome ? NO_ROWS : windowedMessages} drawFrom={drawFrom} named={shell && sharedChat}
              transcript={messages}
              pinnedSignInIds={pinnedSignInIds}
              lookups={lookups}
              place={place}
              pinnedMessageId={bot.pinnedMessageId}
              today={localDay(Date.now())}
              editingId={stopped ? null : editingId}
              lastBotTextId={lastBotTextId}
              emergingId={popping}
              canRetryLast={!bot.busy && !stopped && Boolean(lastUserMessage) && sharedRun.mayAct(lastUserMessage?.sender)}
              redo={redo}
              engine={state.instances.find((i) => i.instanceId === bot.modelSelection.instanceId)}
              unreadDividerId={unreadDivider.messageId}
              unreadDividerFading={unreadDivider.fading}
              onStartEdit={stopped ? undefined : startEdit}
              onCancelEdit={cancelEdit}
              onSubmitEdit={submitEdit}
              onRegenerate={regenerate}
              onReply={stopped ? undefined : selectReply}
            />
          </TranscriptImageQueueProvider></PagePaneContext></ChatBusyContext></LiveToolsContext></TeamMemorySavesContext></ChatRowsContext.Provider></ChangeAlerts><InboxFoot bot={bot} />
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
                state={popping && lastMessage?.turnTerminal ? "happy" : shell ? "working" : progress.face}
                size={advanced ? 36 : 28}
                forward={false}
                lookAround={1}
                trackPointer={false}
              />
            }
            simple={!advanced} close={shell}
            className={cn(!advanced && presenceUnderBubble && (shell ? TEAM_STACKED : SIMPLE_STACKED))}
            label={teammatesWorking ? t("chat.teammatesWorking") : sharedRun.label}
            visible={presenceVisible} threadId={bot.threadId} placed={isPlaceId(bot.id)}
            {...now}
            milestones={waiting && !shell ? progress.summary : undefined}
            voice={waiting && !shell && mayWrite && speakReady(tts, bot.voice, localVoice) ? <ProgressVoice key={bot.threadId} bot={bot} text={progress.speech} tts={tts} localVoice={localVoice} /> : undefined}
            phrases={teammatesWorking ? undefined : now.phrases}
            seed={`${bot.id}:${bot.threadId ?? ""}:${busySince ?? ""}`}
            answering={popping !== null && (!waiting || lastMessage?.turnTerminal === true)}
            since={busySince} reserve={shell || windowedMessages.length > 0}
          />{presenceVisible && sharedRun.line}{isNewChatThread(bot.threadId) && <NewChatUnsent botId={bot.id} />}
        </div>
      </div>
      <TranscriptAnnouncer threadKey={transcriptKey} snapshot={announcement} />
      <div ref={setPagePane} data-page-pane-slot className="contents" style={{ "--page-pane-bottom": `${composerDock.box}px` } as CSSProperties} />

      <div ref={composerDockRef} data-chat-welcome={welcome ? "" : undefined} className={welcome ? WELCOME_DOCK : "pointer-events-none absolute inset-x-0 bottom-0 z-[2] chat-column-dock"}>{welcome && <ChatWelcomeHead bot={bot} />}
      {skillBurger && <SkillBurgerSlot botId={bot.id} threadId={bot.threadId} busy={Boolean(bot.busy)} canWrite={mayWrite} messages={messages} liveTools={liveTools} transcriptKey={transcriptKey} />}
      {showJumpToLatest && <div className="relative"><JumpToLatestButton onClick={jumpToLatest} className="pointer-events-auto bottom-2" /></div>}
      {atLatest && <BotExchangeLine />}<UpgradeCardSlot bot={bot} messages={messages} show={atLatest} />{canWrite !== false && <SignInUnlessAsked bot={bot}><CloudSignInLine bot={bot} /></SignInUnlessAsked>}{canWrite !== false && <NoAiLine bot={bot} messages={messages} />}
      <LiveCallBar bot={bot} /><CallOverlay bot={bot} />
      {canWrite === false ? (
        <NewConversationInstead bot={bot} onNew={() => dispatch({ type: "newTask", botId: bot.id })} />
      ) : paused ? <BotPaused bot={bot} /> : limit && !bot.busy ? <TeamLimit /> : (
      <Composer inPanel={inForkPanel}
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
      {canWrite !== false && !stopped && (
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
