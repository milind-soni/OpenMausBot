import { describe, expect, it, vi } from "vitest";
import { rememberCommandRefusal } from "../command-allowlist.ts";
import { subscribeHeartbeat } from "../sse-fanout.ts";
import { firstStreamSeq, parseStreamCursor, streamCursorText, streamHeartbeatMs } from "./event-stream-cursor.ts";

describe("the event stream's cursor", () => {
  it("reads the sequence number of this run's cursor, from a header or a list of them", () => {
    expect(parseStreamCursor("abc12345", "abc12345:42")).toEqual({ seq: 42 });
    expect(parseStreamCursor("abc12345", ["abc12345:0", "abc12345:9"])).toEqual({ seq: 0 });
  });

  it("reads back what it writes, a place inside a merged replay too", () => {
    for (const cursor of [{ seq: 0 }, { seq: 42 }, { seq: 42, run: { end: 90, upTo: 88 } }]) {
      expect(parseStreamCursor("abc12345", streamCursorText("abc12345", cursor))).toEqual(cursor);
    }
  });

  it("is null for another run's cursor, a missing one and a malformed one", () => {
    for (const raw of [undefined, "", "other000:42", "abc12345", "abc12345:", "abc12345:-1", "abc12345:1.5", "abc12345:x", "abc12345:1e3", "abc12345:0x10", "abc12345:+5", "abc12345: 5", "abc12345:1:9e1:5", "abc12345:9007199254740993",
      "abc12345:1:9", "abc12345:1:9:", "abc12345:1:9:x", "abc12345:1:9:5:6", "abc12345:9:20:9", "abc12345:9:20:20", "abc12345:9:8:10"]) {
      expect(parseStreamCursor("abc12345", raw), String(raw)).toBeNull();
    }
  });
});

describe("the event stream's heartbeat", () => {
  it("is the configured positive number of milliseconds, else fifteen seconds", () => {
    expect(streamHeartbeatMs("250")).toBe(250);
    for (const raw of [undefined, "", "0", "-5", "soon", "Infinity"]) expect(streamHeartbeatMs(raw), String(raw)).toBe(15_000);
  });

  it.each(["0.5", "2147483648", "31536000000", "1e100"])("uses the default for an interval Node cannot schedule: %s", (raw) => {
    const interval = vi.spyOn(globalThis, "setInterval");
    const stop = subscribeHeartbeat(streamHeartbeatMs(raw), () => {});
    try {
      expect(interval).toHaveBeenCalledWith(expect.any(Function), 15_000);
    } finally {
      stop();
      interval.mockRestore();
    }
  });

  it("retains representable timer boundaries and rounds fractional milliseconds down", () => {
    expect(streamHeartbeatMs("1")).toBe(1);
    expect(streamHeartbeatMs("2147483647")).toBe(2_147_483_647);
    expect(streamHeartbeatMs("250.9")).toBe(250);
  });
});

describe("saving a command from a card", () => {
  it("is refused to someone who may not manage the list, then for a request with nothing to save", () => {
    expect(rememberCommandRefusal(false, true, "allow")).toBe("Only the owner or an admin can save bot-wide command permissions.");
    expect(rememberCommandRefusal(true, false, "allow")).toBe("This live request does not contain a command that can be saved. Allow it once instead.");
    expect(rememberCommandRefusal(true, true, "deny")).toBe("This live request does not contain a command that can be saved. Allow it once instead.");
    expect(rememberCommandRefusal(true, true, "allow")).toBeNull();
  });
});

// A phone names an alert by its conversation and frame number, and drops one it has seen. Numbers that started again at
// 1 with the server made a new alert look like one from before the restart.
describe("firstStreamSeq", () => {
  it("starts each run of the server somewhere else, below what a 32-bit phone can read", () => {
    const starts = Array.from({ length: 50 }, firstStreamSeq);
    expect(new Set(starts).size).toBe(50);
    for (const start of starts) {
      expect(Number.isSafeInteger(start) && start >= 0 && start < 2 ** 30).toBe(true);
    }
  });
});
