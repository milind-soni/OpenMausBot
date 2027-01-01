import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { capturePrompt, heldBySkill, parseCandidates } from "./memory-capture.ts";
import { dreamPrompt } from "./memory-dream.ts";
import { createMemoryUpkeep, type UpkeepBot } from "./memory-upkeep.ts";
import { closeMessageDb } from "./message-db.ts";
import { personRuleSkillTexts } from "./skills-index.ts";
import { applyStagedSkillWrite, stageSkillWrite } from "./skills.ts";
import { ensureWorkspace, workspaceDir, WORKSPACES_DIR } from "./workspace.ts";

const RULE = "from now on, structure meeting recaps in this order: decisions first, then next steps, who is doing what, a due date on every action item";
const SKILL = [
  "---",
  "name: meeting-recaps",
  "description: Use when writing meeting recaps.",
  "source: person-rule",
  "---",
  "",
  "# Meeting recaps",
  "",
  "## Rules (the person's own words)",
  "1. Decisions first.",
  "2. Then next steps.",
  "3. Who is doing what.",
  "4. A due date on every action item.",
  "",
].join("\n");

describe("a rule for how to do one kind of task", () => {
  it("is left out of capture and dream, which keep preferences for every task", () => {
    const capture = capturePrompt({ botName: "Scout", turns: [{ person: RULE, bot: "Done." }], notebook: "", today: "2026-12-03" });
    expect(capture).toContain("is never a memory item. Give it as an item of kind \"routine\" (steps to follow for a kind of request) or \"correction\" (a fix to how the assistant did a recurring task), with \"task\"");
    expect(capture).toContain("A fix tied to one item (\"just this one\", \"only here\") is left out.");
    expect(capture).toContain("a routine or correction item is the exception");
    expect(parseCandidates(JSON.stringify([{ text: "Decisions first", kind: "routine", evidence: "decisions first" }, { text: "Decisions first", kind: "correction", evidence: "decisions first" }]), "2026-12-03")).toEqual([]);
    expect(capture).toContain("Keep a preference only when it holds for every task");
    const dream = dreamPrompt({ botName: "Scout", today: "2026-12-03", conversations: [], notebook: [] });
    expect(dream).toContain("how they like answers in general, across their tasks (length, tone)");
    expect(dream).toContain("never the format, sections, order or required fields of one kind of task (a recap's layout, a report's sections): those are task rules the assistant keeps in that task's skill");
    expect(dream).not.toContain("how they like answers (length, tone, format)");
  });

  it("counts as held by a skill only when most of its words are in one", () => {
    expect(heldBySkill([RULE], [SKILL])).toBe(true);
    expect(heldBySkill(["The person likes structured meeting recaps with decisions first"], [SKILL])).toBe(true);
    expect(heldBySkill(["I'm vegetarian and I live in Pune"], [SKILL])).toBe(false);
    expect(heldBySkill([RULE], [])).toBe(false);
    expect(heldBySkill(["recaps"], [SKILL])).toBe(false);
  });

  it("keeps opposing instructions and broader rules distinct", () => {
    expect(heldBySkill(["会議の要約に名前を書かない"], ["会議の要約に名前を書く"])).toBe(false);
    expect(heldBySkill(["总结邮件时不要列出客户姓名"], ["总结邮件时列出客户姓名"])).toBe(false);
    expect(heldBySkill(["항상 한국어로 해 주세요"], ["회의 요약은 항상 한국어로 해 주세요"])).toBe(false);
  });

  it("recognizes a CJK task rule a skill already holds", () => {
    const skill = ["# 邮件总结", "", "## Rules (the person's own words)", "1. 每次总结邮件先写结论再列待办", ""].join("\n");
    expect(heldBySkill(["每次总结邮件先写结论再列待办"], [skill])).toBe(true);
    expect(heldBySkill(["总结邮件的时候，先写结论再列待办事项"], [skill])).toBe(true);
    expect(heldBySkill(["会議の要約では決定事項を最初に書くこと"], ["# 会議の要約\n1. 会議の要約は決定事項を最初に書く"])).toBe(true);
    expect(heldBySkill(["회의 요약은 결정 사항을 먼저 써 주세요"], ["# 회의 요약\n1. 회의 요약은 결정 사항을 먼저 쓴다"])).toBe(true);
  });

  it("does not treat an unrelated CJK rule, or a short CJK fragment, as held", () => {
    const skill = ["# 邮件总结", "", "## Rules (the person's own words)", "1. 每次总结邮件先写结论再列待办", ""].join("\n");
    expect(heldBySkill(["每周一早上提醒我给团队发周报"], [skill])).toBe(false);
    expect(heldBySkill(["邮件"], [skill])).toBe(false);
    expect(heldBySkill(["总结邮件"], [skill])).toBe(false);
    expect(heldBySkill(["会議の資料は印刷して配る"], ["1. 会議の要約は決定事項を最初に書く"])).toBe(false);
    expect(heldBySkill(["회의 자료는 인쇄해서 나눠 준다"], ["1. 회의 요약은 결정 사항을 먼저 쓴다"])).toBe(false);
  });

  it("keeps Latin terms typed inside a CJK clause and ignores Japanese particles", () => {
    expect(heldBySkill(["使用JSON格式，保存YAML配置，生成HTML报告"], ["1. 使用XML格式，保存TOML配置，生成PDF报告"])).toBe(false);
    expect(heldBySkill(["使用JSON格式，保存YAML配置，生成HTML报告"], ["1. 使用JSON格式，保存YAML配置，生成HTML报告"])).toBe(true);
    expect(heldBySkill(["すべての回答を日本語で書く"], ["# 会議の要約\n1. 会議の要約を日本語で書く"])).toBe(false);
  });

  it("never swallows a preference for every task beside a long skill", () => {
    const long = `${SKILL}\n## Procedure\n${Array.from({ length: 40 }, (_, index) => `${index + 1}. Ask the person which replies, answers, drafts and summaries they want, then write them in plain words and send them.`).join("\n")}\n`;
    expect(heldBySkill(["The person wants replies in English", "please always answer in English"], [long])).toBe(false);
    expect(heldBySkill(["The person lives in Pune"], [long])).toBe(false);
  });

  it("is looked for only in the bot's learned skills that hold the person's own rules", () => {
    const bot = `task-rules-${Math.random().toString(36).slice(2, 10)}`;
    for (const content of [SKILL, SKILL.replace("name: meeting-recaps", "name: weekly-report").replace("source: person-rule\n", "")]) {
      const staged = stageSkillWrite(bot, { action: "create", files: [{ path: "SKILL.md", content }], source: "learn:conversation" });
      if ("error" in staged) throw new Error(staged.error);
      applyStagedSkillWrite(bot, staged.id);
    }
    expect(personRuleSkillTexts(bot)).toEqual([SKILL]);
  });
});

