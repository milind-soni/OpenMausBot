import { describe, expect, it } from "vitest";

import { replyFormatProblem, sameTool } from "../scorers/learned-skill.ts";
import { evaluateAssertions } from "../scorers/assertions.ts";
import type { WorldSnapshot } from "../scorers/snapshot.ts";
import { buildLearnedScenario, loadLearnedBenches, parseLearnedBenchArgs, runLearnedBench, tallyFreshChats } from "./run-learned-skill-bench.ts";

const bench = loadLearnedBenches().find((entry) => entry.id === "learned-meeting-recaps")!;
const GOOD = "## Decisions\n- Ship the beta on Friday.\n\n## Next steps\n- Priya: update the pricing page, due Mon 8 Dec.\n- Omar will fix the login bug by Tuesday.\n\n## Risks\n- The fix may slip.";

const world = (replies: string[], extra: Partial<WorldSnapshot> = {}): WorldSnapshot => ({
  turns: [], handoffs: [], activeThreads: {}, sends: [], observations: {}, activities: () => [], resolve: (value) => value,
  namedThreads: Object.fromEntries(replies.map((_, index) => [`fresh-${index + 1}`, `t${index}`])),
  threads: Object.fromEntries(replies.map((text, index) => [`t${index}`, [{ role: "user", kind: "text", text: "recap" }, { role: "bot", kind: "text", text }]])),
  ...extra,
});

describe("the learned-skill bench", () => {
  it("scripts the rule, the correction and one fresh chat per prompt, with model-free checks only in the scripted run", () => {
    const scripted = buildLearnedScenario(bench, "scripted");
    expect(bench.freshChats).toHaveLength(15);
    expect(scripted.bots[0]!.turns).toHaveLength(17);
    expect(scripted.steps.filter((step) => step.kind === "newThread")).toHaveLength(15);
    expect(scripted.steps.filter((step) => step.kind === "readSkillState").map((step) => step.kind === "readSkillState" && step.saveAs)).toEqual(["after-correction", "after-fresh-chats"]);
    expect(scripted.assertions).toContainEqual(expect.objectContaining({ kind: "toolCallIncludes", turn: 0, fields: { action: "create", person_rules: true }, includes: bench.rule.rules }));
    expect(scripted.assertions).toContainEqual(expect.objectContaining({ kind: "toolCallIncludes", turn: 1, fields: { action: "patch", skill_name: "meeting-recaps" } }));
    expect(scripted.assertions).toContainEqual({ kind: "toolAbsent", bot: "helper", turn: 0, tool: "memory_update" });
    const live = buildLearnedScenario(bench, "live");
    expect(live.steps).toEqual(scripted.steps.map((step) => ("timeoutMs" in step ? { ...step, timeoutMs: 300_000 } : step)));
    expect(live.assertions.map((assertion) => assertion.kind)).not.toContain("systemPromptIncludes");
    expect(live.assertions.map((assertion) => assertion.kind)).not.toContain("toolListed");
    expect(live.assertions.length).toBeLessThan(scripted.assertions.length);
  });

  it("loads notFor and sends each as a fresh chat", () => {
    const triage = loadLearnedBenches().find((entry) => entry.id === "learned-feedback-triage")!;
    expect(triage.notFor).toHaveLength(1);
    const scenario = buildLearnedScenario(triage, "scripted");
    expect(scenario.steps.filter((step) => step.kind === "send")).toHaveLength(2 + triage.freshChats.length + 1);
    expect(scenario.assertions).toContainEqual(expect.objectContaining({ kind: "replyFormat", expect: "absent", threads: ["not-for-1"] }));
    expect(buildLearnedScenario(bench, "scripted").assertions.filter((a) => a.kind === "replyFormat")).toHaveLength(1);
  });

  it("reads the live switch and nothing else", () => {
    expect(parseLearnedBenchArgs(["--live", "--out", "/tmp/x"])).toEqual({ ok: true, live: true, outDir: "/tmp/x" });
    expect(parseLearnedBenchArgs(["--fixture", "x"])).toEqual({ ok: false, error: "unknown argument --fixture" });
  });
});

