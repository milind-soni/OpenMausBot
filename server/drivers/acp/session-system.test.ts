import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SendTurnInput } from "../../contracts.ts";
import {
  commitPromptSplitReceipt,
  deletePromptSplitReceipt,
  promptSplitFingerprints,
  ROSTER_CONTEXT_CLEARED_NOTE,
  rosterContextNote,
  volatileContextNote,
  writePromptSplitReceipt,
} from "../prompt-split.ts";
import { liveSessionKey, sessionSystem, turnPrompt } from "./session-system.ts";

const SUPPORTS_SYSTEM = { sessionSystemPrompt: () => true };
const NO_SYSTEM = { sessionSystemPrompt: () => false };

const turnOf = (
  text: string,
  stable: string,
  volatile: string,
  roster?: string,
): SendTurnInput => ({
  threadId: "thread-1",
  text,
  system: stable + volatile,
  systemStable: stable,
  systemVolatile: volatile,
  ...(roster === undefined ? {} : { systemRoster: roster }),
});

describe("acp session-system", () => {
  it("excludes systemRoster from sessionSystem and liveSessionKey so roster changes keep the live session", () => {
    const rules = "Standing rules.";
    const rosterOne = "\nTeam roster: Alice.";
    const rosterTwo = "\nTeam roster: Alice, Bob.";
    const turnOne = turnOf("hi", rules + rosterOne, "Memory", rosterOne);
    const turnTwo = turnOf("hi", rules + rosterTwo, "Memory", rosterTwo);
    const turnRevised = turnOf("hi", "Revised rules." + rosterTwo, "Memory", rosterTwo);

    const sysOne = sessionSystem(SUPPORTS_SYSTEM, {}, "antigravity", turnOne);
    const sysTwo = sessionSystem(SUPPORTS_SYSTEM, {}, "antigravity", turnTwo);
    const sysRevised = sessionSystem(SUPPORTS_SYSTEM, {}, "antigravity", turnRevised);

    expect(sysOne).toBe(rules);
    expect(sysTwo).toBe(rules);
    expect(liveSessionKey("base", sysOne)).toBe(liveSessionKey("base", sysTwo));
    expect(liveSessionKey("base", sysRevised)).not.toBe(liveSessionKey("base", sysOne));
    expect(sessionSystem(NO_SYSTEM, {}, "antigravity", turnOne)).toBeUndefined();
  });

  it("delivers roster changes in turnPrompt note when the session holds the system prompt", () => {
    const scope = "test-acp-session-system";
    const key = { threadId: randomUUID(), sessionId: randomUUID() };
    const receiptKey = JSON.stringify([key.threadId, key.sessionId]);
    const rules = "Standing rules.";
    const memory = "Memory: prefers concise replies.";
    const rosterOne = "\nTeam roster: Alice.";
    const rosterTwo = "\nTeam roster: Alice, Bob.";
    const commit = (split: ReturnType<typeof turnPrompt>["split"]) => {
      if (split) commitPromptSplitReceipt(scope, split, { compacted: false, last: null, peak: null });
    };

    try {
      const firstTurn = turnOf("first", rules + rosterOne, memory, rosterOne);
      const firstSys = sessionSystem(SUPPORTS_SYSTEM, {}, "antigravity", firstTurn);
      const first = turnPrompt(scope, key, firstTurn, firstTurn, firstSys, 8);
      expect(first.input.system).toBe("");
      expect(first.note).toBe(`${volatileContextNote(memory, false)}\n\n${rosterContextNote(rosterOne, false)}`);
      commit(first.split);

      const sameTurn = turnOf("same", rules + rosterOne, memory, rosterOne);
      const same = turnPrompt(scope, key, sameTurn, sameTurn, firstSys, 8);
      expect(same.note).toBe("");
      commit(same.split);

      const updatedTurn = turnOf("updated", rules + rosterTwo, memory, rosterTwo);
      const updatedSys = sessionSystem(SUPPORTS_SYSTEM, {}, "antigravity", updatedTurn);
      expect(updatedSys).toBe(firstSys);
      const updated = turnPrompt(scope, key, updatedTurn, updatedTurn, updatedSys, 8);
      expect(updated.note).toBe(rosterContextNote(rosterTwo, true));
      expect(updated.split?.receipt.turnsSinceFull).toBe(2);
      commit(updated.split);

      const clearedTurn = turnOf("cleared", rules, memory, "");
      const cleared = turnPrompt(scope, key, clearedTurn, clearedTurn, firstSys, 8);
      expect(cleared.note).toBe(ROSTER_CONTEXT_CLEARED_NOTE);
      commit(cleared.split);

      const stillCleared = turnPrompt(scope, key, clearedTurn, clearedTurn, firstSys, 8);
      expect(stillCleared.note).toBe("");
    } finally {
      deletePromptSplitReceipt(scope, receiptKey);
    }
  });

  it("preserves the full system prompt when split fields or the roster are absent", () => {
    const unsplit: SendTurnInput = { threadId: "thread-1", text: "hello", system: "Full instructions" };
    expect(sessionSystem(SUPPORTS_SYSTEM, {}, "antigravity", unsplit)).toBe("Full instructions");
    const withoutRoster = turnOf("hello", "Standing rules.", "Memory");
    const system = sessionSystem(SUPPORTS_SYSTEM, {}, "antigravity", withoutRoster);
    const result = turnPrompt("test-acp-session-system", { threadId: randomUUID(), sessionId: randomUUID() }, withoutRoster, withoutRoster, system, 8);
    expect(system).toBe("Standing rules.");
    expect(result.note).toBe(volatileContextNote("Memory", false));
    expect(result.split?.receipt.roster).toBeUndefined();
  });

  it("keeps the roster in the message when the agent does not support a session system prompt", () => {
    const scope = "test-acp-session-system";
    const key = { threadId: randomUUID(), sessionId: randomUUID() };
    const receiptKey = JSON.stringify([key.threadId, key.sessionId]);
    const firstTurn = turnOf("first", "Rules. Team: Alice", " Memory", " Team: Alice");
    const updatedTurn = turnOf("next", "Rules. Team: Bob", " Memory", " Team: Bob");
    try {
      const first = turnPrompt(scope, key, firstTurn, firstTurn, undefined, 8);
      expect(first.input.text).toBe(`${firstTurn.system}\n\nfirst`);
      expect(first.note).toBe("");
      commitPromptSplitReceipt(scope, first.split!, { compacted: false, last: null, peak: null });
      const updated = turnPrompt(scope, key, updatedTurn, updatedTurn, undefined, 8);
      expect(updated.input.text).toBe(`${updatedTurn.system}\n\nnext`);
      expect(updated.split?.receipt.roster).toBeUndefined();
    } finally {
      deletePromptSplitReceipt(scope, receiptKey);
    }
  });

  it("redelivers the current roster after compaction and upgrades a legacy receipt", () => {
    const scope = "test-acp-session-system";
    const key = { threadId: randomUUID(), sessionId: randomUUID() };
    const receiptKey = JSON.stringify([key.threadId, key.sessionId]);
    const turn = turnOf("hello", "Rules. Team: Alice", "Memory", " Team: Alice");
    const system = sessionSystem(SUPPORTS_SYSTEM, {}, "antigravity", turn);
    try {
      writePromptSplitReceipt(scope, receiptKey, promptSplitFingerprints("Rules.", "Memory"));
      const legacy = turnPrompt(scope, key, turn, turn, system, 8);
      expect(legacy.note).toBe(rosterContextNote(" Team: Alice", false));
      commitPromptSplitReceipt(scope, legacy.split!, { compacted: true, last: null, peak: null });
      const afterCompaction = turnPrompt(scope, key, turn, turn, system, 8);
      expect(afterCompaction.note).toBe(`${volatileContextNote("Memory", false)}\n\n${rosterContextNote(" Team: Alice", false)}`);
    } finally {
      deletePromptSplitReceipt(scope, receiptKey);
    }
  });
});
