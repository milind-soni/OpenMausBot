import { z } from "zod";

import type { MeetingBlockerAction, WireGroup, WireMessage } from "../../shared/wire.ts";
import type { MeetingCutOff } from "../../shared/meeting-cut-off.ts";
import type { RequestAuth } from "../request-auth.ts";
import { meetingMinutes } from "../meeting-record.ts";
import { parseSendId } from "../send-idempotency.ts";
import type { MeetingItem, MeetingRecord, MeetingRefusal, RoomMeetings } from "../room-meetings.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface MeetingLineHandlers {
  /** A spoken line for a room meeting: taken only from whoever started it, in its thread, while it is open. */
  meetingLine?(auth: RequestAuth, groupId: string, threadId: string, meetingId: string): { status: number; code: string; error: string } | null;
  /** The meeting took a new spoken line (a retry of the same send is not one). */
  meetingLineTaken?(meetingId: string): void;
  /** The person spoke again in this meeting: what its director was still silently deciding goes with the new line. */
  meetingHearing?(meetingId: string, cutOff?: MeetingCutOff | null): void;
  /** A meeting is going on in this thread: none of its lines is steered into a running turn. */
  meetingOpen?(threadId: string): boolean;
}

export interface RoomMeetingRouteDeps {
  meetings: RoomMeetings;
  group(id: string): GroupRecord | null | undefined;
  /** Why no meeting starts here now (a shared workspace, the spend limit, a restart), or null. */
  refusal(group: GroupRecord): MeetingRefusal | null;
  /** Who is asking, the same for each of their requests. */
  actor(auth: RequestAuth): string;
  sender(auth: RequestAuth): MeetingRecord["starter"]["sender"];
  /** The meeting's thread now exists: who started it may answer its cards. */
  opened(auth: RequestAuth, threadId: string): void;
  groupWire(groupId: string, auth: RequestAuth): WireGroup | null;
  /** Counts of what waits on the person, per bot. */
  openItems?(meeting: MeetingRecord): Record<string, number>;
  /** The app hears the person speaking, mid-line. */
  hearing?(meeting: MeetingRecord): void;
  blocker?(meeting: MeetingRecord, token: string, action: MeetingBlockerAction): MeetingRefusal | { messages: WireMessage[] };
}

const START = /^\/api\/groups\/([\w-]+)\/meetings$/u;
const ONE = /^\/api\/groups\/([\w-]+)\/meetings\/([\w-]+)\/(beat|end|open-items|hearing|blockers)$/u;
const CLIENT = z.string().regex(/^[\w-]{8,80}$/);
const START_BODY = z.object({ sendId: z.string(), title: z.string().max(200), client: CLIENT }).strict();
const CLIENT_BODY = z.object({ client: CLIENT }).strict();
/** `unopened`: the app's microphone never opened, so a meeting with nothing in it leaves no thread. */
const END_BODY = CLIENT_BODY.extend({ unopened: z.literal(true).optional() }).strict();
const BLOCKER_BODY = z.object({
  client: CLIENT, token: z.string().uuid(),
  action: z.union([
    z.object({ pick: z.number().int().positive() }).strict(),
    z.object({ review: z.number().int().positive() }).strict(),
    z.object({ later: z.literal(true) }).strict(),
    z.object({ stop: z.literal(true) }).strict(),
  ]),
}).strict();

const meetingWire = (meeting: MeetingRecord) => ({ id: meeting.id, threadId: meeting.threadId, title: meeting.title, state: meeting.state });

