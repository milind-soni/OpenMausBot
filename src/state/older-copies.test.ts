import { describe, expect, it } from "vitest";
import { placeId } from "../../shared/place-ids";
import { lacksRuns } from "./held-runs";
import { keepNewer } from "./older-copies";
import { initialState, reducer, type Action, type AppState, type Bot, type BotAnnouncement, type Message, type Task } from "./store";

type Frame = { asOf?: string } & (
  | { kind: "bot"; bot: BotAnnouncement; tasksPartial?: true }
  | { kind: "thread.deleted"; threadIds: string[] }
  | { kind: "message"; threadId: string; message: Message }
  | { kind: "bot.deleted" });

const task = (threadId: string, extra: Partial<Task> = {}): Task => ({ threadId, title: threadId, createdAt: 1, busy: false, unread: false, ...extra });
const run = (threadId: string, extra: Partial<Task> = {}): Task => task(threadId, { routineRunId: `of-${threadId}`, ...extra });
const finished = (one: Task) => Boolean(one.routineRunId) && !one.busy && !one.unread;

/** A server with one bot. Every change is told in numbered frames, as a stream with `changes=any&runs=active` gets it. */
class Server {
  stream = "aaaa";
  seq = 10;
  said = 0;
  frames: Frame[] = [];
  bot: BotAnnouncement | null;

  constructor(readonly id = "bot", tasks = [task("t1"), task("t2"), task("t3"), run("r1"), run("r2")]) {
    this.bot = { id, threadId: "t1", name: "Maus", title: "", description: "Before", notifications: true, unread: false, color: "green",
      modelSelection: { instanceId: "claude", model: "m" }, tasks };
  }
  get tasks(): Task[] { return this.bot!.tasks!; }

  get cursor(): string { return `${this.stream}:${this.seq}`; }
  /** A frame says its own cursor, and the bot in it none. */
  send(frame: Frame): void { this.seq += 1; this.frames.push({ ...frame, asOf: this.cursor }); }

  /** The whole bot, as an answer brings it. */
  answer(): Bot {
    return { ...structuredClone(this.bot!), messages: [], asOf: this.cursor };
  }
  /** The whole bot without its finished runs, as lists and whole frames have it. */
  listed(): Bot {
    const bot = this.answer(), runs = bot.tasks!.filter((one) => one.routineRunId).length;
    return { ...bot, tasks: bot.tasks!.filter((one) => !finished(one)), ...(bot.tasks!.some(finished) ? { threadCounts: { open: 1, settled: 0, archived: 0, runs, settledMore: 0 } } : {}) };
  }
  list(): Action {
    return { type: "hydrate", asOf: this.cursor, bots: this.bot ? [this.listed()] : [], groups: [], computerControl: {} };
  }

  tell(threadIds?: string[]): void {
    const { messages: _messages, asOf: _asOf, ...bot } = threadIds ? { ...this.answer(), tasks: this.answer().tasks!.filter((one) => threadIds.includes(one.threadId)) } : this.listed();
    this.send({ kind: "bot", bot, ...(threadIds ? { tasksPartial: true as const } : {}) });
  }
  describe(description: string): void { this.bot = { ...this.bot!, description }; this.tell([]); }
  add(...made: Task[]): void { this.bot = { ...this.bot!, tasks: [...made, ...this.tasks] }; this.tell(made.map((one) => one.threadId)); }
  change(threadId: string, patch: Partial<Task>): void {
    const tasks = this.tasks.map((one) => one.threadId === threadId ? { ...one, ...patch } : one);
    this.bot = { ...this.bot!, tasks, unread: tasks.some((one) => one.unread) };
    this.tell([threadId]);
  }
  /** Every conversation changes; a page keeps the finished runs that it holds as they were. */
  changeAll(patch: Partial<Task>): void { this.bot = { ...this.bot!, tasks: this.tasks.map((one) => finished(one) ? one : { ...one, ...patch }) }; this.tell(); }
  /** A line in a conversation moves its time on. No bot frame says so: the page does the same. */
  say(threadId: string): void {
    const at = this.seq + 100, message: Message = { id: `m${++this.said}`, at, role: "bot", kind: "activity", tool: { name: "Read" } };
    this.bot = { ...this.bot!, tasks: this.tasks.map((one) => one.threadId === threadId ? { ...one, updatedAt: Math.max(one.updatedAt ?? 0, at) } : one) };
    this.send({ kind: "message", threadId, message });
  }
  /** `alone`: with only the bot's own fields after it, as a stream may tell of a finished run that the bot's list leaves out anyway. */
  remove(threadId: string, alone = false): void {
    const tasks = this.tasks.filter((one) => one.threadId !== threadId);
    this.send({ kind: "thread.deleted", threadIds: [threadId] });
    this.bot = { ...this.bot!, tasks, unread: tasks.some((one) => one.unread), ...(this.bot!.threadId === threadId ? { threadId: tasks.find((one) => !one.routineRunId)!.threadId } : {}) };
    this.tell(alone ? [] : undefined);
  }
  removeBot(): void { this.bot = null; this.send({ kind: "bot.deleted" }); }
  restart(): void { this.stream = `${this.stream.slice(0, 3)}${String.fromCharCode(this.stream.charCodeAt(3) + 1)}`; this.seq = 0; this.frames = []; }
}

