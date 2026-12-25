import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import type { ResolvedSender } from "../shared/wire.ts";
import type { BlockerQuestion } from "./meeting-blocker-sources.ts";
import type { RequestAuth } from "./request-auth.ts";

/** The app's heartbeat comes every 20 s; a meeting that hears none for this long has lost its app and ends. */
export const MEETING_LOST_MS = 90_000;
export const MEETING_LIMITS = { title: 80, details: 600, perBot: 5, perMeeting: 20, threadTitle: 80 } as const;
/** Ended meetings are kept whole this long, then only what makes their thread a meeting thread. */
const KEEP_WHOLE_MS = 90 * 24 * 60 * 60_000;

export type MeetingState = "open" | "closing" | "ended";
export type MeetingEndReason = "hung_up" | "lost";
export type MeetingItemState = "saved" | "dropped" | "refused" | "thread_made" | "answering" | "sent" | "interrupted";

export interface BlockerRound {
  token: string;
  active: number | null;
  last?: number;
  /** `presented`: heard aloud. `answer`: missing while it is still to be asked, null when left open. `carried`: left open
   * in an earlier meeting of the room and not brought up in this one yet. */
  entries: Array<BlockerQuestion & { presented?: true; answer?: string | null; unavailable?: true; withdrawn?: true; carried?: true }>;
}

export interface MeetingItem {
  n: number;
  botId: string;
  title: string;
  details: string;
  at: number;
  state: MeetingItemState;
  blocker?: BlockerQuestion & { withdrawn?: true };
  threadId?: string;
  reason?: string;
}

/** Who started the meeting: the only one whose lines, beats and end it takes. */
export interface MeetingStarter {
  /** The signed-in person's key, or the app's own client on This computer. */
  actor: string;
  /** Which window: a second window on the same room is refused while this one holds the meeting. */
  client: string;
  sender?: ResolvedSender;
}

export interface MeetingRecord {
  id: string;
  groupId: string;
  threadId: string;
  title: string;
  startKey: string;
  starter: MeetingStarter;
  startedAt: number;
  lastBeatAt: number;
  state: MeetingState;
  endedAt?: number;
  endReason?: MeetingEndReason;
  /** Lines the person spoke that the meeting took, each once. */
  spokenLines: number;
  items: MeetingItem[];
  blockers?: BlockerRound;
  /** Steps of the record already written, so an end taken up again after a restart writes each once. */
  wrote: { ended?: boolean; card?: string; recap?: "started" | "skipped" };
}

export type MeetingRefusal = { status: number; code: string; error: string };

export interface RoomMeetingsDeps {
  dataDir: string;
  now?: () => number;
  /** The meeting's thread, found by its key or made: never the room's current thread. */
  thread(groupId: string, title: string, key: string): { threadId: string } | null;
  /** Stops what still runs or waits in the meeting thread when it ends, its queued spoken lines included. */
  stopThread(groupId: string, threadId: string, meetingId: string): void;
  /** Stops and removes the thread of a meeting that never got going; false when something is in it, or it is the room's
   * only one. */
  removeThread?(meeting: MeetingRecord): boolean;
  /** After the end is saved: start the work and write the record. Called again after a restart until both are done. */
  ended(meeting: MeetingRecord, auth?: RequestAuth): void;
  changed?(meeting: MeetingRecord): void;
}

const FILE = "room-meetings.json";

const refusal = (status: number, code: string, error: string): MeetingRefusal => ({ status, code, error });
const live = (meeting: MeetingRecord) => meeting.state !== "ended";
const inProgress = (item: MeetingItem) => item.state === "saved" || item.state === "thread_made" || item.state === "answering";
const unfinished = (meeting: MeetingRecord) => !meeting.wrote.ended || !meeting.wrote.card || !meeting.wrote.recap
  || meeting.items.some(inProgress);
const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

