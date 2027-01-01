import { isPinnedSignIn } from "@/lib/pinned-sign-in";
import { roomActivityVisible } from "@/lib/room-activity";
import { cn } from "@/lib/cn";
import { failedTurnCause } from "@/lib/failed-turn";
import { foldable, groupActivityRuns, isStatusActivity, roomTurnFolds } from "@/lib/activity-runs";
import { isPlanStep, taskPlans } from "@/lib/task-plan";
import { automationNote } from "@/lib/automation-note";
import { peerLine, peerRequest } from "@/lib/peer-message";
import { localDay } from "@/lib/transcript-derivations";
import type { TranscriptItem } from "@/lib/activity-runs";
import type { Message } from "@/state/store";
import { isCancelledTranscriptRow } from "../../shared/client-cancel";
import { isPureLeakedSystemHarnessMessage } from "../../shared/system-message-guard.ts";

/** Simple mode's message text: 15/22, the size whose cap height matches the design. */
export const SIMPLE_BUBBLE_TEXT = "text-[15px] leading-[22px]";

const SIMPLE_BUBBLE_SHAPE = `bubble-pad min-w-9 rounded-[18px] px-3.5 py-2.5 ${SIMPLE_BUBBLE_TEXT}`;

/** A bot's bubble finish: flat, with a 0.5px inset line of ink on the light skins that need one (styles.css). */
export const BOT_BUBBLE_FINISH = "bubble-finish";

/** Simple mode's bot bubble: the one surface tone, finished. */
export const SIMPLE_BOT_BUBBLE = `${SIMPLE_BUBBLE_SHAPE} bg-card ${BOT_BUBBLE_FINISH} text-ink`;

/** Simple mode's own bubble; the bot's colour, when on, comes from its inline style. */
export const SIMPLE_USER_BUBBLE = `${SIMPLE_BUBBLE_SHAPE} bg-bubble-user font-normal`;

/** At most 560 wide, 80% of the column, and 82px short of it (96% and 12px short on a phone), so a reply never meets the far edge. */
export const SIMPLE_BUBBLE_MAX = "max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct),calc(100%-var(--chat-bubble-inset,82px)))]";

/** A plain-text bot bubble drawn outside the transcript's own Bubble: a widget's text fallback or a row that failed. */
export function plainBotBubble(simple: boolean): string {
  return simple
    ? cn("chat-text w-fit whitespace-pre-wrap", SIMPLE_BUBBLE_MAX, SIMPLE_BOT_BUBBLE)
    : `chat-text w-fit max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] rounded-2xl bg-card ${BOT_BUBBLE_FINISH} px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap text-ink`;
}

/** Simple mode's transcript spaces rows 20px apart (ChatView's data-simple-rows); a row in the same group pulls up 8px, to 12px. */
export const SIMPLE_STACKED = "-mt-2";
/** The team layout's: 4px between the bubbles of one group. */
export const TEAM_STACKED = "-mt-4";

/** Where a Simple bubble meets its group's neighbours. */
export interface BubbleJoin {
  above: boolean;
  below: boolean;
}

/** A bubble in a run of its sender's bubbles keeps a tail: its bottom corner on its own side tightens to 6px
 * (18 18 18 6 for a bot, mirrored for the person), and its top corners stay round. A lone bubble stays round. */
export function joinedCorners(side: "start" | "end", join: BubbleJoin): string {
  return cn((join.above || join.below) && (side === "start" ? "rounded-es-[6px]" : "rounded-ee-[6px]"));
}

/** Which bubble group a transcript row belongs to in Simple mode: this bot's words, the person's own words, or none. */
export function bubbleGroup(message: Message, botId: string): "bot" | "user" | null {
  if (message.kind !== "text" || message.publishedPage || message.template || message.automation || message.helperFollowup) return null;
  if (message.role === "user") return peerLine(message) || automationNote(message) ? null : "user";
  if (message.role !== "bot" || peerRequest(message, botId)) return null;
  return isPureLeakedSystemHarnessMessage(message.text) && !message.attachments?.length ? null : "bot";
}

export function isBotTextRow(message: Message, botId: string): boolean {
  return bubbleGroup(message, botId) === "bot";
}

/** A skill change already answered or expired ("Skill updated · Allowed"): a receipt, shown with the rest of the tool
 * activity. One the bot applied on its own stays, because Undo and Share are only on its line, and so does one that says
 * what went wrong. */
export function settledSkillCard(message: Message): boolean {
  const card = message.kind === "options" ? message.card : undefined;
  if (!card || !(card.skillRequest || card.skillBatch) || !(card.answered || card.expired === true)) return false;
  return !card.autoApplied && !card.held && !card.skillBatch?.items.some((item) => item.status === "failed");
}

