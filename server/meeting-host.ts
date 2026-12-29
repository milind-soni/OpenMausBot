import { createAgentCard } from "./chat-widgets.ts";
import { answerOwners, askOwners, type OwnerQuestion } from "./meeting-clarification.ts";
import { needsFacilitator, needsSplitClarification } from "./meeting-facilitator.ts";
import { meetingRouteRefused } from "./meeting-fence.ts";
import { createMeetingBrain, DIRECTOR_WRITE_MS, type MeetingBrain } from "./meeting-brain.ts";
import { activeBlocker, createMeetingBlockers } from "./meeting-blockers.ts";
import { stillOpen, type BlockerSources } from "./meeting-blocker-sources.ts";
import type { DirectorMember, DirectorRoom } from "./meeting-director.ts";
import { meetingOpenItemCounts, meetingOpenItems, type OpenItemSources } from "./meeting-open-items.ts";
import { refreshMeetingCard, writeMeetingRecord, type MeetingRecordDeps } from "./meeting-record.ts";
import { meetingPick } from "./decider/meeting-routing.ts";
import type { Decider } from "./decider/index.ts";
import { routeMeetingLine } from "./meeting-router.ts";
import { meetingLines, meetingRoster, meetingRouteHistory, planMeetingLine, type MeetingNote } from "./meeting-turn.ts";
import { dispatchMeetingWork, type MeetingWorkDeps } from "./meeting-work.ts";
import type { RequestAuth } from "./request-auth.ts";
import { roomLeadId } from "./room-steer-addressee.ts";
import { createRoomMeetings, MEETING_LIMITS, type MeetingRecord, type MeetingRefusal } from "./room-meetings.ts";
import { createInternalMeetingWorkRoute, createRoomMeetingRoutes } from "./routes/room-meeting.ts";
import { conversationLanguage, serverLine } from "./server-lines.ts";
import type { SideJobText } from "./side-jobs.ts";
import type { TextSession } from "./contracts.ts";
import type { BotRecord, GroupDefaultResponder, GroupRecord, Store } from "./store.ts";
import type { MeetingCutOff } from "../shared/meeting-cut-off.ts";
import type { MeetingBlockersView, WireGroup } from "../shared/wire.ts";

/** How long the person's own AI may take to pick who answers before the fallback answers instead. */
export const MEETING_ROUTE_DEADLINE_MS = 7_000;
/** The recap runs under the meeting's rules for this long after the end. */
const RECAP_FENCE_MS = 5 * 60_000;

type MeetingRound = {
  responders: BotRecord[];
  idleIds?: string[];
  parts?: Map<string, string[]>;
  /** The director already answered the line and recorded its work; these bots only answer a question put to them. */
  consult?: boolean;
  after?: () => void;
};
type SpokenPlan = MeetingRound & { route: ((signal: AbortSignal) => Promise<MeetingRound | "cancelled">) | null };
/** Says who answers a line, from the room's active members and those of them that can take a turn. */
export type MeetingPlanner = (members: BotRecord[], routable: BotRecord[]) => SpokenPlan;

