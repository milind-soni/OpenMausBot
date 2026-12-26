// @vitest-environment happy-dom
// The whole app, on lists that leave an automation's finished runs out: the ways it learns that the chat it has open is gone.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState } from "./store";

class Source {
  static last: Source;
  onopen: (() => void) | null = null; onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { Source.last = this; }
  close() {}
}
const { StoreProvider, useStore } = await import("./store");
const COUNTS = { open: 2, settled: 0, archived: 0, runs: 1, settledMore: 0 };
const task = (threadId: string) => ({ threadId, title: threadId, createdAt: 1, approvalMode: "ask" });
const run = (threadId: string) => ({ ...task(threadId), routineRunId: `r-${threadId}` });
const base = { id: "bot", name: "Morning", title: "", description: "", notifications: true, unread: false, color: "green", modelSelection: { instanceId: "fake", model: "m" } };
const words = { messages: [{ id: "m", at: 1, role: "bot", kind: "text", text: "Hi", parentId: null }], hasMore: false, activeLeafId: "m" };

let seen!: AppState, root: Root, dispatch: ReturnType<typeof useStore>["dispatch"], cursor = 0, asked: string[] = [], messagesCome!: () => void;
const answer = new Map<string, () => Promise<Response>>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function Probe() { const store = useStore(); seen = store.state; dispatch = store.dispatch; return null; }
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const send = async (frame: object) => { Source.last.onmessage?.({ data: JSON.stringify(frame), lastEventId: `run:${++cursor}` }); await settle(); };
const bot = () => seen.bots[0]!;

beforeEach(async () => {
  asked = []; answer.clear();
  vi.stubGlobal("EventSource", Source);
  vi.stubGlobal("fetch", (path: string) => {
    asked.push(path);
    const own = answer.get(path);
    if (own) return own();
    if (path.startsWith("/api/bots?")) return Promise.resolve(json({ bots: [{ ...base, threadId: "main", tasks: [task("main"), task("chat")], messages: [], threadCounts: COUNTS }], groups: [] }));
    return Promise.resolve(json(({ "/api/instances": { instances: [] }, "/api/routines": { routines: [], runs: [] }, "/api/webhooks": { webhooks: [], attempts: [] } } as Record<string, unknown>)[path.split("?")[0]!] ?? {}));
  });
  const come = new Promise<void>((resolve) => { messagesCome = resolve; });
  answer.set("/api/threads/main/messages?limit=80", async () => { await come; return json(words); });
  root = createRoot(document.createElement("div"));
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await settle();
  await send({ kind: "hello", resumed: false, cursor: "run:0" });
});
afterEach(() => { root.unmount(); vi.unstubAllGlobals(); });

const opens = async (threadId: string, one: object) => {
  dispatch({ type: "taskSwitched", bot: { ...bot(), threadId, tasks: [task("main"), task("chat"), one], messages: [{ id: "old", at: 1, role: "bot", kind: "text", text: "Old" }] } } as never);
  await settle();
  expect(bot().threadId).toBe(threadId);
};
/** The bot's own frame, as this app is sent it. */
const frame = (tasks: object[], extra: object = { threadCounts: COUNTS }) => ({ kind: "bot", bot: { ...base, threadId: "main", tasks, ...extra } });
const readsMain = async () => {
  expect(bot()).toMatchObject({ threadId: "main", messages: [], awaitingThreadSnapshot: true });
  messagesCome();
  await vi.waitFor(() => expect(bot().messages.map((message) => message.id)).toEqual(["m"]), { timeout: 5_000 });
  expect(bot().awaitingThreadSnapshot).toBe(false);
  expect(asked.filter((path) => path.startsWith("/api/threads/main/messages"))).toHaveLength(1);
};

describe("reads the messages of the chat it moves to, once, when the open one is deleted somewhere else:", () => {
  it("an ordinary conversation", async () => {
    await opens("chat", run("seen"));
    await send({ kind: "thread.deleted", botId: "bot", threadIds: ["chat"] });
    await send(frame([task("main")]));
    await readsMain();
  });

  it("a finished run", async () => {
    await opens("heard", run("heard"));
    await send({ kind: "thread.deleted", botId: "bot", threadIds: ["heard"] });
    await send(frame([task("main"), task("chat")]));
    await readsMain();
  });

  it("a finished run whose deletion was missed, when a frame moves the chat before the bot asked for has come", async () => {
    let read!: (value: Response) => void;
    answer.set("/api/bots/bot/threads/missed", async () => json({ error: "no such thread" }, 404));
    answer.set("/api/bots/bot?messages=0", () => new Promise((resolve) => { read = resolve; }));
    await opens("missed", run("missed"));
    await send(frame([task("main"), task("chat")]));
    await vi.waitFor(() => expect(read).toBeTypeOf("function"));
    expect(bot().threadId).toBe("missed");
    await send(frame([task("main"), task("chat")]));
    expect(bot().threadId, "the frame moved it").toBe("main");
    read(json({ bot: frame([task("main"), task("chat")]).bot }));
    await settle();
    await readsMain();
  });

  it.each(["heard", "missed"])("the only finished run, after which a list no longer says that it lacks any: its deletion %s", async (deletion) => {
    await opens(`last-${deletion}`, run(`last-${deletion}`));
    if (deletion === "heard") await send({ kind: "thread.deleted", botId: "bot", threadIds: ["last-heard"] });
    await send(frame([task("main"), task("chat")], {}));
    expect(asked.some((path) => path.includes("/threads/last-"))).toBe(false);
    await readsMain();
  });
});
