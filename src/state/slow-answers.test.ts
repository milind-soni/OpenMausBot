// @vitest-environment happy-dom
// The page with its own store, live connection and requests, on a line so slow that an answer with a whole bot lands
// after the live frames of what changed once it was read.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotAnnouncement, Task } from "./store";

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}
const stream = () => FixtureEventSource.opened.at(-1)!;
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

const { StoreProvider, useStore } = await import("./store");
const { startFirstSnapshot } = await import("./first-snapshot");

/** What the server has, and how many live frames it has sent. */
let bot: BotAnnouncement | null, seq: number;
const cursor = () => `run:${seq}`;
const thread = (threadId: string): Task => ({ threadId, title: threadId, createdAt: 1, approvalMode: "ask", unread: false });
/** The bot as an answer says it. */
const wire = () => ({ ...bot!, asOf: cursor() });
const tell = (frame: object) => { seq += 1; stream().send({ ...frame, seq, asOf: cursor() }, cursor()); };
const change = (next: Partial<BotAnnouncement>, threadIds: string[]) => {
  bot = { ...bot!, ...next };
  bot.unread = bot.tasks!.some((task) => task.unread);
  tell({ kind: "bot", bot: { ...bot, tasks: bot.tasks!.filter((task) => threadIds.includes(task.threadId)) }, tasksPartial: true });
};
const changeOther = (next: Partial<Task>) => change({ tasks: bot!.tasks!.map((task) => task.threadId === "other" ? { ...task, ...next } : task) }, ["other"]);

/** The whole bot that follows is long on its way too. */
const remove = (threadId: string) => {
  bot = { ...bot!, tasks: bot!.tasks!.filter((task) => task.threadId !== threadId) };
  tell({ kind: "thread.deleted", botId: "bot", threadIds: [threadId] });
};

/** Answers that have begun, with what was so when they were asked for, and bring the rest when the test says so. */
let onTheirWay: Array<() => void>;
function slowly(body: object): Response {
  const text = JSON.stringify(body), begun = text.indexOf(",") + 1, encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(line) {
      line.enqueue(encoder.encode(text.slice(0, begun)));
      onTheirWay.push(() => { line.enqueue(encoder.encode(text.slice(begun))); line.close(); });
    },
  }));
}
const land = async () => { while (onTheirWay.length) { onTheirWay.shift()!(); await settle(); } };
/** Whether the server can be reached. */
let online: boolean;
async function serve(input: string, init: RequestInit = {}): Promise<Response> {
  if (!online) throw new TypeError("Failed to fetch");
  const path = input.split("?")[0]!, method = init.method ?? "GET";
  if (path === "/api/bots") return slowly({ cursor: cursor(), bots: bot ? [wire()] : [], groups: [] });
  if (path.startsWith("/api/bots/bot")) {
    if (method === "PATCH") (path.includes("/tasks/other") ? changeOther : (patch: object) => change(patch, []))(JSON.parse(String(init.body)));
    if (method === "POST") change({ threadId: "second" }, ["second"]);
    if (method === "DELETE") remove("second");
    return slowly({ bot: { ...wire(), messages: [], hasMore: false } });
  }
  return new Response(JSON.stringify({ instances: [], routines: [], runs: [], webhooks: [], attempts: [], messages: [] }));
}

let page!: ReturnType<typeof useStore>, leave: () => void;
function Probe() {
  page = useStore();
  return null;
}
const drawn = (from: BotAnnouncement | null | undefined) => from && { name: from.name, description: from.description, unread: from.unread, threadId: from.threadId, tasks: from.tasks };

beforeEach(async () => {
  FixtureEventSource.opened = [];
  onTheirWay = [];
  online = true;
  seq = 1;
  bot = { id: "bot", threadId: "first", name: "Fixture", title: "", description: "", notifications: true, unread: false, color: "green",
    modelSelection: { instanceId: "fake", model: "m" }, tasks: [thread("first"), thread("second"), thread("other")] };
  localStorage.clear();
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", serve);
  startFirstSnapshot();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
  leave = () => { root.unmount(); container.remove(); vi.unstubAllGlobals(); };
  await settle();
  stream().send({ kind: "hello", resumed: true, cursor: cursor() });
});
afterEach(() => leave());