/** `saving`: what the page has not saved yet, which it puts on top. */
const heard = ({ bot, tasksPartial, asOf }: Frame & { kind: "bot" }, saving: Partial<BotAnnouncement> = {}): Action =>
  ({ type: "botPatched", bot: { ...bot, ...saving }, ...(tasksPartial ? { tasksPartial } : {}), ...(asOf ? { frame: { asOf, bot } } : {}) });

/** The page, as store.tsx hands it what comes in. */
class Page {
  state: AppState = initialState;
  constructor(readonly server: Server, readonly reduce = keepNewer(reducer, (bot) => bot)) { this.take(server.list()); }

  take(action: Action): void { this.state = this.reduce(this.state, action); }
  hear(frames = this.server.frames.splice(0)): void {
    const botId = this.server.id;
    for (const { asOf, ...frame } of frames) {
      if (frame.kind === "bot") this.take(heard({ asOf, ...frame }));
      else if (frame.kind === "message") this.take({ type: "messageAdded", threadId: frame.threadId, message: frame.message });
      else if (frame.kind === "thread.deleted") this.take({ type: "threadsDeleted", botId, threadIds: frame.threadIds, asOf });
      else this.take({ type: "deleteBot", botId, asOf });
    }
  }
  get bot(): Bot | undefined { return this.state.bots.find((bot) => bot.id === this.server.id); }
}

const ANSWERS = {
  "a settings answer": (bot: Bot): Action => ({ type: "botPatched", bot }),
  "the answer that opens a conversation": (bot: Bot): Action => ({ type: "taskSwitched", bot: { ...bot, threadId: "t2" } }),
  "the answer of a new bot": (bot: Bot): Action => ({ type: "botAdded", bot }),
};

/** The page holds what the server holds: every conversation in its order, and of the finished runs the ones it knows. */
function expectSame(page: Page, when = ""): void {
  const { server, bot } = page;
  if (!server.bot) return expect(bot, when).toBeUndefined();
  const { tasks: held, description, unread, name } = bot!;
  const known = new Set(held!.map((one) => one.threadId));
  expect({ description, unread, name }, when).toEqual({ description: server.bot.description, unread: server.bot.unread, name: server.bot.name });
  expect(held!.filter((one) => !one.routineRunId), when).toEqual(server.tasks.filter((one) => !one.routineRunId));
  const byId = (one: Task, other: Task) => one.threadId.localeCompare(other.threadId);
  expect(held!.filter((one) => one.routineRunId).toSorted(byId), when).toEqual(server.tasks.filter((one) => one.routineRunId && known.has(one.threadId)).toSorted(byId));
  const missing = server.tasks.filter((one) => !known.has(one.threadId));
  expect(missing.filter((one) => !finished(one)), when).toEqual([]);
  if (missing.length) expect(lacksRuns(bot!), `${when}: knows that it lacks runs`).toBe(true);
  expect(known.has(bot!.threadId), `${when}: the open conversation is there`).toBe(true);
}

