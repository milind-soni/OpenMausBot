import { describe, expect, it } from "vitest";

import { writeMemoryTopic } from "../../server/workspace.ts";
import { DEFAULT_SHAPE, generateConversation, shapeFromOptions } from "./conversation.ts";
import { neverRecalledFacts, replayMemory, valuesIn } from "./replay.ts";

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

describe("shapes and options", () => {
  it("refuses a turn count the quiz cannot fill exactly, and options that are not whole numbers", () => {
    expect(() => generateConversation({ ...DEFAULT_SHAPE, turns: 100 })).toThrow(/quiz/);
    expect(() => generateConversation({ ...DEFAULT_SHAPE, turns: 2000 })).toThrow(/quiz/);
    expect(shapeFromOptions({ seed: "7", turns: "600" })).toMatchObject({ seed: 7, turns: 600 });
    for (const bad of [{ turns: "invalid" }, { turns: "0" }, { seed: "1.5" }, { seed: "NaN" }]) expect(() => shapeFromOptions(bad)).toThrow();
  });
});

describe("scoring", () => {
  it("finds a whole value, never one that is the start of another", () => {
    const fact = { statement: (v: string) => `Avery's birthday is on ${v}.` };
    expect(valuesIn("Avery's birthday is on March 19.", fact, ["March 1", "March 19"])).toEqual(["March 19"]);
  });

  it("counts a fact as never recalled when only an older value reached the model", () => {
    const answers = [{ fact: "f1", value: "Porto", outcome: "prompt" as const }, { fact: "f1", value: "Ghent", outcome: "lost" as const }];
    expect(neverRecalledFacts(answers, new Map([["f1", "Ghent"]]))).toEqual(["f1"]);
  });

  it("never recalls the chat a question is asked in, as production leaves out the active chat", () => {
    const fact = {
      id: "f1", order: 1, savedAt: 0, values: ["Porto"], pool: ["Porto", "Ghent"],
      statement: (v: string) => `Avery lives in ${v}.`, question: "Which city does Avery live in?", paraphrase: (v: string) => `Avery moved to ${v}.`,
    };
    const report = replayMemory("memory-replay-active", DEFAULT_SHAPE, {
      shape: DEFAULT_SHAPE, facts: new Map([["f1", fact]]),
      turns: [{ kind: "say", fact: "f1" }, { kind: "correct", fact: "f1", value: "Ghent", form: "plain" }, { kind: "ask", fact: "f1", quiz: true }],
    });
    expect(report.quiz).toMatchObject({ asked: 1, prompt: 1, conversationStale: 0 });
  });

  it("counts the topic index in the prompt even when MEMORY.md is empty", () => {
    writeMemoryTopic("memory-replay-empty", "travel.md", "---\ntitle: Travel\ndescription: Trips and bookings\n---\n- Lisbon in May\n");
    const empty = replayMemory("memory-replay-empty", DEFAULT_SHAPE, { shape: DEFAULT_SHAPE, facts: new Map(), turns: [] });
    expect(empty.memory.promptTokens).toBeGreaterThan(replayMemory("memory-replay-none", DEFAULT_SHAPE, { shape: DEFAULT_SHAPE, facts: new Map(), turns: [] }).memory.promptTokens);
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

  it("holds for paraphrased and elliptical corrections, either form of a name and an archive full of old values", () => {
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
