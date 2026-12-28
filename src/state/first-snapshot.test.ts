// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readChatSnapshot } from "./chat-snapshot";
import {
  chatSnapshotPath, dropFirstSnapshot, FIRST_SNAPSHOT_MAX_MS, firstChatSnapshotPath, openWithFirstSnapshot, startFirstSnapshot,
} from "./first-snapshot";
import { HELD_FRAMES_MAX } from "./hydration";
import { loadThread, mayBeLeftOut } from "./left-out-runs";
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
  closed = false;
  close() { this.closed = true; }
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

const theme = vi.hoisted(() => ({ applied: [] as Array<string | undefined> }));
vi.mock("@/lib/theme/runtime", async (original) => ({
  ...await original<typeof import("@/lib/theme/runtime")>(), applyThemeFrame: (frame: { skin?: string }) => { theme.applied.push(frame.skin); },
}));

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
let requests: string[] = [];
let answer: (path: string) => unknown;

beforeEach(() => {
  requests = [];
  theme.applied = [];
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
      openWithFirstSnapshot(() => true, apply, open);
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
  const json = JSON.stringify({ cursor: "run:3", bots: [bot("é")], groups: [] });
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
    openWithFirstSnapshot(() => true, apply, open);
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
  const expectReadAgain = async (since: string | null) => {
    expect(signal?.aborted).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith(since);
    expect(apply).toHaveBeenCalledTimes(since === null ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
    if (since === null) await apply();
    expect(read).toHaveBeenCalledExactlyOnceWith(firstChatSnapshotPath());
  };

  it("uses a slow body that keeps arriving, with one request", async () => {
    await passes(4_000);
    await headers();
    for (let at = 0, size = 10; at < bytes.length; at += size, size = 40) {
      await passes(4_999);
      body.enqueue(bytes.slice(at, at + size));
      await passes(0);
      expect(open.mock.calls).toEqual(at === 0 ? [] : [["run:3"]]);
    }
    await passes(4_999);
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
    await expectReadAgain(null);
  });

  it.each([[0, null], [100, "run:3"]])("gives up on a body that stops after %i bytes, and reads again", async (sent, since) => {
    await headers();
    if (sent) {
      await passes(3_000);
      body.enqueue(bytes.slice(0, sent));
    }
    await passes(4_999);
    expect(read).not.toHaveBeenCalled();
    await passes(1);
    await expectReadAgain(since);
  });

  it("gives up on a body that keeps trickling in without an end, and reads again", async () => {
    await headers();
    for (let waited = 4_000; waited < FIRST_SNAPSHOT_MAX_MS; waited += 4_000) {
      await passes(4_000);
      body.enqueue(new Uint8Array([32]));
    }
    expect(open).not.toHaveBeenCalled();
    await passes(4_000);
    await expectReadAgain(null);
  });

  it("reads again at once when the connection drops halfway", async () => {
    await headers();
    body.enqueue(bytes.slice(0, 100));
    await passes(0);
    body.error(new TypeError("network error"));
    await passes(0);
    expect(open).toHaveBeenCalledExactlyOnceWith("run:3");
    expect(vi.getTimerCount()).toBe(0);
    expect(read).toHaveBeenCalledOnce();
  });

  it.each([401, 503])("drops a %i without waiting for its body", async (status) => {
    await headers(status);
    expect(open).toHaveBeenCalledExactlyOnceWith(null);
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

  it("opens the live events afresh when the snapshot could not be applied", async () => {
    apply.mockResolvedValue(false);
    await headers();
    body.enqueue(bytes);
    body.close();
    await passes(0);
    expect(open.mock.calls).toEqual([["run:3"], [null]]);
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

  describe("while the started snapshot still comes in", () => {
    const text = (id: string, seq: number, parentId: string) => ({ kind: "message", seq, threadId: "a-t", message: { id, at: seq, role: "bot", kind: "text", text: id, parentId } });
    const withMessages = (...ids: string[]) => ({ ...bot("a"), messages: [...bot("a").messages!, ...ids.map((id, at) => text(id, at + 2, at ? ids[at - 1]! : "a-1").message)], activeLeafId: ids.at(-1) ?? "a-1" });
    const shown = (store: Awaited<ReturnType<typeof mount>>) => store.seen().bots[0]?.messages.map((message) => message.id);
    let body: ReadableStreamDefaultController<Uint8Array>;
    const send = (part: string) => body.enqueue(new TextEncoder().encode(part));
    const finish = (list = bot("a")) => { send(`,"bots":${JSON.stringify([list])},"groups":[]}`); body.close(); };

    const opened = async (later: unknown) => {
      let first = true;
      answer = (path) => path.startsWith("/api/bots?") ? later : {};
      const answered = globalThis.fetch;
      vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
        if (!first || !path.startsWith("/api/bots?")) return answered(path, init);
        first = false;
        requests.push(path);
        return Promise.resolve(new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller; } })));
      });
      startFirstSnapshot();
      send('{"cursor":"run:7"');
      const store = await mount();
      const [stream] = FixtureEventSource.opened;
      expect(new URL(stream!.url, "http://page").searchParams.get("since")).toBe("run:7");
      stream!.onopen?.();
      return { store, stream: stream! };
    };

    it("connects, holds events and applies them in order after it", async () => {
      const { store, stream } = await opened(null);
      try {
        stream.send({ kind: "hello", resumed: true, cursor: "run:7" });
        stream.send(text("a-2", 8, "a-1"), "run:8");
        stream.send(text("a-3", 9, "a-2"), "run:9");
        await settle();
        expect(store.seen()).toMatchObject({ connected: true, bots: [] });
        expect(requests.filter((path) => path.startsWith("/api/"))).toHaveLength(1);
        finish();
        await vi.waitFor(() => expect(shown(store)).toEqual(["a-1", "a-2", "a-3"]));
        expect(snapshotReads()).toBe(1);
        expect(FixtureEventSource.opened).toHaveLength(1);
      } finally { store.unmount(); }
    });

    it("shows an event once that the snapshot read in its place already contains", async () => {
      const { store, stream } = await opened({ cursor: "run:8", bots: [withMessages("a-2")], groups: [] });
      try {
        stream.send({ kind: "hello", resumed: true, cursor: "run:7" });
        stream.send(text("a-2", 8, "a-1"), "run:8");
        stream.send(text("a-3", 9, "a-2"), "run:9");
        body.error(new TypeError("network error"));
        await vi.waitFor(() => expect(shown(store)).toEqual(["a-1", "a-2", "a-3"]));
        expect(snapshotReads()).toBe(2);
      } finally { store.unmount(); }
    });

    it("starts over with new live events when no snapshot could be read", async () => {
      const { store, stream } = await opened({ error: "not a snapshot" });
      try {
        stream.send({ kind: "hello", resumed: true, cursor: "run:7" });
        body.error(new TypeError("network error"));
        await vi.waitFor(() => expect(FixtureEventSource.opened).toHaveLength(2));
        expect(stream.closed).toBe(true);
        expect(new URL(FixtureEventSource.opened[1]!.url, "http://page").searchParams.has("since")).toBe(false);
        answer = (path) => path.startsWith("/api/bots?") ? { cursor: "run:8", bots: [bot("a")], groups: [] } : {};
        FixtureEventSource.opened[1]!.send({ kind: "hello", resumed: false, cursor: "run:8" });
        await vi.waitFor(() => expect(shown(store)).toEqual(["a-1"]));
      } finally { store.unmount(); }
    });

    it("goes on from the last event when the live events drop and come back", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      const { store, stream } = await opened(null);
      try {
        stream.send({ kind: "hello", resumed: true, cursor: "run:7" });
        stream.send(text("a-2", 8, "a-1"), "run:8");
        stream.onerror?.();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(FixtureEventSource.opened).toHaveLength(2);
        const back = FixtureEventSource.opened[1]!;
        expect(new URL(back.url, "http://page").searchParams.get("since")).toBe("run:8");
        back.onopen?.();
        back.send({ kind: "hello", resumed: true, cursor: "run:9" });
        back.send(text("a-3", 9, "a-2"), "run:9");
        finish();
        await vi.waitFor(() => expect(shown(store)).toEqual(["a-1", "a-2", "a-3"]));
        expect(snapshotReads()).toBe(1);
      } finally { store.unmount(); vi.useRealTimers(); }
    });

    it("draws it and reads a newer one when the server can't resume from its cursor", async () => {
      const { store, stream } = await opened({ cursor: "new:3", bots: [withMessages("a-2")], groups: [] });
      try {
        stream.send(text("old", 8, "a-1"), "run:8");
        stream.send({ kind: "hello", resumed: false, cursor: "new:3" });
        stream.send(text("a-3", 4, "a-2"), "new:4");
        await settle();
        expect(snapshotReads()).toBe(1);
        finish();
        await vi.waitFor(() => expect(shown(store)).toEqual(["a-1", "a-2", "a-3"]));
        expect(snapshotReads()).toBe(2);
      } finally { store.unmount(); }
    });

    const notification = { id: "n-1", kind: "reply", botId: "a", botName: "a", threadId: "a-t", title: "a", body: "Done", at: 1, read: false };

    it.each([
      { drop: "the server can't resume", cursor: "new:3" },
      { drop: "more events wait than it holds", cursor: `run:${HELD_FRAMES_MAX + 9}` },
    ])("still applies what no snapshot holds when $drop", async ({ cursor }) => {
      const { store, stream } = await opened({ cursor, bots: [bot("a")], groups: [] });
      try {
        stream.send({ kind: "hello", resumed: true, cursor: "run:7" });
        stream.send({ kind: "notify", notification }, "run:8");
        stream.send({ kind: "theme", skin: "midnight" }, "run:9");
        if (cursor === "new:3") stream.send({ kind: "hello", resumed: false, cursor });
        else for (let sent = 0; sent < HELD_FRAMES_MAX; sent++) stream.send({ kind: "groups.order", groupIds: [] }, `run:${sent + 10}`);
        await settle();
        expect(theme.applied).toEqual([]);
        finish();
        await vi.waitFor(() => expect(store.seen().notifications.map((entry) => entry.id)).toEqual(["n-1"]));
        expect(theme.applied).toEqual(["midnight"]);
        expect(snapshotReads()).toBe(2);
      } finally { store.unmount(); }
    });

    it("keeps the theme and the newest notices when more notices wait than it keeps", async () => {
      const { store, stream } = await opened({ cursor: "new:3", bots: [bot("a")], groups: [] });
      try {
        stream.send({ kind: "theme", skin: "midnight" }, "run:8");
        for (let sent = 1; sent <= 1_001; sent++) stream.send({ kind: "notify", notification: { ...notification, id: `n-${sent}` } }, `run:${sent + 8}`);
        stream.send({ kind: "hello", resumed: false, cursor: "new:3" });
        finish();
        await vi.waitFor(() => expect(theme.applied).toEqual(["midnight"]));
        const ids = store.seen().notifications.map((entry) => entry.id);
        expect(ids).toContain("n-1001");
        expect(ids).not.toContain("n-1");
      } finally { store.unmount(); }
    });

    it("asks for nothing more once the app is closed", async () => {
      const { store } = await opened(null);
      const asked = requests.length;
      store.unmount();
      finish();
      await settle();
      expect(requests).toHaveLength(asked);
    });

    describe("with finished automation runs left out of its list", () => {
      const COUNTS = { open: 1, settled: 0, archived: 0, runs: 2, settledMore: 0 };
      const shorter = { ...bot("a"), threadCounts: COUNTS } as BotAnnouncement;
      const { messages: _none, ...announced } = shorter;
      const listed = (store: Awaited<ReturnType<typeof mount>>) => store.seen().bots[0]?.tasks?.map((task) => [task.threadId, task.busy ?? false]);

      it("shows a run that worked and finished meanwhile as finished", async () => {
        const { store, stream } = await opened(null);
        try {
          stream.send({ kind: "hello", resumed: true, cursor: "run:7" });
          stream.send({ kind: "bot", tasksPartial: true, bot: { ...announced, tasks: [{ threadId: "run-1", title: "Run", createdAt: 2, routineRunId: "r-1", busy: true, activity: "working" }] } }, "run:8");
          stream.send({ kind: "bot", bot: announced }, "run:9");
          finish(shorter);
          await vi.waitFor(() => expect(listed(store)).toEqual([["a-t", false], ["run-1", false]]));
          expect(snapshotReads()).toBe(1);
        } finally { store.unmount(); }
      });

      it.each([
        { events: "applied", gone: "gone-1", asks: 0 },
        { events: "dropped for a newer snapshot", gone: "gone-2", asks: 1 },
      ])("does not bring back a run deleted meanwhile when the events are $events", async ({ gone, asks }) => {
        const { store, stream } = await opened({ cursor: "new:3", bots: [shorter], groups: [] });
        const path = `/api/bots/a/threads/${gone}`, answered = globalThis.fetch;
        vi.stubGlobal("fetch", (asked: string, init?: RequestInit) => {
          if (asked !== path) return answered(asked, init);
          requests.push(asked);
          return Promise.resolve(new Response(JSON.stringify({ error: "gone" }), { status: 404 }));
        });
        try {
          stream.send({ kind: "hello", resumed: true, cursor: "run:7" });
          stream.send({ kind: "thread.deleted", botId: "a", threadIds: [gone] }, "run:8");
          if (asks) stream.send({ kind: "hello", resumed: false, cursor: "new:3" });
          finish(shorter);
          await vi.waitFor(() => expect(store.seen().bots).toHaveLength(1));
          await settle();
          expect(mayBeLeftOut(store.seen().bots[0]!, gone)).toBe(asks > 0);
          const learned = vi.fn();
          await loadThread(learned, "a", gone);
          expect(learned).not.toHaveBeenCalled();
          expect(mayBeLeftOut(store.seen().bots[0]!, gone)).toBe(false);
          expect(requests.filter((asked) => asked === path)).toHaveLength(asks);
        } finally { store.unmount(); }
      });
    });

    it("reads a newer one when more events wait than it holds", async () => {
      const { store, stream } = await opened({ cursor: `run:${HELD_FRAMES_MAX + 7}`, bots: [withMessages("a-2")], groups: [] });
      try {
        stream.send({ kind: "hello", resumed: true, cursor: "run:7" });
        stream.send(text("a-2", 8, "a-1"), "run:8");
        const other = { kind: "groups.order", groupIds: [] };
        for (let held = 1; held < HELD_FRAMES_MAX; held++) stream.send(other, `run:${held + 8}`);
        stream.send(text("a-3", HELD_FRAMES_MAX + 8, "a-2"), `run:${HELD_FRAMES_MAX + 8}`);
        finish();
        await vi.waitFor(() => expect(shown(store)).toEqual(["a-1", "a-2", "a-3"]));
        expect(snapshotReads()).toBe(2);
      } finally { store.unmount(); }
    });
  });
});