describe("an answer that newer live frames overtook", () => {
  const CHANGES: Record<string, (server: Server) => void> = {
    "a new conversation": (server) => server.add(task("t4")),
    "two new conversations and a rename of the first": (server) => { server.add(task("t4")); server.add(task("t5")); server.change("t4", { title: "Renamed" }); },
    "several new conversations at once": (server) => server.add(task("t6"), task("t5"), task("t4")),
    "a rename": (server) => server.change("t3", { title: "Renamed" }),
    "a rename of the conversation it opens": (server) => server.change("t2", { title: "Renamed" }),
    "an archived conversation": (server) => server.change("t3", { archivedAt: 5 }),
    "an unread reply": (server) => { server.say("t3"); server.change("t3", { unread: true }); },
    "an unread reply in the conversation it opens": (server) => { server.say("t2"); server.change("t2", { unread: true }); },
    "a line of a turn that goes on": (server) => server.say("t3"),
    "a deleted conversation": (server) => server.remove("t3"),
    "the deletion of the conversation it opens": (server) => server.remove("t2"),
    "a new conversation that was deleted again": (server) => { server.add(task("t4")); server.remove("t4"); },
    "a change to the bot itself": (server) => server.describe("After"),
    "a change to every conversation": (server) => server.changeAll({ approvalMode: "ask" }),
    "a change to every conversation, then one to a single one": (server) => { server.changeAll({ approvalMode: "ask" }); server.change("t3", { title: "Renamed" }); server.describe("After"); },
    "a deleted run": (server) => server.remove("r1"),
    "a run that started": (server) => server.add(run("r3", { busy: true })),
    "a run that started and finished before every conversation changed": (server) => { server.add(run("r3", { busy: true })); server.change("r3", { busy: false, title: "Done" }); server.changeAll({ approvalMode: "ask" }); },
    "a run that started, finished and was deleted": (server) => { server.add(run("r3", { busy: true })); server.change("r3", { busy: false }); server.changeAll({ approvalMode: "ask" }); server.remove("r3"); },
    "the deletion of the bot": (server) => server.removeBot(),
  };
  const cases = Object.keys(CHANGES).flatMap((change) => Object.keys(ANSWERS).map((answer) => [change, answer] as const));

  it.each(cases)("does not undo %s: %s", (change, answer) => {
    const server = new Server(), page = new Page(server);
    const late = ANSWERS[answer as keyof typeof ANSWERS](server.answer());
    CHANGES[change]!(server);
    page.hear();
    expectSame(page, "before the answer");
    page.take(late);
    expectSame(page, "after it");
    if (server.bot) { server.describe("Later"); page.hear(); expectSame(page, "after one more change"); }
  });

  it("still opens its conversation, with its messages, and stays where it is when that one was deleted meanwhile", () => {
    const server = new Server(), page = new Page(server);
    const said = (id: string) => ({ id, at: 1, role: "user", kind: "text", text: "Hello" }) as Message;
    const open = (threadId: string) => {
      page.take({ type: "switchTask", botId: "bot", threadId });
      return { type: "taskSwitched", bot: { ...server.answer(), threadId, messages: [said(threadId)], hasMore: true, activeLeafId: threadId } } as Action;
    };
    const first = open("t2");
    server.change("t3", { title: "Renamed" });
    page.hear();
    page.take(first);
    expect(page.bot).toMatchObject({ threadId: "t2", messages: [said("t2")], hasMore: true, activeLeafId: "t2", switchingTo: undefined });
    const second = open("t3");
    server.remove("t3");
    page.hear();
    expect(page.bot!.switchingTo).toBe("t3");
    page.take(second);
    expect(page.bot).toMatchObject({ threadId: "t2", messages: [said("t2")], switchingTo: undefined });
    // The messages of the one a new bot moved on to are still to be read (awaited-chat.ts).
    const added: Action = { type: "botAdded", bot: { ...server.answer(), messages: [said("t1")] } };
    server.remove("t1");
    page.hear();
    page.take(added);
    expect(page.bot).toMatchObject({ threadId: "t2", messages: [], awaitingThreadSnapshot: true });
  });

  it("opens a finished run that this page did not hold and that a whole bot told of meanwhile leaves out", () => {
    const server = new Server(), page = new Page(server), late: Action = { type: "taskSwitched", bot: { ...server.answer(), threadId: "r1" } };
    server.changeAll({ approvalMode: "ask" });
    page.hear();
    page.take(late);
    expectSame(page);
    expect(page.bot!.threadId).toBe("r1");
    expect(page.bot!.awaitingThreadSnapshot).toBeFalsy();
  });

  it("leaves a finished run that it opens and that was deleted meanwhile, told with a frame or before a list", () => {
    for (const listed of [false, true]) {
      const server = new Server(), page = new Page(server);
      const late: Action = { type: "taskSwitched", bot: { ...server.answer(), threadId: "r1" } };
      server.remove("r1", true);
      page.hear();
      if (listed) page.take(server.list());
      page.take(late);
      expectSame(page, listed ? "before a list" : "with a frame");
      expect(page.bot!.threadId).toBe("t1");
    }
  });

  it("is taken as it is when it says more than was heard, and the frames it overtook change nothing for good", () => {
    const server = new Server(), page = new Page(server);
    server.describe("Meanwhile");
    page.hear();
    server.add(task("t4"));
    server.describe("After");
    page.take({ type: "botPatched", bot: server.answer() });
    expectSame(page, "ahead of its frames");
    page.hear();
    expectSame(page, "after them");
  });

  it("keeps what this page is still saving on top, and nothing the server refused", () => {
    for (const change of [(server: Server) => server.describe("After"), (server: Server) => server.changeAll({ approvalMode: "ask" })]) {
      let saving: Partial<BotAnnouncement> = { name: "Mine" };
      const server = new Server(), page = new Page(server, keepNewer(reducer, (bot) => ({ ...bot, ...saving })));
      const first = server.answer(), second = server.answer(), before = page.bot!;
      change(server);
      const [frame] = server.frames.splice(0) as Array<Frame & { kind: "bot" }>;
      page.take(heard(frame!, saving));
      page.take({ type: "botPatched", bot: first });
      expect(page.bot).toMatchObject({ name: "Mine", description: server.bot!.description });
      saving = {};
      page.take({ type: "botPatched", bot: second });
      expectSame(page, "refused, and an older answer comes in");
      // What the page held before its save comes back when neither the save nor a new read went through.
      page.take({ type: "botPatched", bot: before });
      expectSame(page, "the bot as it was before the save");
    }
  });

  it("leaves the chat on the conversation that was made and opened meanwhile, with what was said in it", () => {
    const server = new Server(), page = new Page(server);
    const message = { id: "m1", at: 1, role: "user", kind: "text", text: "Hello" } as Message;
    const late = server.answer();
    server.add(task("t4"));
    page.hear();
    page.take({ type: "taskSwitched", bot: { ...server.answer(), threadId: "t4", messages: [message] } });
    page.take({ type: "botPatched", bot: late });
    expect(page.bot).toMatchObject({ threadId: "t4", messages: [message] });
    expect(page.bot!.awaitingThreadSnapshot).toBeFalsy();
  });

  it("changes its own bot alone: the Chief of Staff keeps the crown, and nothing is announced", () => {
    const server = new Server(), page = new Page(server);
    // The crown was this bot's when the answer was read, and went to the other one; then it became the default bot.
    const late = { ...server.answer(), chiefOfStaff: true }, chief: Bot = { ...server.answer(), id: "other", threadId: "o1", tasks: [task("o1")], chiefOfStaff: true };
    page.state = { ...page.state, bots: [...page.state.bots, chief] };
    server.bot = { ...server.bot!, defaultBot: {} };
    server.add(task("t4"));
    page.hear();
    const modelVariantSessions: AppState["modelVariantSessions"] = { t4: { instanceId: "claude", model: "m", turnId: "turn", startedAt: "", acceptingUpdates: true } };
    page.state = { ...page.state, modelVariantSessions };
    page.take({ type: "botPatched", bot: late });
    expectSame(page);
    expect(page.state.bots.find((bot) => bot.id === "other")).toBe(chief);
    expect(page.state).toMatchObject({ notice: null, modelVariantSessions });
    // One that is not overtaken says what is so now.
    page.take({ type: "botPatched", bot: { ...server.answer(), chiefOfStaff: true } });
    expect(page.state.bots.find((bot) => bot.id === "other")!.chiefOfStaff).toBe(false);
  });

  it("a copy of what this page holds is as new as the last it heard", () => {
    const server = new Server(), page = new Page(server);
    for (const change of [() => server.describe("After"), () => server.changeAll({ approvalMode: "ask" })]) {
      change();
      page.hear();
      page.take({ type: "botPatched", bot: { ...page.bot!, description: "Written here" } });
      expect(page.bot!.description).toBe("Written here");
    }
  });
});

