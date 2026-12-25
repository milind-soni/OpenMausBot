import { memo, useEffect, useMemo, useState } from "react";

import { highlightCitationSource } from "@/lib/citations-dom";
import { splitTranscriptCitations, type CitationAttachment } from "@/lib/citations";
import { useSpeakerViewer } from "@/lib/cloud-guest";
import { cn } from "@/lib/cn";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { sameDrawnBots } from "@/lib/drawn-bots";
import { splitReplyBlocks } from "@/lib/formatted-reply";
import { t } from "@/lib/i18n";
import { departmentChoices } from "@/lib/mentions";
import { otherSpeaker } from "@/lib/own-profile";
import { useSpeech } from "@/lib/tts/useSpeech";
import { isLiveReply, streamedReply, useLiveRow } from "@/state/live-reply";
import { formatTime, type Bot, type Message } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTeammates } from "@/state/team-people";
import { stripLeakedSystemHarnessMessages } from "../../../shared/system-message-guard.ts";
import { AttachmentGallery, MessageAttachmentGallery, replyAttachmentGroup } from "../AttachmentGallery";
import { BugReportNote } from "../BugReportNote";
import type { BubbleJoin } from "../chat-bubble";
import { ChatMarkdown } from "../ChatMarkdown";
import { MessageBoundary } from "../ChatView";
import { SentCitations } from "../CitationUI";
import { forkMessageItem, ForkLinks } from "../ForkMessage";
import { MessageActions, messageActionClass } from "../MessageActions";
import { replyAndCopy, roomPin, useBotMessageMenu, userMessageMenu, useShareWork } from "../message-menu";
import { RawMarkdownView, RawToggleAction } from "../RawMarkdownToggle";
import { ReactAction, ReactionChips } from "../Reactions";
import { ReplyBlocks } from "../ReplyBlocks";
import { ReplyQuote } from "../ReplyQuote";
import { UserLineNote } from "../RichMessageRow";
import { SpeakButton, speakReady } from "../SpeakButton";
import { ThreadRefText } from "../ThreadRefs";
import { VoiceNoteBubble, type VoiceNoteAttachment } from "../VoiceNoteBubble";
import { TeamLine } from "./TeamLine";

const COLLAPSE_CHARS = 600;
const COLLAPSE_LINES = 8;
const MORE = "mt-1 block text-[13px] leading-5 text-ink-secondary hover:text-ink";

interface Props {
  groupId: string;
  threadId: string;
  pinned: boolean;
  /** The conversation is working. */
  working: boolean;
  message: Message;
  members: Bot[];
  replyTarget?: Message;
  joinAbove: boolean;
  joinBelow: boolean;
  emerging: boolean;
  eager: boolean;
  onReply: (message: Message) => void;
  canReact: boolean;
  phone: boolean;
  /** Drawn again in a new language. */
  locale: string;
  localVoice: boolean;
}

const sameMembers = (a: readonly Bot[], b: readonly Bot[]) => a === b || (sameDrawnBots(a, b) && a.every((bot, index) => bot.voice === b[index]!.voice && bot.voicePlaybackRate === b[index]!.voicePlaybackRate));
const sameRow = (previous: Props, next: Props) => (Object.keys(next) as (keyof Props)[]).every((key) => key === "members" ? sameMembers(previous.members, next.members) : Object.is(previous[key], next[key]));

/** A message somebody wrote in a group chat. Drawn again only when what it shows changes. */
export const TeamRoomMessage = memo(function TeamRoomMessage(props: Props) {
  const message = useLiveRow(props.threadId, props.message);
  return message.role === "user" ? <PersonMessage {...props} message={message} /> : <BotMessage {...props} message={message} />;
}, sameRow);

function useMessage({ groupId, threadId, pinned, working, message, members, phone, joinAbove, joinBelow }: Props, words: string) {
  const dispatch = useStoreDispatch(), teammates = useTeammates();
  const peers = useMemo(() => [...members, ...departmentChoices(members), ...teammates.peers], [members, teammates]);
  const share = useShareWork(words, groupId);
  const fork = !phone && !message.id.startsWith("optimistic-") ? [forkMessageItem({ kind: "group", ownerId: groupId, threadId, messageId: message.id }, dispatch, working)] : [];
  const join: BubbleJoin = { above: joinAbove, below: joinBelow };
  return { dispatch, peers, join, pin: roomPin({ id: groupId, threadId, pinnedMessageId: pinned ? message.id : undefined }, message, dispatch), rest: [...share, ...fork] };
}

