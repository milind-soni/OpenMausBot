import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelledKey, createCallTurns } from "./mcp-call-turns.ts";

const call = (id: number | string, name = "click") => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } });
const key = (id: number | string) => JSON.stringify(id);
const cancel = (id: number | string) => JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "Stopped" } });
const settle = () => new Promise((done) => setImmediate(done));

function connection(options: Partial<Parameters<typeof createCallTurns>[0]> = {}) {
  const written: string[] = [];
  return { written, turns: createCallTurns({ write: (line) => { written.push(line); }, ...options }) };
}

afterEach(() => { vi.useRealTimers(); });

describe("createCallTurns", () => {
  it("sends the next call only once the one before was answered, in order", () => {
    const { written, turns } = connection();
    for (const id of [1, "omb-bridge-1", 2]) turns.send(call(id));
    expect(written).toEqual([call(1)]);
    turns.answered(key(1));
    expect(written).toEqual([call(1), call("omb-bridge-1")]);
    turns.answered(key("omb-bridge-1"));
    turns.answered(key(2));
    expect(written).toEqual([call(1), call("omb-bridge-1"), call(2)]);
    turns.send(call(3));
    expect(written.at(-1)).toBe(call(3));
  });

  it("goes on after the running call's answer only, and tells a number id from a text one", () => {
    const { written, turns } = connection();
    turns.send(call(1));
    turns.send(call(2));
    for (const other of [undefined, key(2), key("1")]) turns.answered(other);
    expect(written).toEqual([call(1)]);
    turns.answered(key(1));
    turns.answered(key(1));
    expect(written).toEqual([call(1), call(2)]);
  });

  it("knows a call and a cancel by their method however that is written", () => {
    const { written, turns } = connection();
    const escaped = call(2).replace("tools/call", "tools\\/call");
    expect(JSON.parse(escaped)).toEqual(JSON.parse(call(2)));
    turns.send(call(1));
    turns.send(escaped);
    expect(written).toEqual([call(1)]);
    turns.answered(key(1));
    expect(written).toEqual([call(1), escaped]);
    expect(cancelledKey(cancel(1).replace("notifications/", "notifications\\/"))).toBe(key(1));
    expect(cancelledKey(call(1))).toBeUndefined();
    for (const id of [9, "9", null]) expect(cancelledKey(JSON.stringify({ ...JSON.parse(cancel(1)), id }))).toBeUndefined();
  });

  it("lets every other frame pass a running call", () => {
    const { written, turns } = connection();
    turns.send(call(1));
    const others = [
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "prompts/get", params: { name: "tools/call" } }),
      'not json "tools/call"',
    ];
    for (const line of others) turns.send(line);
    expect(written).toEqual([call(1), ...others]);
  });

  it("sends nothing that waited once the connection is gone", () => {
    const { written, turns } = connection();
    turns.send(call(1));
    turns.send(call(2));
    turns.close();
    turns.answered(key(1));
    expect(written).toEqual([call(1)]);
  });

  it("cancels the running call, sends the next one and keeps a late answer back", () => {
    const { written, turns } = connection();
    turns.send(call(1));
    turns.send(call(2));
    expect(turns.cancel(key(2))).toBe(false);
    expect(turns.cancel(key(1))).toBe(true);
    expect(written).toEqual([call(1), cancel(1), call(2)]);
    expect(turns.answered(key(1))).toBe(false);
    expect(turns.running()).toBe(key(2));
    expect(turns.answered(key(2))).toBe(true);
    expect(turns.cancel(key(2))).toBe(false);
  });

  it("takes back a call that waits, not one that runs", () => {
    const { written, turns } = connection();
    for (const id of [1, 2, 3]) turns.send(call(id));
    expect(turns.withdraw(key(1))).toBe(false);
    expect(turns.withdraw(key(2))).toBe(true);
    turns.answered(key(1));
    expect(written).toEqual([call(1), call(3)]);
  });

  it("asks before a call that waited goes out, and not about one that did not", async () => {
    const asked: string[][] = [];
    const answers = [false, true];
    const { written, turns } = connection({ mayStillAct: async (...about) => { asked.push(about); return answers.shift()!; } });
    turns.send(call(1));
    turns.send(call(2));
    turns.send(call("omb-bridge-1"), key(3));
    expect(asked).toEqual([]);
    turns.answered(key(1));
    await settle();
    expect(asked).toEqual([[key(2), key(2)], [key("omb-bridge-1"), key(3)]]);
    expect(written).toEqual([call(1), call("omb-bridge-1")]);
  });

  it("does not send a call that was taken back, or whose connection went, while it was asked about", async () => {
    for (const how of ["withdraw", "close"] as const) {
      let may!: (may: boolean) => void;
      const { written, turns } = connection({ mayStillAct: () => new Promise((done) => { may = done; }) });
      turns.send(call(1));
      turns.send(call(2));
      turns.answered(key(1));
      expect(turns.running()).toBeUndefined();
      if (how === "withdraw") expect(turns.withdraw(key(2))).toBe(true);
      else turns.close();
      may(true);
      await settle();
      expect(written).toEqual([call(1)]);
    }
  });

  it("says which call runs, and when none does", () => {
    const running: (string | undefined)[] = [];
    const { turns } = connection({ onRunning: (now) => { running.push(now); } });
    turns.send(call(1));
    turns.answered(key(1));
    expect(running).toEqual([key(1), undefined]);
  });

  it.each(["Previous call still stopping. No actions queued.", "A call is in progress. No actions queued."])("sends a call again that a cancelled one kept out, for five seconds: %s", (refusal) => {
    vi.useFakeTimers();
    const { written, turns } = connection();
    turns.send(call(1));
    expect(turns.answered(key(1), refusal)).toBe(true);
    turns.send(call(2));
    turns.cancel(key(2));
    turns.send(call(3));
    expect(turns.answered(key(3), refusal)).toBe(false);
    vi.advanceTimersByTime(50);
    expect(written.slice(-2)).toEqual([call(3), call(3)]);
    expect(turns.answered(key(3), "another error")).toBe(true);
    turns.send(call(4));
    vi.advanceTimersByTime(5_000);
    expect(turns.answered(key(4), refusal)).toBe(true);
  });
});
