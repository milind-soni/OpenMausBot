// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readChatSnapshot } from "./chat-snapshot";
import {
  chatSnapshotPath, dropFirstSnapshot, firstChatSnapshotPath, openAfterFirstSnapshot, startFirstSnapshot,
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

  it.each(["headers", "body"])("opens without a cursor when the first snapshot stalls at %s", async (phase) => {
    vi.useFakeTimers();
    try {
      const pending = new Promise<never>(() => {});
      const readBody = vi.fn(() => pending);
      let signal: AbortSignal | null | undefined;
      vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
        signal = init?.signal;
        return phase === "headers" ? pending : { ok: true, json: readBody };
      }));
      const apply = vi.fn(async () => true);
      const open = vi.fn();
      startFirstSnapshot();
      openAfterFirstSnapshot(() => true, apply, open);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(open).not.toHaveBeenCalled();
      if (phase === "body") expect(readBody).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(open).toHaveBeenCalledExactlyOnceWith(null);
      expect(apply).not.toHaveBeenCalled();
      expect(signal?.aborted).toBe(true);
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