function Below({ groupId, threadId, message, members, canReact, phone, end }: Props & { end: boolean }) {
  return <>
    <ReactionChips threadId={threadId} message={message} bots={members} align={end ? "end" : "start"} canReact={canReact} />
    <ForkLinks kind="group" ownerId={groupId} threadId={threadId} messageId={message.id} phone={phone} />
  </>;
}

function Quoted({ threadId, replyTarget }: Pick<Props, "threadId" | "replyTarget">) {
  const dispatch = useStoreDispatch();
  if (!replyTarget) return null;
  return <div className="mb-2"><ReplyQuote message={replyTarget} fallbackName={t("room.fallbackBot")} compact onJump={() => dispatch({ type: "focusMessage", threadId, messageId: replyTarget.id })} /></div>;
}

function PersonMessage(props: Props) {
  const { groupId, threadId, message, eager, onReply } = props;
  const store = useStoreRef();
  const mine = !otherSpeaker(message, useSpeakerViewer());
  const cited = useMemo(() => splitTranscriptCitations(message.text ?? ""), [message.text]);
  const attached = useMemo(() => splitTranscriptAttachments(cited.display), [cited]);
  const words = attached.display;
  const { dispatch, peers, join, pin, rest } = useMessage(props, words);
  const found = useStoreSelector((state) => (state.focusMessage?.messageId === message.id && state.focusMessage.matchText && state.focusMessage.threadId === threadId ? state.focusMessage.nonce : null));
  const [whole, setWhole] = useState(false);
  const long = words.length > COLLAPSE_CHARS || words.split("\n").length > COLLAPSE_LINES;
  useEffect(() => { if (found !== null) setWhole(true); }, [found]);
  return (
    <TeamLine mine={mine} at={message.at} join={join} className="chat-text whitespace-pre-wrap" below={<Below {...props} end={mine} />}
      menu={[...replyAndCopy(() => onReply(message), words), ...userMessageMenu({ messageId: message.id, pin }), ...rest]}>
      <Quoted threadId={threadId} replyTarget={props.replyTarget} />
      {attached.images.length + attached.files.length > 0 && <AttachmentGallery images={attached.images} files={attached.files} message={{ threadId, messageId: message.id }} eager={eager} className={words ? undefined : "mb-0"} />}
      <div className={cn(long && !whole && "max-h-40 overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]")}
        data-citation-source={message.id} data-citation-owner-type="group" data-citation-owner={groupId} data-citation-thread={threadId}>
        <ThreadRefText text={words} peers={peers} everyone />
      </div>
      {message.bugReport ? <BugReportNote report={message.bugReport} /> : message.pointed?.length ? <UserLineNote message={message} /> : null}
      <SentCitations citations={cited.citations} onNavigate={async (citation: CitationAttachment) => {
        const messages = store.state().groups.find((room) => room.id === groupId)?.messages ?? [];
        if (citation.source.ownerType !== "group" || !messages.some((candidate) => candidate.id === citation.source.messageId)) return false;
        dispatch({ type: "focusMessage", threadId, messageId: citation.source.messageId });
        return highlightCitationSource(citation);
      }} />
      {long && <button type="button" onClick={() => setWhole((shown) => !shown)} className={MORE}>{t(whole ? "chat.showLess" : "chat.showFull")}</button>}
    </TeamLine>
  );
}

