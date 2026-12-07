import { describe, expect, it } from "vitest";
import { createThreadPrefetch, PREFETCH_AT_ONCE, PREFETCH_DELAY_MS, PREFETCH_KEEP_MS, PREFETCH_MAX_PAGES, type PrefetchedPage } from "./thread-prefetch";
import { mayReadAhead, ownerMayReadAhead } from "./use-thread-prefetch";
import { initialState, type AppState, type Bot } from "./store";

function harness(allowed: (ownerId: string, threadId: string) => boolean = () => true) {
  let clock = 0;
  const timers: Array<{ at: number; run: () => void; cancelled: boolean }> = [];
  const reads: Array<{ threadId: string; signal: AbortSignal; settle: (page: PrefetchedPage) => void }> = [];
  const prefetch = createThreadPrefetch({
    read: (threadId, signal) => new Promise((settle) => reads.push({ threadId, signal, settle })),
    allowed,
    now: () => clock,
    later: (run, ms) => {
      const timer = { at: clock + ms, run, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
  });
  const advance = (ms: number) => {
    clock += ms;
    for (const timer of timers.splice(0)) {
      if (timer.cancelled) continue;
      if (timer.at <= clock) timer.run();
      else timers.push(timer);
    }
  };
  const settle = async (index: number, page: PrefetchedPage = { messages: [] }) => {
    reads[index]!.settle(page);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  };
  return { prefetch, reads, advance, settle, setClock: (at: number) => { clock = at; } };
}

describe("reading a conversation ahead", () => {
  it("reads only after the pointer has rested for the delay, and not at all if it leaves first", () => {
    const { prefetch, reads, advance } = harness();
    prefetch.intend("bot", "t1");
    advance(PREFETCH_DELAY_MS - 1);
    expect(reads).toHaveLength(0);
    prefetch.leave("t1");
    advance(10);
    expect(reads).toHaveLength(0);
    prefetch.intend("bot", "t1");
    advance(PREFETCH_DELAY_MS);
    expect(reads.map((read) => read.threadId)).toEqual(["t1"]);
  });

  it("reads each conversation once, and two at a time", async () => {
    const { prefetch, reads, advance, settle } = harness();
    for (const id of ["a", "b", "c", "a"]) prefetch.intend("bot", id);
    prefetch.intend("bot", "a");
    advance(PREFETCH_DELAY_MS);
    expect(reads.map((read) => read.threadId)).toEqual(["a", "b"]);
    expect(prefetch.reading()).toBe(PREFETCH_AT_ONCE);
    await settle(0, { messages: [{ id: "m" } as never] });
    expect(reads.map((read) => read.threadId)).toEqual(["a", "b", "c"]);
    prefetch.intend("bot", "a");
    advance(PREFETCH_DELAY_MS);
    expect(reads).toHaveLength(3);
    expect(prefetch.peek("a")?.messages).toHaveLength(1);
  });

  it("cancels a read when the pointer leaves, unless the conversation is being opened", () => {
    const { prefetch, reads, advance } = harness();
    prefetch.intend("bot", "a");
    prefetch.intend("bot", "b");
    advance(PREFETCH_DELAY_MS);
    const stop = prefetch.want("b");
    prefetch.leave("a");
    prefetch.leave("b");
    expect(reads[0]!.signal.aborted).toBe(true);
    expect(reads[1]!.signal.aborted).toBe(false);
    stop();
  });

  it("forgets a page after its keep time, and keeps at most the ceiling", async () => {
    const { prefetch, reads, advance, settle, setClock } = harness();
    for (let index = 0; index < PREFETCH_MAX_PAGES + 2; index++) {
      prefetch.intend("bot", `t${index}`);
      advance(PREFETCH_DELAY_MS);
      await settle(index);
    }
    expect(reads).toHaveLength(PREFETCH_MAX_PAGES + 2);
    expect(prefetch.peek("t0")).toBeUndefined();
    expect(prefetch.peek(`t${PREFETCH_MAX_PAGES + 1}`)).toBeDefined();
    setClock(10_000_000);
    expect(prefetch.peek(`t${PREFETCH_MAX_PAGES + 1}`)).toBeUndefined();
    expect(PREFETCH_KEEP_MS).toBeLessThan(10_000_000);
  });

  it("asks nothing where reading ahead is not allowed", () => {
    const { prefetch, reads, advance } = harness(() => false);
    prefetch.intend("bot", "a");
    advance(PREFETCH_DELAY_MS);
    expect(reads).toHaveLength(0);
  });
});

const bot = (id: string, extra: Partial<Bot> = {}) => ({ id, threadId: `${id}-open`, tasks: [{ threadId: `${id}-open` }, { threadId: `${id}-other` }], ...extra } as Bot);
const live = (bots: Bot[]): AppState => ({ ...initialState, bots, hydrated: true });

describe("what may be read ahead", () => {
  it("only another conversation of this server's own bot, on an unmetered link, once the page is live", () => {
    const state = live([bot("a"), bot("cloud:b"), bot("link-0a1b2c3d-c"), bot("moved", { movedTo: { origin: "x" } as never })]);
    expect(mayReadAhead(state, "a", "a-other", false)).toBe(true);
    expect(mayReadAhead(state, "a", "a-open", false)).toBe(false);
    expect(mayReadAhead(state, "a", "elsewhere", false)).toBe(false);
    expect(mayReadAhead(state, "a", "a-other", true)).toBe(false);
    expect(mayReadAhead(state, "cloud:b", "cloud:b-other", false)).toBe(false);
    expect(mayReadAhead(state, "link-0a1b2c3d-c", "link-0a1b2c3d-c-other", false)).toBe(false);
    expect(mayReadAhead(state, "moved", "moved-other", false)).toBe(false);
    expect(mayReadAhead({ ...state, hydrated: undefined }, "a", "a-other", false)).toBe(false);
  });

  it("an Inbox line's page only for a bot or room listed here, never another place's, a moved one or on a metered link", () => {
    const state = { ...live([bot("a"), bot("cloud:b"), bot("moved", { movedTo: { origin: "x" } as never })]), groups: [{ id: "room" } as never] };
    expect(ownerMayReadAhead(state, "a", false)).toBe(true);
    expect(ownerMayReadAhead(state, "room", false)).toBe(true);
    expect(ownerMayReadAhead(state, "a", true)).toBe(false);
    expect(ownerMayReadAhead(state, "gone", false)).toBe(false);
    expect(ownerMayReadAhead(state, "moved", false)).toBe(false);
    expect(ownerMayReadAhead(state, "cloud:b", false)).toBe(false);
  });
});
