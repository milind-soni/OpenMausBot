import type { MeetingItem, MeetingRecord, RoomMeetings } from "./room-meetings.ts";
import { conversationLanguage, serverLine, type ServerLineKey } from "./server-lines.ts";
import type { WidgetText } from "../shared/widget-text.ts";
import { WIDGET_LIMITS, type WidgetRoot } from "../shared/widget.ts";

/** Fewer spoken lines than this leave nothing worth a recap. */
export const RECAP_MIN_LINES = 4;
const CARD_ROWS = 20;

export interface MeetingRecordDeps {
  meetings: Pick<RoomMeetings, "markWrote">;
  /** The bot the meeting's own lines come from: the room's lead, else the first bot in the room. */
  voice(meeting: MeetingRecord): { id: string; name: string } | null;
  botName(botId: string): string;
  activity(threadId: string, line: string): void;
  /** A text line from `botId`: the thread shows in the room's feed only once it has a person's or a bot's text line. */
  say(threadId: string, botId: string, text: string): void;
  /** Posts the server-built card, or updates the one already posted. Returns its message id. */
  card(threadId: string, botId: string, root: WidgetRoot, fallback: string, messageId?: string): string | null;
  /** One unattended turn for the lead with the recap request: why it could not start (away, capped), or null. */
  recap(meeting: MeetingRecord, botId: string, instruction: string): string | null;
}

type Node = Record<string, unknown>;
const words = (key: ServerLineKey, params?: WidgetText["params"]): WidgetText => ({ key, ...(params ? { params } : {}) });
const clip = (value: string, max: number) => (value.length <= max ? value : `${value.slice(0, max - 1)}…`);

const kept = (meeting: MeetingRecord) => meeting.items.filter((item) => item.state !== "dropped");
export const meetingMinutes = (meeting: MeetingRecord) => Math.max(1, Math.round(((meeting.endedAt ?? meeting.startedAt) - meeting.startedAt) / 60_000));

const STATE_KEY: Record<MeetingItem["state"], ServerLineKey> = {
  saved: "server.roomMeetings.card.waiting",
  thread_made: "server.roomMeetings.card.waiting",
  answering: "server.roomMeetings.card.waiting",
  sent: "server.roomMeetings.card.started",
  refused: "server.roomMeetings.card.refused",
  interrupted: "server.roomMeetings.card.interrupted",
  dropped: "server.roomMeetings.card.refused",
};

const itemTitle = (item: MeetingItem) => item.blocker ? `${item.title} · ${item.details}` : item.title;
function itemState(item: MeetingItem): ServerLineKey {
  if (!item.blocker || item.state !== "sent") return STATE_KEY[item.state];
  return item.blocker.withdrawn ? "server.roomMeetings.choiceWithdrawn" : "server.roomMeetings.choiceSent";
}

/** The work card: one row per piece of work with its bot, its state and, once its thread exists, a link to it. Long
 * answers are shortened until the whole card is one the thread takes. */
export function meetingWorkCard(meeting: MeetingRecord, botName: (botId: string) => string): { root: WidgetRoot; fallback: string } {
  let card = workCard(meeting, botName, WIDGET_LIMITS.text);
  for (const maxChars of [400, 200, 80]) {
    if (JSON.stringify(card.root).length <= WIDGET_LIMITS.bytes) break;
    card = workCard(meeting, botName, maxChars);
  }
  return card;
}

function workCard(meeting: MeetingRecord, botName: (botId: string) => string, maxChars: number): { root: WidgetRoot; fallback: string } {
  const language = conversationLanguage(meeting.threadId);
  const items = kept(meeting);
  const rows: Node[] = items.slice(0, CARD_ROWS).map((item) => {
    const bot = botName(item.botId);
    const stateKey = itemState(item);
    const reason = clip(item.reason ?? "", Math.min(160, maxChars));
    const state = serverLine(language, stateKey, { reason });
    const title = clip(itemTitle(item), maxChars);
    const line = serverLine(language, "server.roomMeetings.card.row", { bot, title });
    const open = item.threadId && (item.state === "sent" || item.state === "thread_made" || item.state === "interrupted" || item.blocker)
      ? [{ type: "Button", label: serverLine(language, "server.roomMeetings.card.open"), style: "secondary", onClickAction: { type: "open_thread", payload: { botId: item.botId, threadId: item.threadId } }, i18n: { label: words("server.roomMeetings.card.open") } }]
      : [];
    return {
      type: "Row", gap: 3, align: "center", children: [
        { type: "Col", flex: 1, children: [
          { type: "Text", value: clip(line, WIDGET_LIMITS.text), weight: "medium", i18n: { value: words("server.roomMeetings.card.row", { bot, title }) } },
          { type: "Caption", value: clip(state, 160), i18n: { value: words(stateKey, { reason }) } },
        ] },
        ...open,
      ],
    };
  });
  if (items.length > CARD_ROWS) rows.push({ type: "Caption", value: serverLine(language, "server.roomMeetings.card.more", { count: items.length - CARD_ROWS }), i18n: { value: words("server.roomMeetings.card.more", { count: items.length - CARD_ROWS }) } });
  const title = serverLine(language, "server.roomMeetings.card.title");
  const caption = serverLine(language, "server.roomMeetings.card.caption", { count: items.length });
  const root = {
    type: "Card", id: "root", title, caption, children: rows,
    i18n: { title: words("server.roomMeetings.card.title"), caption: words("server.roomMeetings.card.caption", { count: items.length }) },
  } as unknown as WidgetRoot;
  const fallback = [title, ...items.map((item) => `- ${serverLine(language, "server.roomMeetings.card.row", { bot: botName(item.botId), title: itemTitle(item) })}: ${serverLine(language, itemState(item), { reason: item.reason ?? "" })}`)].join("\n");
  return { root, fallback };
}

