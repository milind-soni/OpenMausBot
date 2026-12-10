import { describe, expect, it } from "vitest";
import { rememberCommandRefusal } from "../command-allowlist.ts";
import { streamCursorSeq, streamHeartbeatMs } from "./event-stream-cursor.ts";

describe("the event stream's cursor", () => {
  it("reads the sequence number of this run's cursor, from a header or a list of them", () => {
    expect(streamCursorSeq("abc12345", "abc12345:42")).toBe(42);
    expect(streamCursorSeq("abc12345", ["abc12345:0", "abc12345:9"])).toBe(0);
  });

  it("is null for another run's cursor, a missing one and a malformed one", () => {
    for (const raw of [undefined, "", "other000:42", "abc12345", "abc12345:-1", "abc12345:1.5", "abc12345:x", "abc12345:9007199254740993"]) {
      expect(streamCursorSeq("abc12345", raw), String(raw)).toBeNull();
    }
  });
});

describe("the event stream's heartbeat", () => {
  it("is the configured positive number of milliseconds, else fifteen seconds", () => {
    expect(streamHeartbeatMs("250")).toBe(250);
    for (const raw of [undefined, "", "0", "-5", "soon", "Infinity"]) expect(streamHeartbeatMs(raw), String(raw)).toBe(15_000);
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
