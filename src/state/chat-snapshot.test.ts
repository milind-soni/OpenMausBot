// @vitest-environment happy-dom
import { createElement, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { forgetTranscriptPositions, rememberTranscriptPosition } from "@/lib/transcript-follow";
import { ApiError } from "./api";
import { readChatSnapshot, SNAPSHOT_TAIL } from "./chat-snapshot";
import type { Action, AppState, BotAnnouncement, Group, Message } from "./store";

const row = (thread: string, index: number): Message => ({ id: `${thread}-${index}`, at: index, role: index % 10 ? "bot" : "user", kind: "text", text: `${thread} ${index}`, parentId: index ? `${thread}-${index - 1}` : null } as Message);
const thread = (id: string, count: number) => Array.from({ length: count }, (_, index) => row(id, index));
const bot = (id: string, messages: Message[], hasMore: boolean): BotAnnouncement => ({
  id, threadId: `${id}-t`, name: id, title: "", description: "", notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "fake", model: "m" }, tasks: [{ threadId: `${id}-t`, title: "Thread", createdAt: 1 }],
  messages, hasMore, activeLeafId: messages.at(-1)?.id ?? null,
} as BotAnnouncement);
const room = (id: string, messages: Message[], hasMore: boolean): Group => ({
  id, threadId: `${id}-t`, name: id, memberIds: ["a", "b"], createdAt: 1, defaultResponder: { kind: "everyone" }, bulletin: "", unread: false,
  messages, hasMore,
});
const full = { r: thread("r-t", 700), s: thread("s-t", 700), d: thread("d-t", 700), a: thread("a-t", 400), b: thread("b-t", 400), c: thread("c-t", 400) };
const tailOf = (id: keyof typeof full) => bot(id, full[id].slice(-SNAPSHOT_TAIL), true);
const pageOf = (id: keyof typeof full) => bot(id, full[id].slice(-200), true);
const roomTail = (id: "r" | "s" | "d") => room(id, full[id].slice(-SNAPSHOT_TAIL), true);
const roomPage = (id: "r" | "s" | "d") => room(id, full[id].slice(-200), true);

describe("reading the first snapshot", () => {
  it("asks for one page of the conversation that may open and a tail of the rest", async () => {
    const read = vi.fn(async (path: string) => path.startsWith("/api/bots?") ? { bots: [tailOf("a"), pageOf("b")], groups: [] } : {});
    const snapshot = await readChatSnapshot(() => ({ selectedId: "" }), "b", read as never);
    expect(read.mock.calls.map(([path]) => path)).toEqual([`/api/bots?messages=200&tail=${SNAPSHOT_TAIL}&runs=active&rooms=tail&own=1&open=b`]);
    expect(snapshot.bots.map((sent) => sent.messages?.length)).toEqual([SNAPSHOT_TAIL, 200]);
  });

  it("fills the conversation it will open on before it is applied, whatever the server sent", async () => {
    const read = vi.fn(async (path: string) => path.startsWith("/api/bots?") ? { bots: [tailOf("a"), tailOf("b")], groups: [] }
      : { messages: full.a.slice(-200), hasMore: true, activeLeafId: "a-t-399" });
    const snapshot = await readChatSnapshot(() => ({ selectedId: "" }), "gone", read as never);
    expect(read.mock.calls.map(([path]) => path)).toEqual([`/api/bots?messages=200&tail=${SNAPSHOT_TAIL}&runs=active&rooms=tail&own=1&open=gone`, "/api/threads/a-t/messages?limit=200"]);
    expect(snapshot.bots[0]!.messages).toEqual(full.a.slice(-200));
    expect(snapshot.bots[1]!.messages).toHaveLength(SNAPSHOT_TAIL);
  });

  it("fills the conversation the person opened while the snapshot was on its way", async () => {
    let selectedId = "a";
    const read = vi.fn(async (path: string) => {
      if (path.startsWith("/api/bots?")) { selectedId = "c"; return { bots: [pageOf("a"), tailOf("b"), tailOf("c")], groups: [] }; }
      return { messages: full.c.slice(-200), hasMore: true, activeLeafId: "c-t-399" };
    });
    const snapshot = await readChatSnapshot(() => ({ selectedId }), undefined, read as never);
    expect(read.mock.calls.at(-1)![0]).toBe("/api/threads/c-t/messages?limit=200");
    expect(snapshot.bots[2]!.messages).toHaveLength(200);
  });

  it("asks once of a server that ignores tail", async () => {
    const old = vi.fn(async () => ({ bots: [pageOf("a"), pageOf("b")], groups: [] }));
    expect((await readChatSnapshot(() => ({ selectedId: "a" }), undefined, old as never)).bots[1]!.messages).toHaveLength(200);
    expect(old).toHaveBeenCalledTimes(1);
  });

  it("applies the tail when the page cannot be read, to be paged back once the snapshot lands", async () => {
    for (const error of [new ApiError("no such conversation", 404), new ApiError("unavailable", 503), new TypeError("offline")]) {
      const failing = vi.fn(async (path: string) => {
        if (path.startsWith("/api/bots?")) return { bots: [tailOf("a")], groups: [] };
        throw error;
      });
      expect((await readChatSnapshot(() => ({ selectedId: "a" }), undefined, failing as never)).bots[0]!.messages).toHaveLength(SNAPSHOT_TAIL);
    }
  });
});

