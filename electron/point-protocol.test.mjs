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
