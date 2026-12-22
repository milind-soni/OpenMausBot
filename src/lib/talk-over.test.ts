import { expect, it } from "vitest";
import { echoes, heardSoFar } from "./talk-over";

it("knows how far a line had got", () => {
  const line = "Maya. Which repo? A. Most stars. B. Fastest growing.";
  expect(heardSoFar(line, "Which repo?")).toBe("Maya. Which repo?");
  expect(heardSoFar(line, undefined)).toBe("");
  expect(heardSoFar(line, "Reworded by the voice")).toBe("Reworded by the voice");
});

it("suspects an echo only when every word is in the phrase being read", () => {
  expect(echoes("which repo", "Which repo?")).toBe(true);
  expect(echoes("which repo is that", "Which repo?")).toBe(false);
  expect(echoes("stop", undefined)).toBe(false);
  expect(echoes("待って", "どのリポジトリですか")).toBe(false);
  expect(echoes("...", "Which repo?")).toBe(false);
});
