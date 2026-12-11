import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMissedRules, MISSED_RULE_TTL_MS } from "./missed-rules.ts";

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
});