describe("returning to a warm desktop workspace", () => {
  const key = "a".repeat(64), digest = "b".repeat(64), validator = "c".repeat(64);
  const confirmed = () => new Response(null, { status: 204, headers: {
    "x-omb-warm": key, "x-omb-digest": digest, "x-omb-cursor": "run:9",
  } });
  afterEach(() => { delete window.ogb; dropFirstSnapshot(); });
  it("keeps the first answer and resumes the same bots from the newly confirmed cursor", async () => {
    let tail: string | undefined;
    const warm = vi.fn(async (op: string, proof?: string, value?: string) => {
      if (op === "validator") return tail ? validator : null;
      if (op === "save") tail = value;
      if (op === "read" && proof === key && value === digest) return tail ?? null;
      return null;
    });
    Object.assign(window, { ogb: { workspaces: { warm } } });
    const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ cursor: "run:1", bots: [bot("é")], groups: [] }),
      { headers: { "x-omb-warm": key } })).mockResolvedValueOnce(confirmed());
    vi.stubGlobal("fetch", fetch);
    startFirstSnapshot();
    const read = () => readChatSnapshot(() => ({ selectedId: "" }), undefined, vi.fn() as never);
    expect((await read()).bots[0]!.id).toBe("é");
    expect(tail).not.toContain("run:1");
    startFirstSnapshot();
    const opened = vi.fn();
    openWithFirstSnapshot(() => true, async () => { expect((await read()).bots[0]!.id).toBe("é"); return true; }, opened);
    await settle();
    expect(opened).toHaveBeenCalledExactlyOnceWith("run:9");
    expect(fetch.mock.calls[1]![1].headers["x-omb-warm"]).toBe(validator);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("retries once without a validator on eviction and never reads after a refusal", async () => {
    const warm = vi.fn(async (action: string) => action === "validator" ? validator : null);
    Object.assign(window, { ogb: { workspaces: { warm } } });
    const fetch = vi.fn().mockResolvedValueOnce(confirmed())
      .mockResolvedValueOnce(new Response(JSON.stringify({ cursor: "run:10", bots: [], groups: [] })))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", fetch);
    startFirstSnapshot();
    expect((await readChatSnapshot(() => ({ selectedId: "" }), undefined, vi.fn() as never)).bots).toEqual([]);
    expect(fetch.mock.calls[1]![1].headers["x-omb-warm"]).toBeUndefined();
    warm.mockClear();
    startFirstSnapshot();
    await settle();
    expect(warm.mock.calls).toEqual([["validator"], ["drop"]]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
