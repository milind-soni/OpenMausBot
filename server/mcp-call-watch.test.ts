import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCallWatch, createStandingClient, WATCH_EVERY_MS, WATCH_SILENT_MS, type CallStanding } from "./mcp-call-watch.ts";

describe("createCallWatch", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function watched(answer: () => CallStanding | null | Promise<CallStanding | null>) {
    const asked: string[] = [];
    const stopped: unknown[] = [];
    const watch = createCallWatch({
      ask: async (key) => { asked.push(key); return answer(); },
      stop: (...how) => { stopped.push(how); },
    });
    return { asked, stopped, watch };
  }

  it("asks once a second while a call runs, and has no timer while none does", async () => {
    const { asked, stopped, watch } = watched(() => "on");
    expect(vi.getTimerCount()).toBe(0);
    watch("1");
    await vi.advanceTimersByTimeAsync(WATCH_EVERY_MS - 1);
    expect(asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * WATCH_EVERY_MS + 1);
    expect(asked).toEqual(["1", "1", "1"]);
    watch(undefined);
    expect(vi.getTimerCount()).toBe(0);
    expect(stopped).toEqual([]);
  });

  it.each(["ended", "person"] as const)("stops the call once the app says %s", async (standing) => {
    const { asked, stopped, watch } = watched(() => standing);
    watch("1");
    await vi.advanceTimersByTimeAsync(5 * WATCH_EVERY_MS);
    expect(asked).toEqual(["1"]);
    expect(stopped).toEqual([["1", standing]]);
  });

  it("goes on while the app misses a few questions, and stops after it said nothing for 30 seconds", async () => {
    let says: CallStanding | null = null;
    const { stopped, watch } = watched(() => says);
    watch("1");
    await vi.advanceTimersByTimeAsync(WATCH_SILENT_MS - WATCH_EVERY_MS);
    says = "on";
    await vi.advanceTimersByTimeAsync(WATCH_EVERY_MS);
    says = null;
    await vi.advanceTimersByTimeAsync(WATCH_SILENT_MS - WATCH_EVERY_MS);
    expect(stopped).toEqual([]);
    await vi.advanceTimersByTimeAsync(WATCH_EVERY_MS);
    expect(stopped).toEqual([["1", null]]);
  });

  it("asks one question at a time, and drops the answer about a call that ended meanwhile", async () => {
    let answer!: (standing: CallStanding) => void;
    const { asked, stopped, watch } = watched(() => new Promise<CallStanding>((settle) => { answer = settle; }));
    watch("1");
    await vi.advanceTimersByTimeAsync(4 * WATCH_EVERY_MS);
    expect(asked).toEqual(["1"]);
    watch("2");
    answer("ended");
    await vi.advanceTimersByTimeAsync(WATCH_EVERY_MS);
    expect(asked).toEqual(["1", "2"]);
    expect(stopped).toEqual([]);
  });
});

describe("createStandingClient", () => {
  const control = { url: "http://control.test/gate?botId=b", token: "t" };

  it("asks about the call by when it was sent and by the takes it was let through with", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ standing: "on" }));
    const ask = createStandingClient(control, fetchImpl as unknown as typeof fetch);
    expect(await ask({ arrivedAt: 12, takes: 3 })).toBe("on");
    await ask({ arrivedAt: 13 });
    expect(fetchImpl.mock.calls.map(([url]: unknown[]) => url)).toEqual(["http://control.test/gate?botId=b&running=12&takes=3", "http://control.test/gate?botId=b&running=13"]);
    expect(fetchImpl.mock.calls[0]).toMatchObject([{}, { headers: { authorization: "Bearer t" } }]);
  });

  it.each([
    ["ended", () => new Response("", { status: 401 })],
    [null, () => new Response("", { status: 503 })],
    [null, () => Response.json({ standing: "maybe" })],
    [null, () => Response.json({ held: false, helpOpen: false })],
    [null, () => new Response("no json")],
    [null, () => { throw new Error("refused"); }],
  ])("reads %s from what the app answers", async (standing, answer) => {
    expect(await createStandingClient(control, (async () => answer()) as typeof fetch)({ arrivedAt: 1 })).toBe(standing);
  });
});