export interface MeetingHostDeps {
  decision?: () => Decider | null;
  dataDir: string;
  store: Pick<Store, "group" | "groupByThread" | "groupTaskByThread" | "groupTasks" | "createGroupTask" | "deleteGroupTasks" | "createTask" | "messagesFor" | "activePath" | "botByThread" | "appendMessage" | "patchMessage" | "bot">;
  /** Why no meeting starts in this room now: a shared workspace, the spend limit, a restart. */
  startRefusal(group: GroupRecord): MeetingRefusal | null;
  actor(auth: RequestAuth): string;
  sender(auth: RequestAuth): MeetingRecord["starter"]["sender"];
  /** Records who started a thread, so they may answer its cards and stop its work. */
  threadStarted(threadId: string, auth: RequestAuth | null, meeting: MeetingRecord | null): void;
  groupWire(groupId: string, auth: RequestAuth): WireGroup | null;
  broadcastRoom(groupId: string): void;
  stopThread(groupId: string, threadId: string, meetingId: string): void;
  /** Whether the room or the bot is on hold. */
  held(groupId: string, botId: string): boolean;
  /** Why this bot may not start a turn now (the spend limit, a usage cap), or null. */
  capRefusal(botId: string, language: string | undefined): string | null;
  /** One turn in this thread on this line: for exactly this bot, or in a running meeting for whoever its plan names.
   * Throws when it cannot start. */
  turn(input: { groupId: string; threadId: string; text: string; sendId?: string; sender: MeetingRecord["starter"]["sender"] }
    & ({ botId: string } | { meetingId: string; plan: MeetingPlanner })): void;
  /** Starts a bot's turn on a piece of meeting work, in that bot's own chat. Throws when it cannot start. */
  work(input: { botId: string; threadId: string; text: string; sendId: string; sender: MeetingRecord["starter"]["sender"] }): Promise<unknown>;
  answerQuestion(input: { auth: RequestAuth; threadId: string; requestId: string; behavior: "answer"; message: string }): Promise<{ ok: boolean }>;
  /** The person's own AI for a short question, on this bot's engine, or null when that engine has none. */
  writer(botId: string): Pick<SideJobText, "generateText"> | null;
  userName(threadId: string): string;
  openItems?: OpenItemSources;
  /** The meeting director's engine, on a bot of the room: a warm conversation where that engine keeps one, else one
   * answer per call. */
  director?: {
    session(botId: string, system: string): TextSession | null;
    writer(botId: string): Pick<SideJobText, "generateText"> | null;
  };
  /** What the bot did lately in conversations a meeting in this thread may be told of, newest first. */
  recent?(botId: string, meetingThreadId: string): string[];
}

/** Marks a room thread as made for a meeting, on the thread itself. */
const MEETING_THREAD = "meeting:";