describe("reading the first snapshot's rooms", () => {
  const page = (id: "r" | "s") => ({ messages: full[id].slice(-200), hasMore: true, activeLeafId: `${id}-t-699` });

  it("fills only the room it will open on", async () => {
    const read = vi.fn(async (path: string) => path.startsWith("/api/bots?") ? { bots: [tailOf("a")], groups: [roomTail("r"), roomTail("s")] } : page("s"));
    const snapshot = await readChatSnapshot(() => ({ selectedId: "" }), "s", read as never);
    expect(read.mock.calls.map(([path]) => path)).toEqual([`/api/bots?messages=200&tail=${SNAPSHOT_TAIL}&runs=active&rooms=tail&own=1&open=s`, "/api/threads/s-t/messages?limit=200"]);
    expect(snapshot.groups!.map((held) => held.messages.length)).toEqual([SNAPSHOT_TAIL, 200]);
    expect(snapshot.groups![1]!.messages).toEqual(full.s.slice(-200));
  });

  it("asks once of a server that sends whole rooms", async () => {
    const old = vi.fn(async () => ({ bots: [pageOf("a")], groups: [roomPage("r"), roomPage("s")] }));
    const snapshot = await readChatSnapshot(() => ({ selectedId: "r" }), undefined, old as never);
    expect(snapshot.groups).toEqual([roomPage("r"), roomPage("s")]);
    expect(old).toHaveBeenCalledTimes(1);
  });

  it("asks for a whole page of a room the reader left partway up, so it reopens there", async () => {
    const read = vi.fn(async () => ({ bots: [pageOf("a")], groups: [roomPage("r"), roomTail("s")] }));
    rememberTranscriptPosition("r:r-t", { atEnd: false, rowId: "r-t-600" });
    rememberTranscriptPosition("s:s-t", { atEnd: true });
    await readChatSnapshot(() => ({ selectedId: "a", groups: [roomPage("r"), roomPage("s")], pendingQueued: {} }), undefined, read as never);
    forgetTranscriptPositions();
    expect(read.mock.calls).toEqual([[`/api/bots?messages=200&tail=${SNAPSHOT_TAIL}&runs=active&rooms=tail&own=1&open=a,r`]]);
  });

  it("asks for a whole page of a room that shows a queued message, whose landed row clears it", async () => {
    const read = vi.fn(async () => ({ bots: [pageOf("a")], groups: [roomTail("r"), roomPage("s")] }));
    const pendingQueued = { "s-t": [{ queueId: "q", text: "later" }], "b-t": [{ queueId: "q2", text: "bots send their own queue" }] };
    await readChatSnapshot(() => ({ selectedId: "a", groups: [roomPage("r"), roomPage("s")], pendingQueued }), undefined, read as never);
    expect(read.mock.calls).toEqual([[`/api/bots?messages=200&tail=${SNAPSHOT_TAIL}&runs=active&rooms=tail&own=1&open=a,s`]]);
  });

  it("fills a room that came to need its whole page while the snapshot was on its way, known before or not", async () => {
    let pendingQueued: AppState["pendingQueued"] = {};
    const read = vi.fn(async (path: string) => {
      if (!path.startsWith("/api/bots?")) return path.includes("/r-t/") ? page("r") : page("s");
      rememberTranscriptPosition("r:r-t", { atEnd: false, rowId: "r-t-600" });
      pendingQueued = { "s-t": [{ queueId: "q", text: "later" }] };
      return { bots: [pageOf("a")], groups: [roomTail("r"), roomTail("s"), roomTail("d")] };
    });
    const snapshot = await readChatSnapshot(() => ({ selectedId: "a", groups: [roomPage("s")], pendingQueued }), undefined, read as never);
    forgetTranscriptPositions();
    expect(read.mock.calls.map(([path]) => path)).toEqual([`/api/bots?messages=200&tail=${SNAPSHOT_TAIL}&runs=active&rooms=tail&own=1&open=a`, "/api/threads/r-t/messages?limit=200", "/api/threads/s-t/messages?limit=200"]);
    expect(snapshot.groups!.map((held) => held.messages.length)).toEqual([200, 200, SNAPSHOT_TAIL]);
  });
});

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

