import { expect, it } from "vitest";
import { MEDIA_PROMPT_SHOWN_CHARS, reduceMediaCard, type MediaCardAsk } from "./media-card.ts";

const ask: MediaCardAsk = { tool: "generate_image", prompt: "a navy owl", aspect: "16:9" };
const started = () => reduceMediaCard(undefined, { type: "started", ask })!;

it("starts a card as making, with the start of a long prompt", () => {
  expect(started()).toEqual({ ...ask, status: "making" });
  const long = reduceMediaCard(undefined, { type: "started", ask: { ...ask, prompt: "x".repeat(5000) } })!;
  expect(long.prompt).toHaveLength(MEDIA_PROMPT_SHOWN_CHARS);
});

it("finishes a making card with what was made and keeps what was asked", () => {
  const done = reduceMediaCard(started(), { type: "finished", made: { model: "fixture-image", width: 1536, height: 1024 } });
  expect(done).toEqual({ ...ask, status: "done", model: "fixture-image", width: 1536, height: 1024 });
});

it("fails a making card with its reason", () => {
  expect(reduceMediaCard(started(), { type: "failed", reason: "The provider refused." })).toEqual({ ...ask, status: "failed", reason: "The provider refused." });
});

it("ends a card once: a later event leaves it as it was", () => {
  const failed = reduceMediaCard(started(), { type: "failed", reason: "Stopped." })!;
  expect(reduceMediaCard(failed, { type: "finished", made: { model: "late" } })).toBe(failed);
  const done = reduceMediaCard(started(), { type: "finished", made: { model: "m" } })!;
  expect(reduceMediaCard(done, { type: "failed", reason: "late" })).toBe(done);
  expect(reduceMediaCard(done, { type: "started", ask: { ...ask, prompt: "another" } })).toBe(done);
});

it("has no card to end before one started", () => {
  expect(reduceMediaCard(undefined, { type: "failed", reason: "nothing ran" })).toBeUndefined();
});
