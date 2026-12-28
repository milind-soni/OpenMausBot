import { expect, it } from "vitest";
import { openingRefusal, recordOpening } from "./thread-openings.ts";

it("keeps self and teammate limits independent for each turn", () => {
  const turn = { botId: "self", openedThreads: 0 };
  for (const id of ["a", "self", "b"]) {
    for (let i = 0; i < 5; i++) {
      expect(openingRefusal(turn, id)).toBeUndefined();
      recordOpening(turn, id);
    }
    expect(openingRefusal(turn, id)).toContain("5 threads");
  }
  expect(openingRefusal({ botId: "self", openedThreads: 0 }, "a")).toBeUndefined();
});
