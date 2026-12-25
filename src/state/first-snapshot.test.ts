// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readChatSnapshot } from "./chat-snapshot";
import {
  chatSnapshotPath, dropFirstSnapshot, FIRST_SNAPSHOT_MAX_MS, firstChatSnapshotPath, firstSnapshotArriving, onFirstSnapshotArriving, openAfterFirstSnapshot,
  startFirstSnapshot,
} from "./first-snapshot";
import type { AppState, BotAnnouncement } from "./store";

const bot = (id: string): BotAnnouncement => ({
  id, threadId: `${id}-t`, name: id, title: "", description: "", notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "fake", model: "m" }, tasks: [{ threadId: `${id}-t`, title: "Thread", createdAt: 1 }],
  messages: [{ id: `${id}-1`, at: 1, role: "user", kind: "text", text: "hi", parentId: null }], hasMore: false, activeLeafId: `${id}-1`,
} as BotAnnouncement);

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
let requests: string[] = [];
let answer: (path: string) => unknown;

beforeEach(() => {
  requests = [];
  FixtureEventSource.opened = [];
  localStorage.clear();
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", (path: string) => {
    requests.push(path);
    return Promise.resolve(new Response(JSON.stringify(answer(path) ?? {}), { status: 200 }));
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("the snapshot started while the app loads", () => {
  it("ignores a late cursor after opening the live stream without one", async () => {
    vi.useFakeTimers();
    try {
      let finish!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => { finish = resolve; });
      vi.stubGlobal("fetch", () => pending);
      const apply = vi.fn(async () => true);
      const open = vi.fn();
      startFirstSnapshot();
      openAfterFirstSnapshot(() => true, apply, open);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(open).toHaveBeenCalledExactlyOnceWith(null);

      finish(new Response(JSON.stringify({ cursor: "stale:7" })));
      await vi.advanceTimersByTimeAsync(0);
      expect(apply).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledExactlyOnceWith(null);
    } finally {
      dropFirstSnapshot();
      vi.useRealTimers();
    }
  });

  it("is the first snapshot's answer, once, with no second request", async () => {
    answer = () => ({ bots: [bot("a")], groups: [], cursor: "run:3" });
    startFirstSnapshot();
    expect(requests).toEqual([firstChatSnapshotPath()]);
    const first = await readChatSnapshot(() => ({ selectedId: "" }), undefined, vi.fn() as never);
    expect(first.bots.map((sent) => sent.id)).toEqual(["a"]);
    const read = vi.fn(async () => ({ bots: [], groups: [] }));
    await readChatSnapshot(() => ({ selectedId: "" }), undefined, read as never);
    expect(read).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
  });

  it("is dropped for a snapshot of other conversations, which is read", async () => {
    answer = () => ({ bots: [bot("a")], groups: [] });
    startFirstSnapshot();
    const read = vi.fn(async () => ({ bots: [bot("b")], groups: [] }));
    const snapshot = await readChatSnapshot(() => ({ selectedId: "b" }), undefined, read as never);
    expect(read.mock.calls).toEqual([[chatSnapshotPath(["b"])]]);
    expect(snapshot.bots.map((sent) => sent.id)).toEqual(["b"]);
  });
});

describe("how long the started snapshot may take", () => {
  const json = JSON.stringify({ bots: [bot("é")], groups: [], cursor: "run:3" });
  const bytes = new TextEncoder().encode(json);
  let signal: AbortSignal | null | undefined;
  let answerWith: (response: Response) => void;
  let body: ReadableStreamDefaultController<Uint8Array>;
  let fetches: number;
  let open: ReturnType<typeof vi.fn<(since: string | null) => void>>;
  let apply: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  let read: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetches = 0;
    vi.stubGlobal("fetch", (_path: string, init?: RequestInit) => {
      fetches += 1;
      signal = init?.signal;
      return new Promise<Response>((resolve, reject) => {
        answerWith = resolve;
        signal?.addEventListener("abort", () => reject(signal!.reason));
      });
    });
    read = vi.fn(async () => ({ bots: [bot("again")], groups: [] }));
    apply = vi.fn(async () => {
      await readChatSnapshot(() => ({ selectedId: "" }), undefined, read as never);
      return true;
    });
    open = vi.fn();
    startFirstSnapshot();
    openAfterFirstSnapshot(() => true, apply, open);
  });
  afterEach(() => {
    dropFirstSnapshot();
    vi.useRealTimers();
  });

  const passes = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const headers = async (status = 200) => {
    answerWith(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
        signal?.addEventListener("abort", () => controller.error(signal!.reason));
      },
    }), { status }));
    await passes(0);
  };
  const expectReadAgain = async () => {
    expect(signal?.aborted).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith(null);
    expect(apply).not.toHaveBeenCalled();
    expect(firstSnapshotArriving()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await apply();
    expect(read).toHaveBeenCalledExactlyOnceWith(firstChatSnapshotPath());
  };

  it("uses a slow body that keeps arriving, with one request", async () => {
    await passes(4_000);
    await headers();
    for (let at = 0; at < bytes.length; at += 40) {
      await passes(4_999);
      body.enqueue(bytes.slice(at, at + 40));
    }
    await passes(4_999);
    expect(open).not.toHaveBeenCalled();
    body.close();
    await passes(0);
    expect(open).toHaveBeenCalledExactlyOnceWith("run:3");
    expect(apply).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(fetches).toBe(1);
    expect(signal?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up on a server that doesn't answer, and reads again", async () => {
    await passes(4_999);
    expect(open).not.toHaveBeenCalled();
    await passes(1);
    await expectReadAgain();
  });

  it.each([0, 100])("gives up on a body that stops after %i bytes, and reads again", async (sent) => {
    await headers();
    if (sent) {
      await passes(3_000);
      body.enqueue(bytes.slice(0, sent));
    }
    await passes(4_999);
    expect(open).not.toHaveBeenCalled();
    await passes(1);
    await expectReadAgain();
  });

  it("gives up on a body that keeps trickling in without an end, and reads again", async () => {
    await headers();
    for (let waited = 4_000; waited < FIRST_SNAPSHOT_MAX_MS; waited += 4_000) {
      await passes(4_000);
      body.enqueue(new Uint8Array([32]));
    }
    expect(open).not.toHaveBeenCalled();
    await passes(4_000);
    await expectReadAgain();
  });

  it("reads again at once when the connection drops halfway", async () => {
    await headers();
    body.enqueue(bytes.slice(0, 100));
    await passes(0);
    body.error(new TypeError("network error"));
    await passes(0);
    expect(open).toHaveBeenCalledExactlyOnceWith(null);
    expect(vi.getTimerCount()).toBe(0);
    await apply();
    expect(read).toHaveBeenCalledOnce();
  });

  it.each([401, 503])("drops a %i without waiting for its body", async (status) => {
    await headers(status);
    expect(open).toHaveBeenCalledExactlyOnceWith(null);
    expect(firstSnapshotArriving()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["[]", "<html>", '{"bots":['])("drops a body that is not a JSON object: %s", async (text) => {
    await headers();
    body.enqueue(new TextEncoder().encode(text));
    body.close();
    await passes(0);
    expect(open).toHaveBeenCalledExactlyOnceWith(null);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says it is arriving from the answer to the body's end", async () => {
    const heard: boolean[] = [];
    const stop = onFirstSnapshotArriving((arriving) => heard.push(arriving));
    expect(firstSnapshotArriving()).toBe(false);
    await headers();
    expect(firstSnapshotArriving()).toBe(true);
    body.enqueue(bytes);
    body.close();
    await passes(0);
    expect(heard).toEqual([true, false]);
    stop();
  });
});

describe("a store opened with a started snapshot", () => {
  const mount = async () => {
    let seen!: AppState;
    const { StoreProvider, useStore } = await import("./store");
    function Probe() { ({ state: seen } = useStore()); return null; }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
    await settle();
    return { seen: () => seen, unmount: () => root.unmount() };
  };
  const snapshotReads = () => requests.filter((path) => path.startsWith("/api/bots?")).length;

  it("shows it before the live events say hello, and resumes them from its cursor", async () => {
    answer = (path) => path.startsWith("/api/bots?") ? { bots: [bot("a")], groups: [], cursor: "run:7" } : {};
    startFirstSnapshot();
    const store = await mount();
    try {
      expect(store.seen().bots.map((shown) => shown.id)).toEqual(["a"]);
      expect(store.seen().selectedId).toBe("a");
      expect(FixtureEventSource.opened).toHaveLength(1);
      expect(new URL(FixtureEventSource.opened[0]!.url, "http://page").searchParams.get("since")).toBe("run:7");
      FixtureEventSource.opened[0]!.send({ kind: "hello", resumed: true, cursor: "run:7" });
      await settle();
      expect(snapshotReads()).toBe(1);
    } finally { store.unmount(); }
  });

  it("shows a message sent after the snapshot was read and before the live events opened", async () => {
    answer = (path) => path.startsWith("/api/bots?") ? { bots: [bot("a")], groups: [], cursor: "run:7" } : {};
    startFirstSnapshot();
    const store = await mount();
    try {
      const [stream] = FixtureEventSource.opened;
      expect(new URL(stream!.url, "http://page").searchParams.get("since")).toBe("run:7");
      stream!.send({ kind: "hello", resumed: true, cursor: "run:8" });
      stream!.send({ kind: "message", seq: 8, threadId: "a-t", message: { id: "a-2", at: 2, role: "bot", kind: "text", text: "meanwhile", parentId: "a-1" } }, "run:8");
      await vi.waitFor(() => expect(store.seen().bots[0]!.messages.map((message) => message.id)).toEqual(["a-1", "a-2"]));
      expect(snapshotReads()).toBe(1);
    } finally { store.unmount(); }
  });

  it("reads the snapshot again after hello when the server can't resume from its cursor", async () => {
    answer = (path) => path.startsWith("/api/bots?") ? { bots: [bot("a")], groups: [], cursor: "run:7" } : {};
    startFirstSnapshot();
    const store = await mount();
    try {
      answer = (path) => path.startsWith("/api/bots?") ? { bots: [bot("a"), bot("b")], groups: [], cursor: "run:9" } : {};
      FixtureEventSource.opened.at(-1)!.send({ kind: "hello", resumed: false, cursor: "run:9" });
      await settle();
      expect(snapshotReads()).toBe(2);
      expect(store.seen().bots.map((shown) => shown.id)).toEqual(["a", "b"]);
    } finally { store.unmount(); }
  });

  it("waits for hello and reads a new snapshot when the started one has no cursor", async () => {
    answer = (path) => path.startsWith("/api/bots?") ? { bots: [bot("a")], groups: [] } : {};
    startFirstSnapshot();
    const store = await mount();
    try {
      expect(store.seen().bots).toEqual([]);
      expect(new URL(FixtureEventSource.opened.at(-1)!.url, "http://page").searchParams.has("since")).toBe(false);
      FixtureEventSource.opened.at(-1)!.send({ kind: "hello", resumed: false, cursor: "run:1" });
      await settle();
      expect(snapshotReads()).toBe(2);
      expect(store.seen().bots.map((shown) => shown.id)).toEqual(["a"]);
    } finally { store.unmount(); }
  });
});