describe("an answer from before a list", () => {
  it.each(Object.keys(ANSWERS))("does not undo the list that was read again after a lost connection: %s", (answer) => {
    const server = new Server(), page = new Page(server);
    const late = ANSWERS[answer as keyof typeof ANSWERS](server.answer());
    server.add(task("t4"));
    server.change("t3", { title: "Renamed" });
    server.remove("r1");
    server.remove("t1");
    server.frames = [];
    page.take(server.list());
    page.take(late);
    expectSame(page, "a run may have gone unheard");
    server.describe("Later");
    page.hear();
    expectSame(page, "after one more change");
  });

  it("does not undo the list for the frames that waited for it, while more of them are on their way", () => {
    const server = new Server(), page = new Page(server), late = server.answer();
    server.describe("Between");
    server.change("t3", { title: "Between" });
    server.describe("After");
    server.change("t3", { title: "After" });
    const [first, second, ...others] = server.frames.splice(0);
    page.take(server.list());
    page.hear([first!, second!]);
    page.take({ type: "botPatched", bot: late });
    expectSame(page, "with half of them");
    page.hear(others);
    expectSame(page, "with all of them");
  });

  it("does not bring back a bot the list no longer has, until the server names it again", () => {
    const server = new Server(), page = new Page(server), late = server.answer(), bot = server.bot;
    server.seq += 5;
    server.bot = null;
    page.take(server.list());
    expect(page.bot).toBeUndefined();
    page.take({ type: "botPatched", bot: late });
    expect(page.bot, "read before the list").toBeUndefined();
    server.bot = bot;
    page.take({ type: "botPatched", bot: server.answer() });
    expectSame(page, "read after it");
    server.send({ kind: "bot.deleted" });
    server.tell();
    page.hear();
    expectSame(page, "named by a frame");
  });

  it("is not taken for older than frames that waited for the first list, when the server started again before that list was read", () => {
    const server = new Server();
    server.describe("Between");
    server.changeAll({ approvalMode: "ask" });
    const waited = server.frames.splice(0);
    server.restart();
    const page = new Page(server);
    page.hear(waited);
    // The new server's stream sends the page back to it for a list.
    page.take(server.list());
    expectSame(page, "after the list");
    server.describe("After");
    server.add(task("t4"));
    page.take({ type: "botPatched", bot: server.answer() });
    expectSame(page, "after an answer that is ahead of its frames");
    page.hear();
    expectSame(page, "after them");
  });

  it("from the server before it restarted is older than all the new one says, though its number is higher", () => {
    const server = new Server(), page = new Page(server), late = server.answer();
    server.restart();
    server.change("t3", { title: "Renamed" });
    server.frames = [];
    page.take(server.list());
    server.add(task("t4"));
    page.hear();
    page.take({ type: "botPatched", bot: late });
    expectSame(page);
  });
});