/** The lead's recap request, in the thread's language: it is a line the person sees. */
export function recapInstruction(meeting: MeetingRecord, botName: (botId: string) => string): string {
  const language = conversationLanguage(meeting.threadId);
  const promised = kept(meeting).map((item) => {
    // Handed over a moment ago, and its chat can still refuse it: only the card, which follows it, says it started.
    const unconfirmed = item.state === "sent" && !item.blocker?.withdrawn && !item.blocker?.source.requestId;
    const states = [unconfirmed ? STATE_KEY.thread_made : itemState(item)];
    if (item.blocker?.withdrawn && item.state !== "sent") states.unshift("server.roomMeetings.choiceWithdrawn");
    const standing = states.map((state) => serverLine(language, state, { reason: item.reason ?? "" })).join(" · ");
    return `- ${botName(item.botId)}: ${itemTitle(item)} · ${standing}`;
  }).join("\n");
  return [
    serverLine(language, "server.roomMeetings.recapAsk"),
    promised ? serverLine(language, "server.roomMeetings.recapSaved", { list: promised }) : serverLine(language, "server.roomMeetings.recapNoneSaved"),
  ].join("\n\n");
}

/** Writes what is still missing from the meeting's record. */
export function writeMeetingRecord(deps: MeetingRecordDeps, meeting: MeetingRecord): void {
  const language = conversationLanguage(meeting.threadId);
  const voice = deps.voice(meeting);
  const empty = meeting.spokenLines === 0 && kept(meeting).length === 0;
  if (!meeting.wrote.ended) {
    if (empty) {
      if (voice) deps.say(meeting.threadId, voice.id, serverLine(language, "server.roomMeetings.nothingSaid"));
      else deps.activity(meeting.threadId, serverLine(language, "server.roomMeetings.nothingSaid"));
      deps.meetings.markWrote(meeting.id, { ended: true, card: "none", recap: "skipped" });
      return;
    }
    deps.activity(meeting.threadId, serverLine(language, "server.roomMeetings.ended", { minutes: meetingMinutes(meeting) }));
    for (const entry of meeting.blockers?.entries ?? []) {
      if (entry.presented && !entry.unavailable && !entry.answer && !entry.carried) deps.activity(meeting.threadId, serverLine(language, "server.roomMeetings.choiceOpen", { bot: deps.botName(entry.botId), question: entry.question }));
    }
    deps.meetings.markWrote(meeting.id, { ended: true });
  }
  if (!meeting.wrote.card) {
    if (kept(meeting).length && voice) {
      const { root, fallback } = meetingWorkCard(meeting, deps.botName);
      deps.meetings.markWrote(meeting.id, { card: deps.card(meeting.threadId, voice.id, root, fallback) ?? "none" });
    } else {
      deps.activity(meeting.threadId, serverLine(language, "server.roomMeetings.noWork"));
      deps.meetings.markWrote(meeting.id, { card: "none" });
    }
  }
  if (!meeting.wrote.recap) {
    if (meeting.spokenLines < RECAP_MIN_LINES) { deps.meetings.markWrote(meeting.id, { recap: "skipped" }); return; }
    deps.meetings.markWrote(meeting.id, { recap: "started" });
    const refused = voice ? deps.recap(meeting, voice.id, recapInstruction(meeting, deps.botName)) : serverLine(language, "server.roomMeetings.noLead");
    if (refused) deps.activity(meeting.threadId, serverLine(language, "server.roomMeetings.noRecap", { reason: refused }));
  }
}

/** The card follows its work: a piece that started gets its link, one that was refused says why. */
export function refreshMeetingCard(deps: MeetingRecordDeps, meeting: MeetingRecord): void {
  const voice = deps.voice(meeting);
  if (!meeting.wrote.card || meeting.wrote.card === "none" || !voice) return;
  const { root, fallback } = meetingWorkCard(meeting, deps.botName);
  deps.card(meeting.threadId, voice.id, root, fallback, meeting.wrote.card);
}
