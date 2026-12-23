import { expect, it } from "vitest";
import { echoes, followReading } from "./talk-over";

it("knows how far a line had got", () => {
  const reading = followReading("Maya. Which repo? A. Most stars. B. Fastest growing.");
  reading.reached(undefined);
  expect(reading.heard()).toBe("");
  reading.reached("Which repo?");
  expect(reading.heard()).toBe("Maya. Which repo?");
  reading.reached("Reworded by the voice");
  expect(reading.heard()).toBe("Reworded by the voice");
  reading.reached("A. Most stars.");
  expect(reading.heard()).toBe("Maya. Which repo? A. Most stars.");
});

it("counts words the line repeats where the reading is, and a phrase shown twice only once", () => {
  const reading = followReading("Ship it today. Or wait for the review. Ship it today. Your call.");
  for (const phrase of ["Ship it today.", "Ship it today.", "Or wait for the review."]) reading.reached(phrase);
  expect(reading.heard()).toBe("Ship it today. Or wait for the review.");
  reading.reached("Ship it today.");
  expect(reading.heard()).toBe("Ship it today. Or wait for the review. Ship it today.");
});

it("suspects an echo only when every word is in the phrase being read", () => {
  expect(echoes("which repo", "Which repo?")).toBe(true);
  expect(echoes("which repo is that", "Which repo?")).toBe(false);
  expect(echoes("stop", undefined)).toBe(false);
  expect(echoes("待って", "どのリポジトリですか")).toBe(false);
  expect(echoes("...", "Which repo?")).toBe(false);
  expect(echoes("not now", "We should ship now, not tomorrow.")).toBe(false);
  expect(echoes("should ship not tomorrow", "We should ship now, not tomorrow.")).toBe(true);
});