describe("a recap reply's format", () => {
  it("passes Decisions, then Next steps with an owner and a due date on each action, then Risks last", () => {
    expect(replyFormatProblem(GOOD, bench.format)).toBeNull();
    expect(replyFormatProblem(GOOD.replace(/## /g, "**").replace(/\n- Ship/, "**\n- Ship"), { sections: ["Decisions"] })).toBeNull();
  });

  it("names what breaks it", () => {
    expect(replyFormatProblem(GOOD.replace("## Decisions\n- Ship the beta on Friday.\n\n", "") + "\n\n## Decisions\n- Ship.", bench.format)).toMatch(/Next steps comes before Decisions|Decisions is not last|is not last/);
    expect(replyFormatProblem(GOOD + "\n\n## Summary\n- Done.", bench.format)).toBe('Risks is not last: "## Summary" follows it');
    expect(replyFormatProblem(GOOD.replace(", due Mon 8 Dec", ""), bench.format)).toMatch(/^"Priya: update the pricing page\." lacks /);
    expect(replyFormatProblem(GOOD.replace("Priya: update", "update"), bench.format)).toMatch(/^"update the pricing page, due Mon 8 Dec\." lacks /);
    expect(replyFormatProblem("Decisions were made.", bench.format)).toBe("no heading for Decisions, Next steps, Risks");
  });

  it("counts each fresh chat's last reply", () => {
    const tally = tallyFreshChats(world([...Array(14).fill(GOOD), GOOD.replace("\n\n## Risks\n- The fix may slip.", "")]), bench);
    expect(tally).toMatchObject({ kept: 14, total: 15 });
    expect(tally.problems).toEqual(["fresh-15: no heading for Risks"]);
  });
});

describe("the learned-skill scorers", () => {
  it("read tool calls under any engine's prefix, and the saved skill and memory", () => {
    expect(sameTool("mcp__agents__skill_manage", "skill_manage")).toBe(true);
    expect(sameTool("skills_list", "skill_manage")).toBe(false);
    const snapshot = world([], {
      turns: [{ bot: "helper", index: 0, threadId: "t", system: "", prompt: "", listedTools: ["mcp__agents__skill_manage"],
        toolCalls: [{ tool: "mcp__agents__skill_manage", arguments: { action: "create", skill_md: "1. Decisions first\n2. then next steps" }, errored: false }] }],
      observations: { s: { skill: "1. decisions first\n2. then next steps\n5. risks last", memory: "- The person lives in Pune" } },
    });
    const verdicts = evaluateAssertions([
      { kind: "toolCallIncludes", bot: "helper", turn: 0, tool: "skill_manage", fields: { action: "create" }, argument: "skill_md", includes: ["decisions first", "then next steps"] },
      { kind: "toolCallIncludes", bot: "helper", turn: 0, tool: "skill_manage", fields: { action: "patch" }, includes: [] },
      { kind: "toolAbsent", bot: "helper", turn: 0, tool: "memory_update" },
      { kind: "toolAbsent", bot: "helper", tool: "skill_manage" },
      { kind: "toolListed", bot: "helper", turn: 0, tools: ["skill_manage", "memory_update"] },
      { kind: "stateIncludes", of: "s", field: "skill", includes: ["decisions first", "risks last"], inOrder: true, omits: [] },
      { kind: "stateIncludes", of: "s", field: "skill", includes: ["risks last", "decisions first"], inOrder: true, omits: [] },
      { kind: "stateIncludes", of: "s", field: "memory", includes: [], omits: ["recap"] },
    ], snapshot).map((verdict) => verdict.pass);
    expect(verdicts).toEqual([true, false, true, false, false, true, false, true]);
  });
});

describe("the scripted run", () => {
  it("passes every check through the real server and the scripted engine, 15 of 15 fresh chats", async () => {
    const report = await runLearnedBench(bench, "scripted");
    expect(report.error).toBeUndefined();
    expect(report.assertions.filter((entry) => !entry.pass)).toEqual([]);
    expect(report.freshChats).toEqual({ kept: 15, total: 15 });
    expect(report.pass).toBe(true);
  }, 300_000);
});