const SLOW: Record<string, () => void | Promise<void>> = {
  "the first list": () => {},
  "a list read again after a lost connection": async () => {
    await land();
    stream().send({ kind: "hello", resumed: false, cursor: cursor() });
  },
  "the answer to opening a conversation": async () => {
    await land();
    page.dispatch({ type: "switchTask", botId: "bot", threadId: "second" });
  },
  "the answer to saving a setting": async () => {
    await land();
    page.dispatch({ type: "updateBot", botId: "bot", patch: { name: "Renamed here" } });
    void page.flushBotPatches("bot");
  },
  "the answer to deleting another": async () => {
    await land();
    page.dispatch({ type: "deleteTask", botId: "bot", threadId: "second" });
  },
};
const CHANGES: Record<string, () => void> = {
  "a new conversation": () => change({ tasks: [thread("new"), ...bot!.tasks!] }, ["new"]),
  "a conversation renamed": () => changeOther({ title: "Renamed there" }),
  "an unread reply": () => changeOther({ unread: true }),
  "a conversation archived": () => changeOther({ archivedAt: 5 }),
  "a conversation deleted": () => remove("other"),
  "a new description": () => change({ description: "Written there" }, []),
  "the bot deleted": () => {
    bot = null;
    tell({ kind: "bot.deleted", botId: "bot" });
  },
};

describe.each(Object.entries(SLOW))("%s does not undo", (_answer, ask) => {
  it.each(Object.entries(CHANGES))("%s", async (_change, happens) => {
    await ask();
    await settle();
    expect(onTheirWay).toHaveLength(1);
    happens();
    await settle();
    await land();
    expect(page.state.bots.map(drawn)).toEqual(bot ? [drawn(bot)] : []);
  });
});

it("an answer from before the connection was lost does not undo the list that was read after it", async () => {
  await land();
  page.dispatch({ type: "switchTask", botId: "bot", threadId: "second" });
  await settle();
  const answers = onTheirWay.splice(0);
  bot = { ...bot!, description: "Missed", tasks: [thread("missed"), ...bot!.tasks!.filter((task) => task.threadId !== "other")] };
  seq += 1;
  stream().send({ kind: "hello", resumed: false, cursor: cursor() });
  await settle();
  await land();
  onTheirWay.push(...answers);
  await land();
  expect(page.state.bots.map(drawn)).toEqual([drawn(bot)]);
});

it.each<[string, () => void, () => void]>([
  ["bot", () => {
    page.dispatch({ type: "updateBot", botId: "bot", patch: { name: "Renamed here" } });
    void page.flushBotPatches("bot");
  }, () => change({ name: "Renamed there" }, [])],
  ["conversation", () => page.dispatch({ type: "updateTask", botId: "bot", threadId: "other", patch: { pinnedMessageId: "here" } }), () => changeOther({ pinnedMessageId: "there" })],
])("the answer to saving a field of a %s does not undo a later change of the same field", async (_whose, save, happens) => {
  await land();
  save();
  await settle();
  expect(onTheirWay).toHaveLength(1);
  happens();
  await settle();
  await land();
  expect(page.state.bots.map(drawn)).toEqual([drawn(bot)]);
});

it("an answer brought up to date keeps what this page is still saving", async () => {
  await land();
  page.dispatch({ type: "switchTask", botId: "bot", threadId: "second" });
  await settle();
  page.dispatch({ type: "updateBot", botId: "bot", patch: { name: "Renamed here" } });
  change({ description: "Written there" }, []);
  await settle();
  await land();
  expect(page.state.bots.map(drawn)).toEqual([{ ...drawn(bot), name: "Renamed here" }]);
});

it("a rename that the server never got does not stay on screen once the connection is back", async () => {
  await land();
  online = false;
  page.dispatch({ type: "renameTask", botId: "bot", threadId: "other", title: "Never saved" });
  await settle();
  expect(page.state.bots[0]!.tasks!.map((task) => task.title)).toContain("Never saved");
  online = true;
  // Nothing was missed, so the page loads nothing again, and what the live events say from now on is about others.
  stream().send({ kind: "hello", resumed: true, cursor: cursor() });
  change({ tasks: [thread("new"), ...bot!.tasks!] }, ["new"]);
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  await land();
  expect(page.state.bots.map(drawn)).toEqual([drawn(bot)]);
});