function BotMessage(props: Props) {
  const { groupId, threadId, message, members, emerging, eager, onReply, canReact, localVoice } = props;
  const text = stripLeakedSystemHarnessMessages(message.text ?? "");
  const { peers, join, pin, rest } = useMessage(props, text);
  const tts = useStoreSelector((state) => state.config?.tts), profileName = useStoreSelector((state) => state.config?.profile?.name);
  const mentionPerson = useMemo(() => ({ profileName }), [profileName]);
  const speech = useSpeech(), speaking = speech.messageId === message.id && speech.status !== "idle";
  const [raw, setRaw] = useState(false);
  const bot = members.find((member) => member.id === message.from?.botId), playbackRate = bot?.voicePlaybackRate ?? tts?.playbackRate ?? 1;
  const menu = useBotMessageMenu({
    text, botId: bot?.id, messageId: message.id, voiceId: bot?.voice, playbackRate, tts, localVoice, canSpeak: true, viewRaw: raw, onToggleRaw: () => setRaw((shown) => !shown), pin,
    reply: { author: message.from?.name || bot?.name || t("room.fallbackBot"), at: message.at },
  });
  const live = isLiveReply(message), written = Boolean(text.trim());
  const files = useMemo(() => (!live && written ? replyAttachmentGroup(text, message.attachments) : null), [live, written, text, message.attachments]);
  const blocks = useMemo(() => (!raw && written ? splitReplyBlocks(text, live) : null), [raw, written, text, live]);
  const gallery = files && files.images.length + files.files.length > 0 && <AttachmentGallery images={files.images} files={files.files} originals={files.originals} message={{ threadId, messageId: message.id }} eager={eager} beneath className={blocks ? "mt-0 w-full" : undefined} />;
  const wide = Boolean(blocks && (gallery || blocks.some((block) => block.kind !== "prose")));
  const pictureOnly = !written && !message.replyToId && Boolean(message.attachments?.length);
  const voiceNotes = (message.attachments ?? []).filter((attachment): attachment is VoiceNoteAttachment => attachment.kind === "audio");
  const citation = { messageId: message.id, ownerType: "group" as const, ownerId: groupId, threadId };
  const actions = (
    <MessageActions side="bot" time={formatTime(message.at)} forceOpen={raw || speaking} menu={[...replyAndCopy(() => onReply(message), text), ...menu, ...rest]}>
      {canReact && message.from && <ReactAction threadId={threadId} message={message} />}
      {written && raw && <RawToggleAction active onToggle={() => setRaw(false)} className={messageActionClass} />}
      {written && (speaking || speakReady(tts, bot?.voice, localVoice)) && <SpeakButton text={text} botId={bot?.id} messageId={message.id} voiceId={bot?.voice} playbackRate={playbackRate} tts={tts} localVoice={localVoice} className={cn(messageActionClass, speaking && "text-accent")} />}
    </MessageActions>
  );
  const markdown = (source: string, start?: number) => <ChatMarkdown text={source} sourceStart={start} mentionPeers={peers} everyone mentionPerson={mentionPerson} message={{ threadId, messageId: message.id }} delivered={files?.delivered} originals={files?.originals} />;
  const source = { "data-citation-source": message.id, "data-citation-owner-type": "group", "data-citation-owner": groupId, "data-citation-thread": threadId };
  return (
    <TeamLine mine={false} at={message.at} join={join} bare={wide || pictureOnly} actions={wide ? null : actions} className={cn(emerging && !streamedReply(message.id) && "turn-answer")} below={<Below {...props} end={false} />}>
      <Quoted threadId={threadId} replyTarget={props.replyTarget} />
      <MessageBoundary key={raw ? "raw" : "rendered"} fallbackText={text || t("chat.generatedImage")}>
        {voiceNotes.length > 0 && <div className="mb-2 flex flex-col">{voiceNotes.map((note) => <VoiceNoteBubble key={note.path} attachment={note} playbackRate={playbackRate} />)}</div>}
        {!written && <MessageAttachmentGallery text={text} attachments={message.attachments} message={{ threadId, messageId: message.id }} className="mb-0" eager={eager} />}
        {!written ? null : raw ? <div {...source}><RawMarkdownView text={text} /></div>
          : wide && blocks ? <ReplyBlocks blocks={blocks} join={join} tray={actions} after={gallery} citation={citation} render={markdown} />
            : <div {...source}>{markdown(text)}</div>}
        {!wide && gallery}
      </MessageBoundary>
    </TeamLine>
  );
}