describe("what is left as it was", () => {
  it("an older server says nothing of when a bot was read: its answers are taken as they come", () => {
    const server = new Server(), page = new Page(server), undated = ({ asOf: _asOf, ...bot }: BotAnnouncement) => bot;
    page.take({ ...server.list(), bots: [undated(server.listed()) as Bot] } as Action);
    const late = undated(server.answer());
    server.describe("After");
    page.hear(server.frames.map(({ asOf: _asOf, ...frame }) => frame));
    page.take({ type: "botPatched", bot: late });
    expect(page.bot!.description).toBe("Before");
  });

  it("a run that was read by itself changes that run alone, and an answer without conversations none of them", () => {
    const server = new Server(), page = new Page(server);
    server.add(run("r3", { busy: true }));
    page.hear();
    const { messages: _messages, ...held } = page.bot!, read = run("r1", { title: "Read again" });
    page.take({ type: "threadsLoaded", botId: "bot", threads: [run("r1")] });
    page.take({ type: "botPatched", bot: { ...held, tasks: [read] }, tasksPartial: true });
    expect(page.bot!.tasks).toEqual([...held.tasks!, read]);
    server.describe("After");
    page.hear();
    const { tasks: _tasks, ...bare } = server.answer();
    page.take({ type: "botPatched", bot: { ...bare, asOf: "aaaa:10" } });
    expect(page.bot!.tasks).toEqual([...held.tasks!, read]);
  });

  it("a bot of another place is not in this server's list, and opens again after it was left", () => {
    const home = new Server(), away = new Server(placeId("bot"));
    const page = new Page(home), of = () => page.state.bots.find((bot) => bot.id === away.id);
    page.take({ type: "botPatched", bot: away.answer() });
    const late = away.answer();
    away.change("t3", { title: "Renamed" });
    const [frame] = away.frames as Array<Frame & { kind: "bot" }>;
    page.take(heard(frame!));
    page.take(home.list());
    page.take({ type: "botPatched", bot: late });
    expect(of()!.tasks).toEqual(away.tasks);
    page.take({ type: "deleteBot", botId: away.id });
    expect(of()).toBeUndefined();
    page.take({ type: "botPatched", bot: away.answer() });
    expect(of()!.tasks).toEqual(away.tasks);
  });
});