/** A transcript row that draws nothing: a reaction, MausBot's follow-up (drawn under its intro), or a tool step, work
 * summary or settled skill card while tool calls are hidden. A plan step stays: it is the plan card. */
export function quietRow(message: Message, showToolCalls: boolean): boolean {
  if (message.reaction || message.helperFollowup) return true;
  if (message.kind === "digest" || settledSkillCard(message)) return !showToolCalls;
  if (message.kind !== "activity" || showToolCalls) return false;
  if (isPlanStep(message) || message.dataResult || message.comm || message.threadRef || message.relay || message.handoffRefused || message.checkBack || message.appFollow || isStatusActivity(message)) return false;
  return !(message.tool && failedTurnCause(message.tool.name) !== null);
}

const tailAnchor = (showTools: boolean, room = false) => (message: Message) => {
  if (message.kind === "subagent" || quietRow(message, showTools)) return false;
  if (message.kind === "signin") return !!message.signIn && (!room || !!message.from?.botId) && !isPinnedSignIn(message);
  if (room && message.kind === "activity" && !roomActivityVisible(message, showTools)) return false;
  if (message.kind === "text" && message.role !== "user" && !message.attachments?.length &&
      !message.template && !message.publishedPage && (room || !message.media) && isPureLeakedSystemHarnessMessage(message.text)) return false;
  return !foldable(message) || (!room && isPlanStep(message));
};

export const transcriptTailAnchor = {
  withTools: tailAnchor(true), withoutTools: tailAnchor(false),
  roomWithTools: tailAnchor(true, true), roomWithoutTools: tailAnchor(false, true),
};

export function roomItems(messages: Message[], showTools: boolean, hidden: ReadonlySet<string>) {
  return groupActivityRuns(messages.filter(message =>
    !hidden.has(message.id) && (showTools || !settledSkillCard(message)) &&
    (message.kind !== "activity" || roomActivityVisible(message, showTools))));
}

export function roomTailAnchor(messages: Message[], showTools: boolean) {
  if (!showTools) return transcriptTailAnchor.roomWithoutTools;
  let standalone: Set<string> | undefined;
  return (message: Message) => {
    if (transcriptTailAnchor.roomWithTools(message)) return true;
    if (!isPlanStep(message) || quietRow(message, true)) return false;
    if (!standalone) {
      const items = roomItems(messages, true, roomTurnFolds(messages).hiddenIds);
      standalone = new Set(items.flatMap(item => item.kind === "message" ? [item.message.id] : []));
    }
    return standalone.has(message.id);
  };
}

export function chatTailAnchor(messages: readonly Message[], liveTools: ReadonlySet<string>, showTools: boolean) {
  const independent = showTools ? transcriptTailAnchor.withTools : transcriptTailAnchor.withoutTools;
  let hidden: Set<string> | undefined;
  return (message: Message) => {
    if (!independent(message)) return false;
    if (!isPlanStep(message) && !isCancelledTranscriptRow(message)) return true;
    if (!hidden) {
      hidden = new Set<string>();
      for (const plan of taskPlans(messages)) {
        if (plan.steps.length && plan.stopped) hidden.add(plan.stopped.id);
        if (!plan.steps.length && !liveTools.has(plan.ids.at(-1)!)) {
          for (const id of plan.ids) hidden.add(id);
        }
      }
    }
    return !hidden.has(message.id);
  };
}

export interface TranscriptSlot {
  /** The bubble group this row joins, or null for a row that is no bubble (a card, a chip, a separator line). */
  group: "bot" | "user" | null;
  /** The row draws nothing, so it neither joins nor breaks a group. */
  hidden: boolean;
  /** Something stands between this row and the one above it: a day stamp, the unread line, a caption. */
  breakBefore: boolean;
  /** Something follows this row before the next one: an offer card. */
  breakAfter: boolean;
  /** A time stamp or the unread line stands above the row. */
  stamped?: boolean;
  /** The bot whose own row this is, so its cards sit close under its bubbles. */
  sender?: string | null;
  person?: string | null;
  card?: boolean;
}

/** Each row's joins to its neighbours: a bubble joins the nearest drawn row on either side when that row is a bubble
 * of the same group and nothing stands between them. */
function bubbleJoins(slots: readonly TranscriptSlot[], byPerson = false): BubbleJoin[] {
  const shown = slots.map((slot, index) => ({ slot, index })).filter(({ slot }) => !slot.hidden);
  const joins: BubbleJoin[] = slots.map(() => ({ above: false, below: false }));
  for (let at = 1; at < shown.length; at++) {
    const upper = shown[at - 1]!;
    const lower = shown[at]!;
    if (!upper.slot.group || upper.slot.group !== lower.slot.group || upper.slot.breakAfter || lower.slot.breakBefore || (byPerson && upper.slot.person !== lower.slot.person)) continue;
    joins[upper.index]!.below = true;
    joins[lower.index]!.above = true;
  }
  return joins;
}

