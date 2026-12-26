import { afterEach, describe, expect, it, vi } from "vitest";
import type { HeadlessClient } from "./client.ts";
import { follow } from "./follow.ts";

afterEach(() => { vi.useRealTimers(); });

describe("following the server", () => {
  it("leaves a line that went quiet without closing, and goes on from its last frame on a new one", async () => {
    vi.useFakeTimers();
    const asked: string[] = [], heard: string[] = [], ended: number[] = [];
    const lines: ReadableStreamDefaultController<Uint8Array>[] = [];
    const client = { raw: async (path: string) => {
      const at = asked.push(path) - 1;
      return new Response(new ReadableStream<Uint8Array>({ start: (line) => { lines[at] = line; }, cancel: () => { ended.push(at); } }));
    } } as unknown as HeadlessClient;
    const say = async (at: number, frame: object, id?: string) => {
      lines[at]!.enqueue(new TextEncoder().encode(`${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(frame)}\n\n`));
      await vi.advanceTimersByTimeAsync(0);
    };
    const stop = new AbortController(), drops: number[] = [];
    const running = (async () => {
      for await (const { frame } of follow(client, { query: { screens: "off" }, signal: stop.signal, onDrop: (inMs) => { drops.push(inMs); } })) heard.push(frame.kind);
    })();
    await vi.advanceTimersByTimeAsync(0);
    await say(0, { kind: "hello" }, "c1");
    for (let pings = 0; pings < 8; pings++) {
      await vi.advanceTimersByTimeAsync(15_000);
      await say(0, { kind: "ping" });
    }
    expect(asked, "two minutes of pings alone").toHaveLength(1);

    await vi.advanceTimersByTimeAsync(39_000);
    expect(drops).toEqual([]);
    await vi.advanceTimersByTimeAsync(6_000);
    expect({ drops, ended }).toEqual({ drops: [1_000], ended: [0] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked).toEqual(["/api/events?screens=off", "/api/events?screens=off&since=c1"]);
    await say(1, { kind: "message" }, "c2");
    expect(heard.filter((kind) => kind !== "ping")).toEqual(["hello", "message"]);

    stop.abort();
    lines[1]!.error(stop.signal.reason);
    await running;
    expect(vi.getTimerCount()).toBe(0);
  });
});
