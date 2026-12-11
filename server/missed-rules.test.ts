import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMissedRules, MISSED_RULE_TTL_MS, skillCardInTurns } from "./missed-rules.ts";
import type { Message } from "./store.ts";

describe("missed rules", () => {
  let dir: string;
  let clock: number;
  let held: boolean;
  const make = () => createMissedRules({ path: join(dir, "missed.json"), held: () => held, now: () => clock });
  const rule = (n: number) => ({ kind: "correction" as const, task: `task ${n}`, evidence: `rule number ${n}` });
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "missed-")); clock = 1_000_000; held = false; });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps at most three, newest kept", () => {
    const q = make();
    [1, 2, 3, 4].forEach((n) => q.add("b", rule(n)));
    const note = q.note("b");
    expect(note).not.toContain("rule number 1");
    expect(note).toContain("rule number 4");
  });

  it("note() returns the reminder and counts a show; after two shows it is gone", () => {
    const q = make();
    q.add("b", rule(1));
    expect(q.note("b")).toBe(
      "Earlier the person told you how to do a kind of task, and none of your skills holds it yet. Before you answer, record it the way your skill rules say (patch that task's learned skill, or create one with person_rules true), then carry on. Their words:\n- task 1: \"rule number 1\"");
    expect(q.note("b")).not.toBe("");
    expect(q.note("b")).toBe("");
  });

  it("drops a rule older than seven days", () => {
    const q = make();
    q.add("b", rule(1));
    clock += MISSED_RULE_TTL_MS;
    expect(q.note("b")).toBe("");
  });

  it("drops a rule a skill now holds", () => {
    const q = make();
    q.add("b", rule(1));
    held = true;
    expect(q.note("b")).toBe("");
  });

  it("skips a duplicate evidence", () => {
    const q = make();
    q.add("b", rule(1));
    q.add("b", rule(1));
    expect(q.note("b").match(/^- /gm)).toHaveLength(1);
  });

  it("survives a restart and forgets a dropped bot", () => {
    make().add("b", rule(1));
    expect(make().note("b")).toContain("rule number 1");
    const q = make();
    q.dropBot("b");
    expect(make().note("b")).toBe("");
  });

  it("redacts a secret in evidence", () => {
    const q = make();
    q.add("b", { kind: "routine", task: "deploys", evidence: "use key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 to deploy" });
    expect(q.note("b")).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });

  it("reads a wrong-shape file as empty and keeps working", () => {
    for (const bad of ["[1,2]", "\"text\"", "null", JSON.stringify({ b: "not a list" }), JSON.stringify({ b: [null, 5, { task: 1 }] })]) {
      writeFileSync(join(dir, "missed.json"), bad);
      const q = make();
      expect(q.note("b")).toBe("");
      q.add("b", rule(1));
      expect(q.note("b")).toContain("rule number 1");
    }
  });
});

describe("skill card in the captured turns", () => {
  // Real skill cards carry no turnId; only the bot's text replies do.
  const person = (id: string): Message => ({ id, role: "user", kind: "text", text: "do it this way", at: 1 } as Message);
  const reply = (id: string, turnId: string): Message => ({ id, role: "bot", kind: "text", text: "ok", turnId, at: 1 } as Message);
  const skillCard = (id: string, botId: string): Message => ({ id, role: "bot", kind: "options", card: { title: "Skill", options: ["Enable", "Deny"], requestId: id, skillRequest: { botId } } } as unknown as Message);
  const batchCard = (id: string, botId: string): Message => ({ id, role: "bot", kind: "options", card: { title: "Skills", options: ["Apply", "Deny"], requestId: id, skillBatch: { botId, items: [] } } } as unknown as Message);

  it("finds this bot's skill card between the asking line and the reply", () => {
    expect(skillCardInTurns([person("u1"), skillCard("c1", "b"), reply("r1", "t1")], ["t1"], "b")).toBe(true);
  });
  it("finds a skill batch card", () => {
    expect(skillCardInTurns([person("u1"), reply("r0", "t1"), batchCard("c1", "b"), reply("r1", "t1")], ["t1"], "b")).toBe(true);
  });
  it("finds a card after the last reply, before the person's next line", () => {
    expect(skillCardInTurns([person("u1"), reply("r1", "t1"), skillCard("c1", "b")], ["t1"], "b")).toBe(true);
  });
  it("ignores another bot's card", () => {
    expect(skillCardInTurns([person("u1"), skillCard("c1", "other"), reply("r1", "t1")], ["t1"], "b")).toBe(false);
  });
  it("ignores a card outside the turns", () => {
    expect(skillCardInTurns([person("u0"), skillCard("c0", "b"), reply("r0", "t0"), person("u1"), reply("r1", "t1"), person("u2"), skillCard("c2", "b"), reply("r2", "t2")], ["t1"], "b")).toBe(false);
  });
  it("spans every captured turn", () => {
    expect(skillCardInTurns([person("u1"), reply("r1", "t1"), person("u2"), skillCard("c2", "b"), reply("r2", "t2")], ["t1", "t2"], "b")).toBe(true);
  });
  it("is false when no reply of the turns is on the path", () => {
    expect(skillCardInTurns([person("u1"), skillCard("c1", "b")], ["t9"], "b")).toBe(false);
  });
});
