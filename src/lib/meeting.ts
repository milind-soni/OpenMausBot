import { track } from "@/lib/analytics";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError, type Action, type AppState, type Group, type Message } from "@/state/store";
import { callThread, currentCall, endCall, onCallChange, startCall } from "./call";
import { randomUuid } from "./random-uuid";
import { openRoomThreadThen } from "./room-feed";
import { UNSPACED } from "../../shared/unspaced-script";
import type { MeetingBlockerAction, MeetingBlockersView } from "../../shared/wire";

export interface OpenMeeting {
  id: string;
  groupId: string;
  threadId: string;
}

type Started = { meeting: { id: string; threadId: string }; group?: Partial<Group> & { id: string } };
/** `summary` only from the request that ended the meeting. */
type Ended = { summary?: { minutes: number; bots: number; items: number }; discarded?: true };
type MeetingStore = { dispatch: (action: Action) => void; state: () => Pick<AppState, "config" | "groups" | "forkPanel"> };

const BEAT_MS = 20_000;
/** This window, so a second window on the same room is told the meeting is held elsewhere. */
const client = `window-${randomUuid()}`;

let open: OpenMeeting | null = null;
let endedThread: string | null = null;
/** The open meeting while the Mac app has not opened its microphone yet: ended like this, it leaves no thread behind. */
let unheard: { id: string; store: MeetingStore } | null = null;
/** The latest start asked for: an earlier one still on its way to the server is no longer wanted. */
let starting: { groupId: string } | null = null;
let beat: ReturnType<typeof setInterval> | null = null;

export function openMeeting(): OpenMeeting | null {
  return open;
}

/** The thread of the last meeting this window held, once it is over. */
export function endedMeetingThread(): string | null {
  return endedThread;
}

/** The microphone is open for this meeting. */
export function meetingHeard(id: string): void {
  if (unheard?.id === id) unheard = null;
}

export function meetingTitle(now: Date, locale = intlLocale()): string {
  return t("call.group.threadTitle", { date: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(now) });
}

const path = (meeting: Pick<OpenMeeting, "id" | "groupId">, action: "beat" | "end" | "hearing" | "blockers") => `/api/groups/${meeting.groupId}/meetings/${meeting.id}/${action}`;

export async function answerMeetingBlocker(meeting: OpenMeeting, token: string, action: MeetingBlockerAction): Promise<Message[]> {
  if (open !== meeting) return [];
  const reply = await api<{ messages?: Message[] }>(path(meeting, "blockers"), { method: "POST", body: JSON.stringify({ client, token, action }) });
  return open === meeting ? reply.messages ?? [] : [];
}

function finish(): void {
  const meeting = open;
  if (!meeting) return;
  const silent = unheard;
  open = unheard = null;
  endedThread = silent ? null : meeting.threadId;
  if (beat) clearInterval(beat);
  beat = null;
  void api<Ended>(path(meeting, "end"), { method: "POST", body: JSON.stringify({ client, ...(silent ? { unopened: true } : {}) }) })
    .then(({ summary, discarded }) => {
      if (discarded && silent?.store.state().forkPanel?.threadId === meeting.threadId) silent.store.dispatch({ type: "closeForkPanel" });
      if (summary) track("meeting_ended", { botCount: summary.bots, minutes: summary.minutes, itemsTaken: summary.items });
    })
    .catch(() => {});
}

onCallChange(() => {
  if (open && (currentCall() !== open.groupId || callThread() !== open.threadId)) finish();
});

function refusal(error: unknown): string {
  const code = error instanceof ApiError ? error.body?.code : undefined;
  if (code === "meeting_elsewhere") return t("call.group.meetingElsewhere");
  if (code === "meetings_local_only") return t("call.group.meetingUnavailable");
  if (error instanceof ApiError && (code === "restarting" || code === "spend_cap")) return error.message;
  return t("call.group.meetingFailed");
}