export function createRoomMeetings(deps: RoomMeetingsDeps) {
  const now = deps.now ?? Date.now;
  const path = join(deps.dataDir, FILE);
  let meetings: MeetingRecord[] = [];
  let unsaved = false;
  /** Ended meetings whose work or record is not finished, with who ended them. */
  const unsettled = new Map<string, RequestAuth | undefined>();

  function load(): void {
    if (!existsSync(path)) return;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { meetings?: MeetingRecord[] };
      meetings = Array.isArray(parsed.meetings) ? parsed.meetings : [];
    } catch (error) {
      console.warn(`room meetings: could not read ${FILE}, starting empty`, error);
      meetings = [];
    }
  }

  /** What the server holds is what counts: a write that fails never leaves a step half done or done twice, and the next
   * change or sweep writes it. */
  function save(): void {
    const cutoff = now() - KEEP_WHOLE_MS;
    meetings = meetings.map((meeting) => meeting.state === "ended" && (meeting.endedAt ?? 0) < cutoff && (meeting.items.length || meeting.blockers)
      && !meeting.items.some(inProgress)
      ? { ...meeting, items: [], blockers: undefined } : meeting);
    try {
      writeFileAtomic(path, JSON.stringify({ version: 1, meetings }, null, 2));
      unsaved = false;
    } catch (error) {
      unsaved = true;
      console.error(`room meetings: could not save ${FILE}; it is tried again`, error);
    }
  }

  load();

  function touch(meeting: MeetingRecord): void {
    save();
    deps.changed?.(meeting);
  }

  const byId = (id: string) => meetings.find((meeting) => meeting.id === id);
  const openIn = (groupId: string) => meetings.find((meeting) => meeting.groupId === groupId && live(meeting));

  function start(input: { groupId: string; title: string; startKey: string; starter: MeetingStarter; auth?: RequestAuth }): { meeting: MeetingRecord; created: boolean } | MeetingRefusal {
    const again = meetings.find((meeting) => meeting.startKey === input.startKey && meeting.groupId === input.groupId);
    if (again && !live(again)) return refusal(409, "meeting_over", "That meeting has already ended.");
    const busy = again ?? openIn(input.groupId);
    if (busy && (busy.starter.actor !== input.starter.actor || busy.starter.client !== input.starter.client)) {
      return refusal(409, "meeting_elsewhere", "This room already has a meeting going in another window.");
    }
    if (again) return { meeting: again, created: false };
    const title = oneLine(input.title, MEETING_LIMITS.threadTitle);
    if (!title) return refusal(400, "bad_title", "A meeting needs a title.");
    const made = deps.thread(input.groupId, title, input.startKey);
    if (!made) return refusal(500, "no_thread", "Couldn't make the meeting's thread.");
    if (busy && !discard(busy.id)) end(busy.id, "hung_up", input.auth);
    const at = now();
    const meeting: MeetingRecord = {
      id: `meeting-${randomUUID()}`, groupId: input.groupId, threadId: made.threadId, title, startKey: input.startKey, starter: input.starter,
      startedAt: at, lastBeatAt: at, state: "open", spokenLines: 0, items: [], wrote: {},
    };
    meetings.push(meeting);
    touch(meeting);
    return { meeting, created: true };
  }

  function owned(meeting: MeetingRecord | undefined, groupId: string, starter: Pick<MeetingStarter, "actor" | "client">): MeetingRecord | MeetingRefusal {
    if (!meeting || meeting.groupId !== groupId) return refusal(404, "no_meeting", "No such meeting.");
    if (meeting.starter.actor !== starter.actor || meeting.starter.client !== starter.client) return refusal(403, "not_your_meeting", "Only whoever started this meeting can do that.");
    return meeting;
  }

  function beat(groupId: string, id: string, starter: Pick<MeetingStarter, "actor" | "client">): MeetingRecord | MeetingRefusal {
    const meeting = owned(byId(id), groupId, starter);
    if ("status" in meeting) return meeting;
    if (meeting.state !== "open") return refusal(409, "meeting_over", "This meeting has ended.");
    meeting.lastBeatAt = now();
    return meeting;
  }

  /** A line spoken in the meeting: taken only from whoever started it, in its own thread, while it is open. A message
   * carries no client, so the person is checked and the window is not. */
  function admitLine(groupId: string, threadId: string, id: string, actor: string): MeetingRecord | MeetingRefusal {
    const meeting = byId(id);
    if (!meeting || meeting.groupId !== groupId) return refusal(404, "no_meeting", "No such meeting.");
    if (meeting.starter.actor !== actor) return refusal(403, "not_your_meeting", "Only whoever started this meeting can do that.");
    if (meeting.threadId !== threadId) return refusal(409, "meeting_thread", "That line belongs to the meeting's own thread.");
    if (meeting.state !== "open") return refusal(409, "meeting_over", "This meeting has ended.");
    meeting.lastBeatAt = now();
    return meeting;
  }

  /** Counted once a spoken line is accepted; a retry of the same send is not counted again (the caller knows). */
  function countLine(id: string): void {
    const meeting = byId(id);
    if (!meeting || meeting.state !== "open") return;
    meeting.spokenLines += 1;
    save();
  }

  /** Ends the meeting once, in order, each step saved: no new lines; what still runs or waits in its thread stops; the
   * work it took is frozen; then the work starts and the record is written. Ending again does nothing. */
  function end(id: string, reason: MeetingEndReason, auth?: RequestAuth): MeetingRecord | null {
    const meeting = byId(id);
    if (!meeting) return null;
    if (meeting.state === "ended") return meeting;
    if (meeting.state === "open") {
      for (const { answer, botId, question, choices, source, withdrawn } of meeting.blockers?.entries ?? []) {
        if (!answer) continue;
        meeting.items.push({
          n: meeting.items.length + 1, botId, title: oneLine(question, MEETING_LIMITS.title),
          details: answer, blocker: { botId, question, choices, source, ...(withdrawn && { withdrawn }) }, state: "saved", at: now(),
        });
      }
      meeting.state = "closing";
      meeting.endReason = reason;
      touch(meeting);
    }
    try { deps.stopThread(meeting.groupId, meeting.threadId, meeting.id); } catch (error) { console.warn("room meetings: could not stop the meeting thread", error); }
    meeting.state = "ended";
    meeting.endedAt = now();
    touch(meeting);
    settle(meeting, auth);
    return meeting;
  }

  /** Forgets an open meeting nobody spoke in, its thread with it. False: it ends the usual way. A question heard in it, or its answer, counts as used. */
  function discard(id: string): boolean {
    const meeting = byId(id);
    if (meeting?.state !== "open" || meeting.spokenLines || meeting.items.length) return false;
    if (meeting.blockers?.entries.some((entry) => entry.answer || (entry.presented && !entry.carried)) || !deps.removeThread?.(meeting)) return false;
    meetings = meetings.filter((one) => one !== meeting);
    meeting.state = "ended";
    touch(meeting);
    return true;
  }

  function settle(meeting: MeetingRecord, auth?: RequestAuth): void {
    try {
      deps.ended(meeting, auth);
      unsettled.delete(meeting.id);
    } catch (error) {
      unsettled.set(meeting.id, auth);
      console.warn("room meetings: could not finish an ended meeting; it is tried again", error);
    }
  }

  /** Ends every meeting whose app has gone quiet, or forgets it when it was never used, and finishes what failed before. */
  function sweep(): void {
    if (unsaved) save();
    for (const [id, auth] of unsettled) settle(byId(id)!, auth);
    const cutoff = now() - MEETING_LOST_MS;
    for (const meeting of meetings.filter((one) => one.state === "open" && one.lastBeatAt < cutoff)) {
      if (!discard(meeting.id)) end(meeting.id, "lost");
    }
  }

  /** After a restart: an open meeting gets one more wait for its app's beat; one caught closing ends now; an ended one
   * whose work or record is unfinished is taken up again. */
  function restore(): void {
    const at = now();
    for (const meeting of meetings) {
      if (meeting.state === "open") meeting.lastBeatAt = at;
      else if (meeting.state === "closing") end(meeting.id, meeting.endReason ?? "lost");
      else if (unfinished(meeting)) {
        for (const item of meeting.items) {
          if (item.state === "answering") updateItem(meeting.id, item.n, { state: "interrupted" });
        }
        settle(meeting);
      }
    }
  }

  function take(threadId: string, botId: string, input: { title: string; details: string }): { item: MeetingItem; meeting: MeetingRecord } | MeetingRefusal {
    const meeting = meetings.find((one) => one.threadId === threadId && one.state === "open");
    if (!meeting) return refusal(409, "meeting_over", "This meeting is over, so there is no work to take now. Say what you would do instead.");
    const title = oneLine(input.title, MEETING_LIMITS.title);
    if (!title) return refusal(400, "bad_title", "meeting_work take needs a short title.");
    const details = input.details.trim().slice(0, MEETING_LIMITS.details);
    const kept = [...meeting.items.filter((item) => item.state !== "dropped"), ...(meeting.blockers?.entries.filter(q => q.answer) ?? [])];
    if (kept.length >= MEETING_LIMITS.perMeeting) return refusal(409, "too_many", `This meeting already holds ${MEETING_LIMITS.perMeeting} pieces of work.`);
    if (kept.filter((item) => item.botId === botId).length >= MEETING_LIMITS.perBot) return refusal(409, "too_many", `You already took ${MEETING_LIMITS.perBot} pieces of work in this meeting.`);
    const item: MeetingItem = { n: meeting.items.length + 1, botId, title, details, at: now(), state: "saved" };
    meeting.items.push(item);
    save();
    if (unsaved) {
      meeting.items.pop();
      return refusal(503, "save_failed", "Could not save this task. Try again once storage is available.");
    }
    deps.changed?.(meeting);
    return { item, meeting };
  }

  function drop(threadId: string, botId: string, title: string): { item: MeetingItem; meeting: MeetingRecord } | MeetingRefusal {
    const meeting = meetings.find((one) => one.threadId === threadId && one.state === "open");
    if (!meeting) return refusal(409, "meeting_over", "This meeting is over; its work is already decided.");
    const wanted = oneLine(title, MEETING_LIMITS.title).toLocaleLowerCase();
    const mine = meeting.items.filter((item) => item.botId === botId && item.state === "saved");
    const item = mine.find((one) => one.title.toLocaleLowerCase() === wanted) ?? (mine.length === 1 && !wanted ? mine[0] : undefined);
    if (!item) return refusal(404, "no_item", mine.length ? `You took: ${mine.map((one) => `"${one.title}"`).join(", ")}. Drop one by its exact title.` : "You have taken no work in this meeting.");
    item.state = "dropped";
    touch(meeting);
    return { item, meeting };
  }

  function updateItem(id: string, n: number, patch: Partial<Pick<MeetingItem, "state" | "threadId" | "reason">>): MeetingItem | null {
    const meeting = byId(id);
    const item = meeting?.items.find((one) => one.n === n);
    if (!meeting || !item) return null;
    Object.assign(item, patch);
    touch(meeting);
    return item;
  }

  function markWrote(id: string, step: Partial<MeetingRecord["wrote"]>): void {
    const meeting = byId(id);
    if (!meeting) return;
    meeting.wrote = { ...meeting.wrote, ...step };
    save();
  }

  return {
    start, beat, admitLine, countLine, end, discard, sweep, restore, take, drop, updateItem, markWrote,
    saveBlockers(meeting: MeetingRecord, round: BlockerRound) {
      if (meeting.state !== "open") return;
      meeting.blockers = round;
      save();
    },
    /** What the person heard in this room's ended meetings and has not answered since. */
    leftOpen(groupId: string): BlockerRound["entries"] {
      const latest = new Map<string, BlockerRound["entries"][number]>();
      for (const meeting of meetings) {
        if (meeting.groupId !== groupId || meeting.state !== "ended") continue;
        for (const entry of meeting.blockers?.entries ?? []) {
          const { threadId, messageId, textHash } = entry.source;
          if (entry.presented && !entry.unavailable) latest.set(JSON.stringify([threadId, messageId, textHash]), entry);
        }
      }
      return [...latest.values()].filter(entry => !entry.answer);
    },
    workInRoom(groupId: string) {
      return meetings.filter(m => m.groupId === groupId && m.state === "ended").reverse()
        .flatMap(m => m.items.flatMap(item => item.threadId && item.state === "sent" && !item.blocker
          ? [{ botId: item.botId, threadId: item.threadId }] : []));
    },
    get: byId,
    /** The meeting going on in this thread, if one is. */
    openInThread: (threadId: string) => meetings.find((meeting) => meeting.threadId === threadId && live(meeting)),
    /** Whether a meeting was ever held in this thread: such a thread stays at the Ask level for good. */
    isMeetingThread: (threadId: string) => meetings.some((meeting) => meeting.threadId === threadId),
    byThread: (threadId: string) => meetings.find((meeting) => meeting.threadId === threadId),
    openInRoom: openIn,
  };
}

export type RoomMeetings = ReturnType<typeof createRoomMeetings>;