it("whatever changes, however late the answers are and wherever the connection drops, a page that has heard everything holds what the server holds", () => {
  let overtaken = 0;
  for (let seed = 1; seed <= 500; seed++) {
    let state = seed, made = 0;
    const random = (below: number) => { state = Math.imul(state ^ (state >>> 15), state | 1) ^ (state + 0x6d2b79f5); return ((state ^ (state >>> 14)) >>> 0) % below; };
    const pick = <T,>(from: readonly T[]): T => from[random(from.length)]!;
    const server = new Server(), page = new Page(server);
    // With another view on screen: what the chat shows, the page marks as read by itself.
    page.state = { ...page.state, activeView: "routines" };
    /** Answers on their way. */
    const late: Action[] = [];
    /** A lost connection: nothing is sent; the stream is open again and its frames wait; so does the list, read by now. */
    let connection: "open" | "lost" | "waiting" | Action = "open";
    const changes = [
      () => server.add(task(`n${++made}`)),
      () => server.add(run(`n${++made}`, { busy: true })),
      () => server.change(pick(server.tasks).threadId, { title: `Title ${++made}` }),
      () => server.describe(`Description ${++made}`),
      () => server.changeAll({ approvalMode: pick(["ask", "auto"]) }),
      () => { const { threadId } = pick(server.tasks.filter((one) => !one.routineRunId)); if (random(2)) server.say(threadId); server.change(threadId, { unread: random(2) === 0 }); },
      () => server.say(pick(server.tasks.filter((one) => !one.routineRunId)).threadId),
      () => { const busy = server.tasks.find((one) => one.busy); if (busy) server.change(busy.threadId, { busy: false }); },
      () => { const { threadId, routineRunId } = pick(server.tasks); if (routineRunId || server.tasks.filter((one) => !one.routineRunId).length > 1) server.remove(threadId); },
    ];
    /** One that opens nothing leaves the chat where it is, once the page has heard of the conversation it is on. */
    const take = (answer: Action) => {
      const shown = page.bot!.threadId, heard = connection === "open" && !server.frames.length;
      overtaken++;
      page.take(answer);
      if (heard && answer.type === "botPatched") expect(page.bot!.threadId, `seed ${seed}: the chat`).toBe(shown);
    };
    const moves = [
      () => { late.push({ type: "botPatched", bot: server.answer() }); },
      // The server marks a conversation read when it is opened.
      () => { const { threadId } = pick(server.tasks.filter((one) => !one.routineRunId)); server.change(threadId, { unread: false }); late.push({ type: "taskSwitched", bot: { ...server.answer(), threadId } }); },
      () => { const [answer] = late.splice(random(Math.max(1, late.length)), 1); if (answer) take(answer); },
      () => {
        if (connection === "open") { if (random(2)) page.hear(); connection = "lost"; return; }
        if (connection === "lost") { if (random(4) === 0) server.restart(); server.frames = []; connection = "waiting"; return; }
        if (connection === "waiting") { connection = server.list(); return; }
        page.take(connection);
        connection = "open";
        page.hear();
      },
      () => { if (connection === "open") page.hear(); },
    ];
    for (let step = 0; step < 80; step++) {
      pick(random(5) < 3 ? changes : moves)();
      if (connection === "open" && !server.frames.length) expectSame(page, `seed ${seed}, step ${step}`);
    }
    while (connection !== "open") moves[3]!();
    page.hear();
    for (const answer of late) { take(answer); expectSame(page, `seed ${seed}, at the end`); }
  }
  expect(overtaken).toBeGreaterThan(1_000);
});