/** Starts a meeting in `group`, opens its thread and starts the call there. A second press while it starts does nothing. */
export async function startMeeting(group: Pick<Group, "id">, store: MeetingStore): Promise<void> {
  if (starting?.groupId === group.id || open?.groupId === group.id) return;
  const mine = starting = { groupId: group.id };
  try {
    const made = await api<Started>(`/api/groups/${group.id}/meetings`, {
      method: "POST",
      body: JSON.stringify({ sendId: `meeting-${randomUuid()}`, title: meetingTitle(new Date()), client }),
    });
    if (made.group) store.dispatch({ type: "groupPatched", group: made.group });
    if (starting !== mine) {
      void api(path({ id: made.meeting.id, groupId: group.id }, "end"), { method: "POST", body: JSON.stringify({ client, unopened: true }) }).catch(() => {});
      return;
    }
    if (open) finish();
    const started = open = { id: made.meeting.id, groupId: group.id, threadId: made.meeting.threadId };
    unheard = globalThis.window?.ogb?.roomSpeech ? { id: started.id, store } : null;
    beat = setInterval(() => {
      const meeting = open;
      if (!meeting) return;
      void api(path(meeting, "beat"), { method: "POST", body: JSON.stringify({ client }) }).catch((error) => {
        if (error instanceof ApiError && error.status >= 400 && error.status < 500 && open === meeting) {
          endCall(meeting.groupId);
          store.dispatch({ type: "error", message: t("call.turns.endedByItself") });
        }
      });
    }, BEAT_MS);
    openRoomThreadThen(store.dispatch, store.state(), group.id, made.meeting.threadId, (id) => store.dispatch({ type: "select", id }),
      // The call shows only in its own thread, so without that thread nobody could see or end it.
      () => { if (open === started) endCall(group.id); });
    startCall(group.id, made.meeting.threadId);
  } catch (error) {
    if (starting === mine) store.dispatch({ type: "error", message: refusal(error) });
  } finally {
    if (starting === mine) starting = null;
  }
}

/** Says whether a line can still be spoken in the meeting: false once the server has ended it. */
export function meetingOver(error: unknown): boolean {
  return error instanceof ApiError && error.body?.code === "meeting_over";
}

const HEARING_EVERY_MS = 1_200;
let lastHearing = 0;

/** Tells the meeting the person is speaking, mid-line: a reply still being decided waits for the rest. */
export function meetingHearing(meeting: OpenMeeting, firstPartial: boolean): void {
  const now = Date.now();
  if (open !== meeting || (!firstPartial && now - lastHearing < HEARING_EVERY_MS)) return;
  lastHearing = now;
  void api(path(meeting, "hearing"), { method: "POST", body: JSON.stringify({ client }) }).catch(() => {});
}

const SPOKEN_WORDS = 40;

/** The first words of a text that has more than `count`; undefined for one that has not. */
function firstWords(text: string, count: number): string | undefined {
  if (!UNSPACED.test(text)) {
    const words = text.split(/\s+/);
    return words.length > count ? words.slice(0, count).join(" ") : undefined;
  }
  let words = 0;
  for (const { index, isWordLike } of new Intl.Segmenter(undefined, { granularity: "word" }).segment(text)) {
    if (isWordLike && ++words > count) return text.slice(0, index);
  }
}

export function blockerSummary(view: MeetingBlockersView, spoken = false) {
  const closed = view.results.filter(result => result.withdrawn).length;
  const answered = view.results.filter(result => result.answer !== null && !result.withdrawn).length;
  const counts = { answered, closed, open: view.total - answered - closed };
  if (closed) return t(spoken ? "call.group.blocker.wrapClosed" : "call.group.blocker.summaryClosed", counts);
  return t(spoken ? "call.group.blocker.wrap" : "call.group.blocker.summary", counts);
}

/** What the call reads of a reply: all of a short one; of a long one its first sentences, then where the rest is. */
export function spokenReply(text: string, name: string, blockers?: MeetingBlockersView): string {
  if (blockers?.current) return t("call.group.blocker.spoken", { name, question: text });
  if (blockers?.total && !blockers.continuing) return spokenReply(text, name) + " " + blockerSummary(blockers, true);
  const head = firstWords(text.trim(), SPOKEN_WORDS);
  if (head === undefined) return text.trim();
  const sentences = head.match(/^[\s\S]*(?:[.!?](?=\s|$)|[。！？])/u)?.[0];
  return `${sentences && sentences.length >= head.length / 3 ? sentences : `${head}…`} ${t("call.group.restInThread", { name })}`;
}

/** The members with something waiting on the person in their other conversations; empty when that can't be read. */
export async function meetingOpenItems(meeting: OpenMeeting): Promise<string[]> {
  try {
    const answer = await api<{ counts?: Record<string, number> }>(`/api/groups/${meeting.groupId}/meetings/${meeting.id}/open-items?client=${encodeURIComponent(client)}`);
    return Object.entries(answer.counts ?? {}).filter(([, count]) => count > 0).map(([botId]) => botId);
  } catch {
    return [];
  }
}