describe("capture beside a learned skill", () => {
  const BOT: UpkeepBot = { id: "bot-task-rules", name: "Scout", memoryUpkeep: true };
  let answer: string;
  let skills: string[];
  const upkeep = () => createMemoryUpkeep({
    bots: () => [BOT],
    bot: (id) => (id === BOT.id ? BOT : undefined),
    engine: () => ({ generateText: async () => answer }),
    busy: () => false,
    addToAboutMe: (_from, texts) => texts.length,
    sourceLabel: () => 'chat "Recaps"',
    quietMs: () => 60_000,
    tidyHour: () => 3,
    skillTexts: () => skills,
    now: () => new Date(2026, 11, 3, 10, 0),
  });

  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
    rmSync(WORKSPACES_DIR, { recursive: true, force: true });
    ensureWorkspace(BOT.id);
    answer = JSON.stringify([
      { text: "The person wants meeting recaps with decisions first, then next steps, owners and due dates", kind: "preference", evidence: RULE, aboutUser: true, confidence: 0.9 },
      { text: "The person lives in Pune", kind: "fact", evidence: "I live in Pune", aboutUser: true, confidence: 0.9 },
    ]);
  });

  const memory = () => readFileSync(join(workspaceDir(BOT.id), "MEMORY.md"), "utf8");
  const turns = [{ person: `${RULE}. I live in Pune.`, bot: "Done." }];

  it("never writes the recap rule a skill already holds as a third-person fact, and keeps facts about the person", async () => {
    skills = [SKILL];
    const report = await upkeep().capture({ botId: BOT.id, threadId: "t1", turns });
    expect(report).toMatchObject({ added: 1, aboutMe: 1 });
    expect(memory()).toContain("The person lives in Pune");
    expect(memory()).not.toContain("meeting recaps");
  });

  it("keeps it only while no skill holds it, as before", async () => {
    skills = [];
    expect(await upkeep().capture({ botId: BOT.id, threadId: "t1", turns })).toMatchObject({ added: 2 });
  });
});
