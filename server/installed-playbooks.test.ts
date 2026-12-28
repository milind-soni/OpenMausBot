import { describe, expect, it } from "vitest";

import { installedPlaybookInstructions, selectInstalledPlaybooks } from "./installed-playbooks.ts";

const playbooks = [
  {
    key: "brief",
    name: "Decision Brief",
    summary: "Make a decision",
    triggers: ["decision brief", "should we respond"],
    instructions: "Separate facts from hypotheses.",
  },
  {
    key: "outreach",
    name: "Safe Outreach",
    summary: "Write a reply",
    triggers: ["draft reply"],
    instructions: "Never send automatically.",
  },
];

describe("installed package playbooks", () => {
  it("selects only process guidance triggered by the current job", () => {
    expect(selectInstalledPlaybooks("Please make a competitor decision brief", playbooks).map((item) => item.key))
      .toEqual(["brief"]);
    expect(selectInstalledPlaybooks("Summarize this page", playbooks)).toEqual([]);
  });

  const selects = (trigger: string, job: string) =>
    selectInstalledPlaybooks(job, [{ ...playbooks[0]!, triggers: [trigger] }]).length === 1;

  it.each([
    ["недельный отчёт", "Напиши недельный отчёт за 2026 год", "Привет, как дела?"],
    ["отчёт".normalize("NFD"), "✍️Отчёт❤️", "Это подотчётное лицо"],
    ["über uns", "Schreib den Text „Über uns“", "Schreib darüber uns etwas"],
    ["周报", "写一份2026年的周报", "你好，今天天气怎么样？"],
    ["AI 周报", "写一份AI周报", "写一份OpenAI周报"],
    ["サーバー", "サーバー2台を確認して", "サーブの練習"],
    ["รายงาน", "ช่วยเขียนรายงานประจำปี 2026", "สวัสดีครับ"],
    ["주간 보고서", "2026년 주간 보고서를 써 줘", "안녕하세요, 잘 지내요?"],
  ])("selects a %s playbook only for a job that asks for it", (trigger, asks, other) => {
    expect(selects(trigger, asks)).toBe(true);
    expect(selects(trigger, other)).toBe(false);
  });

  it("finds a trigger in a-z beside letters of another script", () => {
    expect(selects("decision brief", "写一份decision brief吧")).toBe(true);
    expect(selects("⚠️ PR", "Проверь PRы")).toBe(true);
  });

  it.each(["📊", "❤️", "!!!"])("never selects a playbook for %s, a trigger without letters or digits", (trigger) => {
    for (const job of ["Привет", "你好", trigger, "☀️", ""]) expect(selects(trigger, job)).toBe(false);
  });

  it("renders package guidance inside an explicit non-authority boundary", () => {
    const rendered = installedPlaybookInstructions("Draft reply", playbooks);
    expect(rendered).toContain("<installed_package_playbooks>");
    expect(rendered).toContain("Never send automatically.");
    expect(rendered).toContain("do not grant tools");
    expect(rendered).not.toContain("Separate facts from hypotheses.");
  });
});