export function runEnds(slots: readonly TranscriptSlot[], joins: readonly BubbleJoin[]): boolean[] {
  const shown = slots.map((slot, index) => ({ slot, index })).filter(({ slot }) => !slot.hidden);
  const ends = joins.map((join) => !join.below);
  for (let at = 1; at < shown.length; at++) {
    const upper = shown[at - 1]!, lower = shown[at]!;
    if (upper.slot.person !== lower.slot.person || lower.slot.card) ends[upper.index] = true;
  }
  return ends;
}

/** Simple mode: a card sits 12px under its own bot's bubble, and a bubble 12px under its card, instead of the 20px
 * between senders. Two bubbles join instead, and a stamp or boundary caption between rows keeps the full gap. */
export function cardTucks(slots: readonly TranscriptSlot[]): boolean[] {
  const tucks = slots.map(() => false);
  let previous: TranscriptSlot | null = null;
  slots.forEach((slot, index) => {
    if (slot.hidden) return;
    tucks[index] = Boolean(previous && slot.sender && slot.sender === previous.sender && !slot.stamped && !slot.breakBefore && !previous.breakAfter && !(slot.group && previous.group));
    previous = slot;
  });
  return tucks;
}

/** Simple mode stamps the time again after a quiet spell, not only when the day changes. */
export const STAMP_GAP_MS = 15 * 60_000;

export function needsStamp(prev: Message | undefined, first: Message, simple: boolean): boolean {
  return !prev || localDay(prev.at) !== localDay(first.at) || (simple && first.at - prev.at >= STAMP_GAP_MS);
}

/** How Simple mode lays out a transcript's rows: which bubbles join, and which cards tuck under their bot's bubble. */
export function simpleRowLayout(items: readonly TranscriptItem[], { botId, showToolCalls, unreadIds, speaker }: {
  botId: string; showToolCalls: boolean; unreadIds: ReadonlySet<string> | null;
  /** Names whose words a line is, null for the reader's own: lines of two people then never join. */
  speaker?: (message: Message) => string | null;
}): { joins: BubbleJoin[]; tucks: boolean[]; timeBelow: boolean[] } {
  const rowsOf = (item: TranscriptItem) => item.kind === "message" ? [item.message] : item.messages;
  const dividerAt = unreadIds ? items.findIndex((item) => rowsOf(item).some((row) => unreadIds.has(row.id))) : -1;
  const slots = items.map((item, i): TranscriptSlot => {
    const previous = items[i - 1];
    const stamped = needsStamp(previous && rowsOf(previous).at(-1), rowsOf(item)[0]!, true) && i > 0 || i === dividerAt;
    if (item.kind === "turn" || item.kind === "run") return { group: null, hidden: !showToolCalls, breakBefore: stamped || i === 0, breakAfter: false, stamped };
    const m = item.kind === "files" ? item.messages[0]! : item.message;
    const group = isCancelledTranscriptRow(m) || (speaker && m.inbox?.reason === "shared") ? null : bubbleGroup(m, botId);
    const hidden = !group && (quietRow(m, showToolCalls) || (m.role === "bot" && m.kind === "text" && !m.publishedPage && !m.template && !peerRequest(m, botId) && isPureLeakedSystemHarnessMessage(m.text) && !m.attachments?.length));
    const sender = m.role === "bot" && !peerLine(m) && !peerRequest(m, botId) ? botId : null;
    const person = group === "bot" ? m.from?.botId ?? botId
      : group === "user" ? (speaker ? speaker(m) : m.sender?.id ?? m.sender?.name ?? null) : null;
    return { group, hidden, breakBefore: stamped || i === 0 || Boolean(m.automation) || (Boolean(m.inbox) && Boolean(speaker)), breakAfter: Boolean(m.setupOffer) && !speaker, stamped, sender, person, card: Boolean(m.media) };
  });
  const belowDivider = dividerAt >= 0 && slots[dividerAt]!.hidden ? slots.findIndex((slot, i) => i > dividerAt && !slot.hidden) : -1;
  if (belowDivider >= 0) slots[belowDivider] = { ...slots[belowDivider]!, breakBefore: true, stamped: true };
  const joins = bubbleJoins(slots, Boolean(speaker));
  return { joins, tucks: cardTucks(slots), timeBelow: runEnds(slots, joins) };
}