export function createMeetingHost(deps: MeetingHostDeps) {
  const { store } = deps;
  const questions = new Map<string, OwnerQuestion & { messageId: string }>();
  function membersOf(meeting: MeetingRecord): BotRecord[] {
    const ids = store.group(meeting.groupId)?.memberIds ?? [];
    return ids.map((id) => store.bot(id)).filter((bot): bot is BotRecord => Boolean(bot && !bot.hidden));
  }
  function lead(meeting: MeetingRecord): { id: string; name: string } | null {
    const responder = store.group(meeting.groupId)?.defaultResponder;
    const leadId = responder && roomLeadId(responder);
    const members = membersOf(meeting);
    const chosen = members.find((bot) => bot.id === leadId) ?? members[0];
    return chosen ? { id: chosen.id, name: chosen.name } : null;
  }
  function madeForMeeting(threadId: string): boolean {
    const room = store.groupByThread(threadId);
    return Boolean(room && store.groupTaskByThread(room.id, threadId)?.creationKey?.startsWith(MEETING_THREAD));
  }
  const botName = (botId: string) => store.bot(botId)?.name ?? botId;
  const activity = (threadId: string, line: string) => {
    store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: line, ok: false } });
  };

  const card: MeetingRecordDeps["card"] = (threadId, botId, root, fallback, messageId) => {
    const bot = store.bot(botId);
    if (!bot) return null;
    const input = { widget: root, fallback_text: fallback, ...(messageId ? { tool: "update_widget", widget_id: messageId } : { tool: "show_widget" }) };
    const result = createAgentCard({ store, bot, threadId, serverCard: true, input });
    return result.ok ? result.messageId : null;
  };

  const say = (threadId: string, botId: string | undefined, text: string, meetingBlockers?: MeetingBlockersView) => {
    const bot = botId ? store.bot(botId) : undefined;
    return store.appendMessage(threadId, { role: "bot", kind: "text", text, turnTerminal: true, ...(meetingBlockers ? { meetingBlockers } : {}), ...(bot ? { from: { botId: bot.id, name: bot.name, color: bot.color } } : {}) });
  };
  const recordDeps: MeetingRecordDeps = {
    meetings: { markWrote: (id, step) => meetings.markWrote(id, step) },
    voice: lead,
    botName,
    activity: (threadId, line) => activity(threadId, line),
    say,
    card,
    recap: (meeting, botId, text) => {
      const why = unavailable(meeting.groupId, botId);
      if (why) return serverLine(conversationLanguage(meeting.threadId), why, { bot: botName(botId) });
      try {
        deps.turn({ groupId: meeting.groupId, threadId: meeting.threadId, botId, text, sender: { name: serverLine(conversationLanguage(meeting.threadId), "server.roomMeetings.recapSender") } });
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  };

  function unavailable(groupId: string, botId: string) {
    const room = store.group(groupId), bot = store.bot(botId);
    if (!room || !bot || !room.memberIds.includes(botId)) return "server.roomMeetings.refusal.gone";
    if (bot.hidden) return "server.roomMeetings.refusal.archived";
    if (bot.home) return "server.roomMeetings.refusal.elsewhere";
    return deps.held(groupId, botId) ? "server.roomMeetings.refusal.held" : null;
  }
  const workRefusal: MeetingWorkDeps["refusal"] = (groupId, botId, language) => {
    const why = unavailable(groupId, botId);
    return why ? serverLine(language, why, { bot: botName(botId) }) : deps.capRefusal(botId, language);
  };

  function sources(meeting: MeetingRecord): BlockerSources {
    return {
      cards: () => deps.openItems?.cards() ?? [],
      work: () => meetings.workInRoom(meeting.groupId),
      waiting: (botId) => deps.openItems ? meetingOpenItems(deps.openItems, meeting.threadId, botId).filter(item => item.needsYou).map(item => item.threadId) : [],
      reads: (id) => id !== meeting.threadId && Boolean(deps.openItems?.reaches(meeting.threadId, id)),
      owner: (id) => store.botByThread(id)?.id,
      messages: (id) => store.activePath(id),
      redact: (text) => deps.openItems!.redact(text),
    };
  }

  const workDeps: MeetingWorkDeps = {
    meetings: { updateItem: (id, n, patch) => meetings.updateItem(id, n, patch) },
    thread: (botId, title, key) => store.bot(botId)?.tasks?.find((task) => task.creationKey === key)
      ?? store.createTask(botId, title, false, undefined, undefined, undefined, undefined, undefined, undefined, key),
    messagesFor: (threadId) => store.messagesFor(threadId),
    refusal: workRefusal,
    stillOpen: (meeting, question) => stillOpen(sources(meeting), question),
    answerQuestion: deps.answerQuestion,
    recordWithdrawal: ({ threadId, text, sendId, meeting }) => {
      store.appendMessage(threadId, { role: "user", kind: "text", text, sendId, sender: meeting.starter.sender });
    },
    refresh: (meeting) => refreshMeetingCard(recordDeps, meeting),
    opened: (threadId, meeting) => deps.threadStarted(threadId, null, meeting),
    start: ({ meeting, botId, threadId, text, sendId }) => deps.work({ botId, threadId, text, sendId, sender: meeting.starter.sender }),
  };

  const brains = new Map<string, MeetingBrain>();
  const onCall = (meeting: MeetingRecord) => meetingRoster(membersOf(meeting)).filter((bot) => !deps.held(meeting.groupId, bot.id));
  const blockers = createMeetingBlockers({
    sources, seats: onCall,
    earlier: (meeting) => meetings.leftOpen(meeting.groupId),
    save: (meeting, round) => meetings.saveBlockers(meeting, round),
    say: (meeting, botId, text, view) => say(meeting.threadId, botId, text, view),
    click: (meeting, text) => store.appendMessage(meeting.threadId, { role: "user", kind: "text", text, sender: meeting.starter.sender }),
  });
  const directorId = (meeting: MeetingRecord) => {
    const present = onCall(meeting), first = lead(meeting)?.id;
    return present.find(bot => bot.id === first)?.id ?? present[0]?.id;
  };

  function directorRoom(meeting: MeetingRecord): DirectorRoom {
    const present = onCall(meeting);
    const here = new Set(present.map((bot) => bot.id));
    const members: DirectorMember[] = present.map((bot) => {
      const items = deps.openItems ? meetingOpenItems(deps.openItems, meeting.threadId, bot.id) : [];
      return {
        id: bot.id, name: bot.name, role: [bot.title, bot.description].map((part) => part?.trim()).filter(Boolean).join(". "),
        waiting: items.filter((item) => item.needsYou).map((item) => item.text),
        pending: items.filter((item) => !item.needsYou).map((item) => item.text),
        recent: deps.recent?.(bot.id, meeting.threadId) ?? [],
      };
    });
    const away = membersOf(meeting).filter((bot) => !here.has(bot.id)).map((bot) => ({
      name: bot.name, why: bot.home ? "lives in another place" : "on hold",
    }));
    return { person: deps.userName(meeting.threadId), room: store.group(meeting.groupId)?.name, members, away, canReviewBlockers: true };
  }

  function dropped(meeting: MeetingRecord, botId: string, title: string): boolean | "asked" {
    const mine = meeting.items.filter((item) => item.botId === botId && item.state === "saved");
    if (!mine.length) return false;
    const words = (text: string) => new Set(text.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
    const wanted = words(title);
    const overlap = (other: string) => {
      const own = words(other);
      return [...wanted].filter((word) => own.has(word)).length / Math.max(1, Math.min(wanted.size, own.size));
    };
    const exact = mine.find((item) => item.title.toLocaleLowerCase() === title.toLocaleLowerCase());
    const closest = [...mine].sort((a, b) => overlap(b.title) - overlap(a.title))[0];
    const item = exact ?? (closest && overlap(closest.title) >= 0.5 ? closest : undefined);
    if (!item) {
      say(meeting.threadId, botId, serverLine(conversationLanguage(meeting.threadId), "server.roomMeetings.askDrop", { list: mine.map((one) => one.title).join(", ") }));
      return "asked";
    }
    const done = meetings.drop(meeting.threadId, botId, item.title);
    if ("status" in done) return false;
    activity(meeting.threadId, serverLine(conversationLanguage(meeting.threadId), "server.roomMeetings.dropped", { bot: botName(botId), title: item.title }));
    return true;
  }

  /** Puts a line to the room while the meeting runs. */
  function putToRoom(meeting: MeetingRecord, text: string, sender: MeetingRecord["starter"]["sender"], plan: MeetingPlanner): void {
    try {
      deps.turn({ groupId: meeting.groupId, threadId: meeting.threadId, meetingId: meeting.id, text, sender, plan });
    } catch (error) {
      console.warn("room meetings: a line could not be put to the room", error);
    }
  }

  function consult(meeting: MeetingRecord, botId: string, question: string): void {
    const sender = { name: serverLine(conversationLanguage(meeting.threadId), "server.roomMeetings.recapSender") };
    putToRoom(meeting, question, sender, (_members, routable) => ({
      responders: routable.filter((bot) => bot.id === botId), route: null, parts: new Map([[botId, [question]]]), consult: true,
    }));
  }

  /** The director failed on a line it had held for more: it goes to whoever is named in it, as any other failed line. */
  function unanswered(meeting: MeetingRecord, text: string): void {
    const room = store.group(meeting.groupId);
    if (!room || meeting.state !== "open" || blockers.hear(meeting, text)) return;
    putToRoom(meeting, text, meeting.starter.sender, (members, routable) =>
      planByName(meeting.threadId, text, members, routable, room.defaultResponder, room.name));
  }

  function brainFor(meeting: MeetingRecord): MeetingBrain | null {
    const director = deps.director;
    if (!director || meeting.state !== "open") return null;
    const found = brains.get(meeting.id);
    if (found) return found;
    const current = () => meetings.get(meeting.id) ?? meeting;
    const brain = createMeetingBrain({
      blockers: blockers.forDirector(current),
      open: (system) => {
        const id = directorId(current());
        const session = id && director.session(id, system);
        if (!session) return null;
        return {
          ask: (prompt, options) => session.ask(prompt, options),
          get closed() { return directorId(current()) !== id || session.closed; },
          close: () => session.close(),
        };
      },
      write: (prompt, signal) => {
        const id = directorId(current());
        const writer = id && director.writer(id);
        if (!writer) return Promise.reject(new Error("no engine in this room can direct a meeting"));
        return writer.generateText(prompt, { signal, finalTextOnly: true, maxOutputTokens: 1_500, timeoutMs: DIRECTOR_WRITE_MS });
      },
      room: () => directorRoom(current()),
      language: () => conversationLanguage(meeting.threadId),
      lines: () => meetingLines(store.messagesFor(meeting.threadId), deps.userName(meeting.threadId)),
      tasks: () => current().items.filter((item) => item.state === "saved").map((item) => ({ botId: item.botId, title: item.title })),
      say: (botId, text) => say(meeting.threadId, botId, text).id,
      take: (botId, title, brief) => {
        const taken = meetings.take(meeting.threadId, botId, { title, details: brief });
        if ("status" in taken) return false;
        activity(meeting.threadId, serverLine(conversationLanguage(meeting.threadId), "server.roomMeetings.took", { bot: botName(botId), title: taken.item.title }));
        return true;
      },
      drop: (botId, title) => dropped(current(), botId, title),
      consult: (botId, question) => consult(meeting, botId, question),
      unanswered: (text) => unanswered(current(), text),
      limits: { title: MEETING_LIMITS.title, brief: MEETING_LIMITS.details },
      log: (line) => console.warn(line),
    });
    brains.set(meeting.id, brain);
    return brain;
  }

  function forget(meeting: MeetingRecord): void {
    brains.get(meeting.id)?.close();
    brains.delete(meeting.id);
    questions.delete(meeting.threadId);
  }

  const meetings = createRoomMeetings({
    dataDir: deps.dataDir,
    thread: (groupId, title, startKey) => {
      const key = MEETING_THREAD + startKey;
      const found = store.groupTasks(groupId).find((task) => task.creationKey === key) ?? store.createGroupTask(groupId, title, false, key);
      return found ? { threadId: found.threadId } : null;
    },
    stopThread: deps.stopThread,
    removeThread: (meeting) => {
      if (store.messagesFor(meeting.threadId).length || store.groupTasks(meeting.groupId).length < 2) return false;
      forget(meeting);
      deps.stopThread(meeting.groupId, meeting.threadId, meeting.id);
      try {
        return Boolean(store.deleteGroupTasks(meeting.groupId, [meeting.threadId])?.deleted.length);
      } catch (error) {
        console.warn("room meetings: could not remove an unused meeting thread", error);
        return false;
      }
    },
    ended: (meeting, auth) => {
      forget(meeting);
      dispatchMeetingWork(workDeps, meeting, auth);
      writeMeetingRecord(recordDeps, meeting);
      refreshMeetingCard(recordDeps, meeting);
    },
    changed: (meeting) => {
      if (meeting.state === "open" && !brains.has(meeting.id)) void brainFor(meeting)?.prepare().catch(() => {});
      deps.broadcastRoom(meeting.groupId);
    },
  });

  function noteLine(threadId: string, note: MeetingNote): void {
    const language = conversationLanguage(threadId);
    const text = note.kind === "shared-name"
      ? serverLine(language, "server.roomMeetings.sharedName", { name: note.name })
      : serverLine(language, "server.roomMeetings.notHere", { bot: note.bot });
    store.appendMessage(threadId, { role: "bot", kind: "text", text, turnTerminal: true });
  }

  function plan(threadId: string, text: string, members: readonly BotRecord[], routable: readonly BotRecord[], responder: GroupDefaultResponder, roomName: string, replyToId?: string): SpokenPlan {
    const meeting = meetings.openInThread(threadId);
    const brain = meeting && brainFor(meeting);
    if (meeting && replyToId) {
      const previous = store.messagesFor(threadId).find(line => line.id === replyToId)?.meetingBlockers;
      if (previous && previous.token !== meeting.blockers?.token) return { responders: [], route: null };
    }
    if (meeting && !brain && blockers.hear(meeting, text)) return { responders: [], route: null };
    const lineId = store.messagesFor(threadId).at(-1)?.id;
    if (!brain || !lineId) return planByName(threadId, text, members, routable, responder, roomName);
    brain.hearing();
    const route = async (signal: AbortSignal): Promise<MeetingRound | "cancelled"> => {
      const outcome = await brain.hear(lineId, text, signal);
      if (outcome.kind === "cancelled" || signal.aborted) return "cancelled";
      if (outcome.kind === "failed") {
        if (outcome.reason !== "no_model") console.warn(`room meetings: the director could not take a line (${outcome.reason})`);
        if (blockers.hear(meeting, outcome.text)) return { responders: [] };
        const byName = planByName(threadId, outcome.text, members, routable, responder, roomName);
        return byName.route ? byName.route(signal) : byName;
      }
      const present = new Map(meetingRoster(routable).map((bot) => [bot.id, bot]));
      const asked = outcome.consults.filter((one) => present.has(one.botId));
      return { responders: asked.map((one) => present.get(one.botId)!), parts: new Map(asked.map((one) => [one.botId, [one.question]])), consult: true };
    };
    return { responders: [], route };
  }

  function planByName(threadId: string, text: string, members: readonly BotRecord[], routable: readonly BotRecord[], responder: GroupDefaultResponder, roomName: string): SpokenPlan {
    const meeting = meetings.openInThread(threadId);
    const current = meeting && activeBlocker(meeting);
    if (current) {
      blockers.unclear(meeting);
      return { responders: [], route: null };
    }
    const lines = store.messagesFor(threadId);
    const before = lines.at(-1)?.role === "user" ? lines.slice(0, -1) : lines;
    const roster = meetingRoster(routable);
    const pending = questions.get(threadId);
    questions.delete(threadId);
    const language = conversationLanguage(threadId);
    const askForOwners = (question: OwnerQuestion) => {
      const message = say(threadId, roster[0]?.id, question.question);
      questions.set(threadId, { ...question, messageId: message.id });
    };
    if (pending && before.findLast(line => line.kind === "text")?.id === pending.messageId) {
      const answer = answerOwners(pending, text, roster);
      if (answer) return { ...answer, route: null };
      if (/^(?:no|nope|cancel|skip|never mind|nevermind)[.! ]*$/i.test(text.trim())) {
        say(threadId, roster[0]?.id, serverLine(language, "server.roomMeetings.skippedOwners"));
        return { responders: [], route: null };
      }
      if (/^(?:yes|yeah|yep|swap|reverse|repeat|what|sorry)[?!. ]*$/i.test(text.trim())) {
        askForOwners(pending);
        return { responders: [], route: null };
      }
    }
    const planned = planMeetingLine(text, members, roster, before, responder);
    for (const note of planned.notes) noteLine(threadId, note);
    if (planned.greeting && planned.responders[0]) {
      say(threadId, planned.responders[0].id, serverLine(language, "server.roomMeetings.greeting"));
      return { responders: [], route: null };
    }
    const requestId = lines.at(-1)?.id;
    const stillCurrent = () => meetings.openInThread(threadId) && store.messagesFor(threadId).findLast(m => m.role === "user")?.id === requestId;
    const round = (responders: BotRecord[], scope?: { parts?: Map<string, string[]>; idleIds?: string[]; missing?: string[] }): MeetingRound => {
      const missing = scope?.missing;
      const after = missing?.length ? () => {
        if (!stillCurrent()) return;
        askForOwners(askOwners(missing, roster.filter(member => !responders.some(r => r.id === member.id)), roster, language));
      } : undefined;
      return { responders, idleIds: scope?.idleIds, parts: scope?.parts, after };
    };
    const person = deps.userName(threadId);
    const input = { room: roomName, person, members: roster.map(({ id, name, title }) => ({ id, name, title })), history: meetingRouteHistory(before, person), line: text };
    const facilitate = needsFacilitator(input, planned);
    const fallback: MeetingRound = facilitate && needsSplitClarification(input, planned)
      ? { responders: [], after: () => {
        if (stillCurrent()) say(threadId, roster[0]?.id, serverLine(language, "server.roomMeetings.repeatAssignments"));
      } }
      : round(planned.responders, planned);
    const immediate = () => {
      if (!fallback.responders.length) fallback.after?.();
      return { ...fallback, route: null };
    };
    if (!planned.open && !facilitate) return immediate();

    const decision = facilitate ? null : deps.decision?.();
    const id = meeting ? directorId(meeting) : roster[0]?.id;
    const writer = id ? deps.writer(id) : null;
    if (!decision && !writer) return immediate();
    const membersById = new Map(roster.map(m => [m.id, m]));
    const route = async (signal: AbortSignal): Promise<MeetingRound | "cancelled"> => {
      if (decision) {
        const ids = await meetingPick(decision, input, signal);
        if (signal.aborted) return "cancelled";
        if (ids) return ids.length ? round(ids.map(id => membersById.get(id)!)) : fallback;
      }
      if (!writer) return fallback;
      const ask = (prompt: string, stop: AbortSignal) => writer.generateText(prompt, {
        signal: stop, finalTextOnly: true, maxOutputTokens: facilitate ? 768 : 96,
      });
      const picked = await routeMeetingLine(input, ask, {
        deadlineMs: MEETING_ROUTE_DEADLINE_MS, signal, plan: facilitate ? planned : undefined,
      });
      if (picked.kind === "cancelled") return "cancelled";
      if (picked.kind === "fallback") {
        if (picked.reason !== "unsure") console.warn(`room meetings: routing fell back (${picked.reason})`);
        return fallback;
      }
      return round(picked.botIds.map(id => membersById.get(id)!), picked.interpretation);
    };
    return { ...fallback, route };
  }

  function fenced(threadId: string): boolean {
    const meeting = meetings.byThread(threadId);
    if (!meeting) return false;
    if (meeting.state !== "ended") return true;
    return meeting.wrote.recap === "started" && Date.now() - (meeting.endedAt ?? 0) < RECAP_FENCE_MS;
  }

  const routes = createRoomMeetingRoutes({
    meetings,
    group: (id) => store.group(id),
    refusal: deps.startRefusal,
    actor: deps.actor,
    sender: deps.sender,
    opened: (auth, threadId) => deps.threadStarted(threadId, auth, null),
    groupWire: deps.groupWire,
    openItems: deps.openItems ? (meeting) => meetingOpenItemCounts(deps.openItems!, meeting, membersOf(meeting).map((bot) => bot.id)) : undefined,
    hearing: (meeting) => brains.get(meeting.id)?.hearing(),
    blocker: (meeting, token, action) => {
      const before = store.messagesFor(meeting.threadId).length;
      const refused = blockers.act(meeting, token, action, true);
      if (refused) return refused;
      brains.get(meeting.id)?.discardSpeech();
      const messages = store.messagesFor(meeting.threadId).slice(before).filter(m => m.kind === "text")
        .map(({ id, at, parentId, role, kind, text, sender, from, turnTerminal, meetingBlockers }) =>
          ({ id, at, parentId, role, kind, text, sender, from, turnTerminal, meetingBlockers }));
      return { messages };
    },
  });

  const workRoute = createInternalMeetingWorkRoute({
    meetings,
    group: (threadId) => store.groupByThread(threadId),
    noted: (meeting, bot, item, action) => activity(meeting.threadId, serverLine(conversationLanguage(meeting.threadId), action === "take" ? "server.roomMeetings.took" : "server.roomMeetings.dropped", { bot: bot.name, title: item.title })),
  });

  return {
    meetings,
    routes,
    workRoute,
    plan,
    /** Whether a meeting turn in this thread is refused this route. */
    refuses: (threadId: string, method: string, path: string) => fenced(threadId) && meetingRouteRefused(method, path),
    /** A thread a meeting was held in stays at the Ask level for good, even when the meeting's own record is lost. */
    askOnly: (threadId: string) => meetings.isMeetingThread(threadId) || madeForMeeting(threadId),
    /** The meeting going on in this thread: its turns read the meeting note and list the meeting tool. */
    live: (threadId: string) => meetings.openInThread(threadId),
    /** The person is speaking in this meeting now, though their line is not finished. */
    hearing(meetingId: string, cutOff?: MeetingCutOff | null): void {
      const brain = brains.get(meetingId), meeting = meetings.get(meetingId);
      if (!brain || !meeting) return;
      if (cutOff) {
        const person = deps.userName(meeting.threadId);
        const lines = new Map(meetingLines(store.messagesFor(meeting.threadId), person).map(line => [line.id, line]));
        const cut = cutOff.messageId && lines.get(cutOff.messageId);
        brain.talkedOver({
          ...(cut ? { speaker: cut.speaker, heard: cutOff.heard ?? "" } : {}),
          notHeard: cutOff.unheard.flatMap(id => { const line = lines.get(id); return line ? [{ speaker: line.speaker, text: line.text }] : []; }),
        });
      }
      brain.hearing();
    },
    start(): void {
      meetings.restore();
      setInterval(() => meetings.sweep(), 15_000).unref();
    },
  };
}

export type MeetingHost = ReturnType<typeof createMeetingHost>;
