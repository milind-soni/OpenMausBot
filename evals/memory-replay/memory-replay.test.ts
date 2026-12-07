import { describe, expect, it } from "vitest";

import { DEFAULT_SHAPE, generateConversation } from "./conversation.ts";
import { replayMemory } from "./replay.ts";

describe("generateConversation", () => {
  it("is the same conversation for the same seed, and a different one for another", () => {
    const shape = (conversation: ReturnType<typeof generateConversation>) => conversation.turns.map((turn) => JSON.stringify(turn)).join("\n");
    expect(shape(generateConversation())).toBe(shape(generateConversation()));
    expect(shape(generateConversation({ ...DEFAULT_SHAPE, seed: 7 }))).not.toBe(shape(generateConversation()));
  });

  it("has hundreds of turns, its facts, corrections of early facts, and a quiz of every early and corrected fact", () => {
    const conversation = generateConversation();
    const ellipticals = conversation.turns.filter((turn) => turn.kind === "correct" && turn.form === "elliptical").length;
    expect(conversation.turns).toHaveLength(DEFAULT_SHAPE.turns + ellipticals);
    expect(conversation.facts.size).toBe(DEFAULT_SHAPE.facts);
    expect(conversation.turns.filter((turn) => turn.kind === "correct")).toHaveLength(DEFAULT_SHAPE.corrections);
    const corrected = [...conversation.facts.values()].filter((fact) => fact.values.length > 1);
    expect(corrected.some((fact) => fact.order <= DEFAULT_SHAPE.earlyFacts)).toBe(true);
    const quizzed = new Set(conversation.turns.flatMap((turn) => (turn.kind === "ask" && turn.quiz ? [turn.fact] : [])));
    for (const fact of conversation.facts.values()) {
      if (fact.order <= DEFAULT_SHAPE.earlyFacts || fact.values.length > 1) expect(quizzed.has(fact.id)).toBe(true);
    }
  });
});

describe("replayMemory", () => {
  const report = replayMemory("memory-replay-bot");

  it("overflows MEMORY.md, so early facts live only in the archive by the quiz, and some corrections reach back there", () => {
    expect(report.memory.movedToArchive).toBeGreaterThan(DEFAULT_SHAPE.earlyFacts);
    expect(report.corrections.ofArchived).toBeGreaterThan(0);
    expect(report.corrections.superseded).toBe(report.corrections.total);
  });

  it("brings every early fact back, with its latest value", () => {
    expect(report.early.current).toBe(report.early.asked);
  });

  it("answers every corrected fact with its latest value and never with an old one", () => {
    expect(report.corrected.current).toBe(report.corrected.asked);
    expect(report.corrected.stale).toBe(0);
    expect(report.quiz.conflicting).toBe(0);
  });

  it("holds for paraphrased and elliptical corrections, either form of a name, topic files and an archive full of old values", () => {
    for (const [name, result] of Object.entries(report.cases)) {
      expect(result.asked, name).toBeGreaterThan(0);
      expect(result, name).toMatchObject({ current: result.asked, stale: 0, conflicting: 0 });
    }
  });

  it("loses no saved fact", () => {
    expect(report.forgetting.neverRecalled).toEqual([]);
  });

  it("counts skill uses, so the skills this conversation never ran show as never used", () => {
    expect(report.forgetting.skillsNeverUsed).toEqual(["invoice-check", "release-checklist"]);
  });
});