describe("the store with a tailed snapshot", () => {
  const requests: string[] = [];
  let holdOlder: ((path: string) => Promise<void>) | undefined;
  const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
  let seen!: AppState;
  let dispatch!: Dispatch<Action>;
  let root: Root;
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

  beforeAll(async () => {
    vi.stubGlobal("EventSource", FixtureEventSource);
    vi.stubGlobal("fetch", (path: string) => {
      requests.push(path);
      if (path.startsWith("/api/bots?")) return json({ bots: [pageOf("a"), tailOf("b"), tailOf("c")], groups: [{ ...roomTail("r"), unread: true, lastReadMessageId: "r-t-450" }, roomTail("s"), roomTail("d")] });
      const older = /^\/api\/threads\/([a-z])-t\/messages\?limit=(\d+)&before=(.+)$/.exec(path);
      if (older) {
        const rows = full[older[1] as keyof typeof full], size = Number(older[2]), at = rows.findIndex((message) => message.id === decodeURIComponent(older[3]!));
        const page = () => json({ messages: rows.slice(Math.max(0, at - size), at), hasMore: at > size });
        return holdOlder ? holdOlder(path).then(page) : page();
      }
      return json({});
    });
    const { StoreProvider, useStore } = await import("./store");
    function Probe() {
      ({ state: seen, dispatch } = useStore());
      return null;
    }
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
    await settle();
    FixtureEventSource.opened[0]!.send({ kind: "hello", resumed: false, cursor: "run:0" });
    await settle();
  });
  afterAll(() => {
    root.unmount();
    vi.unstubAllGlobals();
  });

  it("opens on a whole page, and fills a tailed conversation up to the page a reconnect sends as soon as it opens", async () => {
    expect(requests.find((path) => path.startsWith("/api/bots?"))).toContain(`tail=${SNAPSHOT_TAIL}`);
    expect(seen.selectedId).toBe("a");
    expect(seen.bots.find((held) => held.id === "a")!.messages).toHaveLength(200);
    const before = seen.bots.find((held) => held.id === "b")!;
    expect(before.messages).toHaveLength(SNAPSHOT_TAIL);

    flushSync(() => dispatch({ type: "select", id: "b" }));
    await vi.waitFor(() => expect(seen.bots.find((held) => held.id === "b")!.messages).toHaveLength(200));
    const after = seen.bots.find((held) => held.id === "b")!;
    expect(after.messages).toEqual(pageOf("b").messages);
    expect(after.hasMore).toBe(true);
    expect(requests.filter((path) => path.startsWith("/api/threads/b-t/messages"))).toHaveLength(1);

    flushSync(() => dispatch({ type: "select", id: "a" }));
    flushSync(() => dispatch({ type: "select", id: "b" }));
    await settle();
    expect(requests.filter((path) => path.startsWith("/api/threads/b-t/messages"))).toHaveLength(1);
  });

  const held = (id: string) => [...seen.bots, ...seen.groups].find((owner) => owner.id === id)!;
  const pagesOf = (id: string) => requests.filter((path) => path.startsWith(`/api/threads/${id}-t/messages`));

  it("fills a tailed room up to the page a reconnect sends as soon as it opens, then pages further on scroll, and places its unread divider", async () => {
    expect(held("r").messages).toHaveLength(SNAPSHOT_TAIL);
    expect(pagesOf("r")).toEqual([]);
    flushSync(() => dispatch({ type: "select", id: "r" }));
    await vi.waitFor(() => expect(held("r").messages).toHaveLength(200));
    expect(held("r").messages).toEqual(roomPage("r").messages);
    expect(pagesOf("r")).toHaveLength(1);

    flushSync(() => dispatch({ type: "loadOlderMessages", threadId: "r-t" }));
    await vi.waitFor(() => expect(held("r").messages).toHaveLength(400));
    expect(held("r").messages).toEqual(full.r.slice(-400));
    expect(seen.unreadDivider).toMatchObject({ threadId: "r-t", messageId: "r-t-691" });
  });

  // Opening the conversation and the jump both ask for the page before the tail; either answer may come last.
  it.each([["s", 1], ["c", 1], ["d", 2]] as const)("lands on a search hit older than the page opening %s loads, when request %i for that page answers last", async (id, last) => {
    const { landOnSearchHit } = await import("@/lib/focus-message");
    const rows = full[id], first = held(id).messages[0]!.id, hitId = `${id}-t-15`;
    let asked = 0, release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    holdOlder = (path) => path.endsWith(`before=${first}`) && ++asked === last ? released : Promise.resolve();
    const jump = landOnSearchHit({ name: id, role: "bot", kind: "text", at: 15, snippet: "x", matchStart: 0, matchLength: 1, onActivePath: true,
      ...(id === "c" ? { botId: id } : { groupId: id }), threadId: `${id}-t`, messageId: hitId }, seen, dispatch, true);
    await vi.waitFor(() => expect(held(id).messages.length).toBeGreaterThan(SNAPSHOT_TAIL));
    expect(asked).toBe(2);
    release();
    await jump;
    await settle();
    holdOlder = undefined;
    expect(held(id).messages).toEqual(rows);
    expect(held(id).hasMore).toBe(false);
    expect(seen.focusMessage).toMatchObject({ threadId: `${id}-t`, messageId: hitId });
  });
});
