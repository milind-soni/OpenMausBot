import { describe, expect, it } from "vitest";
import { SCREEN_PICK_LIMITS } from "../shared/screen-pick.ts";
import { parsePointerLine, SAID_LIMITS } from "./point-protocol.mjs";

describe("what was said, as the helper sends it", () => {
  it("is cut to the same limits a send carries", () => {
    expect(SAID_LIMITS).toEqual({ said: SCREEN_PICK_LIMITS.said, saidWords: SCREEN_PICK_LIMITS.saidWords, word: SCREEN_PICK_LIMITS.word, marks: SCREEN_PICK_LIMITS.marks });
  });

  it("keeps a long transcript, cut, rather than dropping it", () => {
    const words = Array.from({ length: 900 }, (_, index) => ["word", index, index + 1, null]);
    const event = parsePointerLine(JSON.stringify({ type: "transcript", job: 1, text: "a".repeat(5_000), words, marks: [] }));
    expect(event.text).toHaveLength(SCREEN_PICK_LIMITS.said);
    expect(event.words).toHaveLength(SCREEN_PICK_LIMITS.saidWords);
  });
});

describe("a recording, as the helper and Electron hand it on", () => {
  it("is held to the same limits a send carries", async () => {
    const { DEMONSTRATION_LIMITS, DEMONSTRATION_MAX_MS } = await import("../shared/demonstration.ts");
    const { RECORDING_LIMITS, RECORDING_MAX_MS } = await import("./point-recording.mjs");
    const { picture: _picture, ...limits } = DEMONSTRATION_LIMITS;
    expect(RECORDING_LIMITS).toEqual(limits);
    expect(RECORDING_MAX_MS).toBe(DEMONSTRATION_MAX_MS);
  });

  it("reads the helper's recording events and nothing else", () => {
    expect(parsePointerLine('{"type":"recording","state":"started","at":12.5}')).toEqual({ type: "recording", state: "started", at: 12.5 });
    expect(parsePointerLine('{"type":"recording","state":"failed","reason":"no-access"}')).toEqual({ type: "recording", state: "failed", reason: "no-access" });
    expect(parsePointerLine('{"type":"recording","state":"stop-asked"}')).toEqual({ type: "recording", state: "stop-asked" });
    expect(parsePointerLine('{"type":"recorded","directory":"/tmp/x","ok":true}')).toEqual({ type: "recorded", directory: "/tmp/x", ok: true });
    expect(parsePointerLine('{"type":"recorded","directory":"relative","ok":true}')).toBeNull();
    expect(parsePointerLine('{"type":"recording","state":"started"}')).toBeNull();
  });
});