export function createRoomMeetingRoutes(deps: RoomMeetingRouteDeps): RouteHandler {
  const refuse = (json: Parameters<RouteHandler>[0]["json"], res: Parameters<RouteHandler>[0]["res"], refused: MeetingRefusal) =>
    json(res, refused.status, { error: refused.error, code: refused.code });
  const startedBy = (meeting: MeetingRecord, starter: { actor: string; client: string }) =>
    meeting.starter.actor === starter.actor && meeting.starter.client === starter.client;
  return async ({ req, res, path, method, url, auth, json, readBody }) => {
    const start = START.exec(path);
    if (start && method === "POST") {
      const parsed = START_BODY.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: 'body must be {"sendId", "title", "client"}' });
      const sendId = parseSendId(parsed.data.sendId);
      if (!sendId) return json(res, 400, { error: "sendId must be a client-generated id" });
      const group = deps.group(start[1]!);
      if (!group) return json(res, 404, { error: "no such room" });
      if (group.dm) return json(res, 400, { error: "a meeting is held in a room, not a bot-to-bot channel", code: "not_a_room" });
      const actor = deps.actor(auth);
      const again = deps.meetings.openInRoom(group.id);
      const refused = again?.startKey === `${actor}:${sendId}` ? null : deps.refusal(group);
      if (refused) return refuse(json, res, refused);
      const started = deps.meetings.start({ groupId: group.id, title: parsed.data.title, startKey: `${actor}:${sendId}`, starter: { actor, client: parsed.data.client, sender: deps.sender(auth) }, auth });
      if ("status" in started) return refuse(json, res, started);
      if (started.created) deps.opened(auth, started.meeting.threadId);
      const room = deps.groupWire(group.id, auth);
      const task = room?.tasks?.find((candidate) => candidate.threadId === started.meeting.threadId);
      return json(res, started.created ? 201 : 200, { meeting: meetingWire(started.meeting), group: room, task });
    }
    const one = ONE.exec(path);
    if (!one) return PASS;
    const [, groupId, meetingId, action] = one;
    if (action === "open-items") {
      if (method !== "GET") return PASS;
      const meeting = deps.meetings.get(meetingId!);
      if (!meeting || meeting.groupId !== groupId) return json(res, 404, { error: "no such meeting" });
      if (!startedBy(meeting, { actor: deps.actor(auth), client: url.searchParams.get("client") ?? "" })) return json(res, 403, { error: "only whoever started this meeting can read that", code: "not_your_meeting" });
      return json(res, 200, { counts: deps.openItems?.(meeting) ?? {} });
    }
    if (method !== "POST") return PASS;
    if (action === "blockers") {
      const parsed = BLOCKER_BODY.safeParse(await readBody(req));
      if (!parsed.success || !deps.blocker) return json(res, 400, { error: "Invalid meeting choice." });
      const { client, token, action: choice } = parsed.data;
      const meeting = deps.meetings.beat(groupId!, meetingId!, { actor: deps.actor(auth), client });
      if ("status" in meeting) return refuse(json, res, meeting);
      const result = deps.blocker(meeting, token, choice);
      return "messages" in result ? json(res, 200, { ok: true, messages: result.messages }) : refuse(json, res, result);
    }
    const parsed = END_BODY.safeParse(await readBody(req));
    if (!parsed.success) return json(res, 400, { error: 'body must be {"client"}' });
    const starter = { actor: deps.actor(auth), client: parsed.data.client };
    if (action === "beat" || action === "hearing") {
      const beat = deps.meetings.beat(groupId!, meetingId!, starter);
      if ("status" in beat) return refuse(json, res, beat);
      if (action === "hearing") deps.hearing?.(beat);
      return json(res, 200, { meeting: meetingWire(beat) });
    }
    const meeting = deps.meetings.get(meetingId!);
    if (!meeting || meeting.groupId !== groupId) return json(res, 404, { error: "no such meeting" });
    if (!startedBy(meeting, starter)) return json(res, 403, { error: "only whoever started this meeting can end it", code: "not_your_meeting" });
    if (meeting.state === "ended") return json(res, 200, { meeting: meetingWire(meeting) });
    if (parsed.data.unopened && deps.meetings.discard(meeting.id)) return json(res, 200, { discarded: true });
    const ended = deps.meetings.end(meeting.id, "hung_up", auth) ?? meeting;
    const summary = { minutes: meetingMinutes(ended), bots: deps.group(ended.groupId)?.memberIds.length ?? 0, items: ended.items.filter((item) => item.state !== "dropped").length };
    return json(res, 200, { meeting: meetingWire(ended), summary });
  };
}

export interface MeetingWorkRouteDeps {
  meetings: RoomMeetings;
  group(threadId: string): GroupRecord | null | undefined;
  /** A line in the meeting thread for what was saved, so the person sees it while the bot says it. */
  noted(meeting: MeetingRecord, bot: BotRecord, item: MeetingItem, action: "take" | "drop"): void;
}

const WORK_BODY = z.object({
  action: z.enum(["take", "drop"]),
  title: z.string().max(400),
  details: z.string().max(4_000).optional(),
}).strict();

/** The meeting_work tool: a bot takes work for itself, never for another bot (the bearer says who it is), while the
 * meeting it is in is open. */
export function createInternalMeetingWorkRoute(deps: MeetingWorkRouteDeps) {
  return async ({ method, path, req, res, json, readBody, bot, threadId, idle, requireActive }: {
    idle?: boolean;
    method: string; path: string;
    req: Parameters<RouteHandler>[0]["req"]; res: Parameters<RouteHandler>[0]["res"];
    json: Parameters<RouteHandler>[0]["json"]; readBody: Parameters<RouteHandler>[0]["readBody"];
    bot: BotRecord; threadId: string;
    /** Throws when the turn that holds this capability has ended. */
    requireActive(): void;
  }) => {
    if (method !== "POST" || path !== "/api/internal/meeting-work") return PASS;
    const group = deps.group(threadId);
    if (!group || group.dm || !group.memberIds.includes(bot.id)) return json(res, 403, { error: "meeting_work works only for a member of a room meeting, in the meeting's thread." });
    const parsed = WORK_BODY.safeParse(await readBody(req));
    if (!parsed.success) return json(res, 400, { error: 'meeting_work needs {"action": "take" | "drop", "title", "details"}.' });
    requireActive();
    if (idle) return json(res, 403, { error: "You were asked to do nothing on this turn." });
    const done = parsed.data.action === "take"
      ? deps.meetings.take(threadId, bot.id, { title: parsed.data.title, details: parsed.data.details ?? "" })
      : deps.meetings.drop(threadId, bot.id, parsed.data.title);
    if ("status" in done) return json(res, done.status, { error: done.error });
    deps.noted(done.meeting, bot, done.item, parsed.data.action);
    return json(res, 200, parsed.data.action === "take"
      ? { ok: true, saved: done.item.title, note: "Saved. It starts in its own thread when the meeting ends. Confirm in a few words. Omit timing." }
      : { ok: true, dropped: done.item.title });
  };
}
