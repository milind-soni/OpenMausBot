import { describe, expect, it } from "vitest";

import { heuristicWork } from "./task-routing.ts";
import { classifyTurn } from "./turn-route.ts";

const signals = (text: string, attachments = 0) => ({ text, attachments, priorTurnUsedTools: false });
const work = (text: string, attachments = 0) => heuristicWork(signals(text, attachments));

describe("the same ask gets the same tier in English and Chinese", () => {
  it.each([
    ["debug this crash", "帮我排查这个崩溃", "deep"],
    ["refactor this module", "帮我重构这个模块", "deep"],
    ["audit the architecture", "审计一下整体架构", "deep"],
    ["plan the database migration", "做一个数据库迁移方案", "deep"],
    ["write me a script", "帮我写个脚本", "balanced"],
    ["translate this sentence", "翻译这句话", "balanced"],
    ["what time is it", "现在几点了", "light"],
    ["thanks", "谢谢", "light"],
    ["send an email to Tom", "发邮件给张三", "balanced"],
    ["book a flight", "帮我订机票", "balanced"],
    ["find today's weather", "帮我查天气", "balanced"],
    ["edit this for me", "帮我改一下", "balanced"],
    ["calculate this", "帮我算一下", "balanced"],
    ["ok", "好的", "balanced"],
    ["go ahead", "请继续", "balanced"],
  ])("%s / %s", (english, chinese, want) => {
    expect(work(english)).toBe(want);
    expect(work(chinese)).toBe(want);
  });
});

describe("English word forms", () => {
  it.each(["migrate the service", "the migration failed", "review our architecture", "we are refactoring", "debugging a leak", "she proved it"])(
    "%s is deep", (text) => expect(work(text)).toBe("deep"));
  it.each(["book the auditorium", "that is an improvement"])("%s is not deep", (text) => expect(work(text)).not.toBe("deep"));
});

describe("other CJK asks", () => {
  it.each(["幫我重構這段程式", "このコードをデバッグして", "이 코드 리팩토링 해줘", "帮我debug一下"])("%s is deep", (text) => expect(work(text)).toBe("deep"));
  it.each(["帮我开一份在职证明", "路上注意安全", "研究生什么时候报名", "把这份名单迁移到表格里", "考研究竟难不难"])("%s is not deep", (text) => expect(work(text)).not.toBe("deep"));
});

describe("length and punctuation", () => {
  it("counts a CJK character twice", () => {
    expect(work("天".repeat(400))).not.toBe("deep");
    expect(work("天".repeat(401))).toBe("deep");
    expect(work("a".repeat(800))).not.toBe("deep");
    expect(classifyTurn(signals("天".repeat(141)))).toBe("complex");
    expect(work("天".repeat(141), 1)).toBe("deep");
  });

  it.each(["可以", "行", "嗯", "提醒我明天开会", "发封邮件给他"])("%s is not a simple turn", (text) => {
    expect(classifyTurn(signals(text))).toBe("complex");
  });

  it.each(["好看吗", "行李能带几件", "可以吃吗", "继续教育学院在哪", "我打算一下午看书"])("%s stays a simple turn", (text) => {
    expect(classifyTurn(signals(text))).toBe("simple");
  });

  it("counts full-width question marks", () => {
    expect(classifyTurn(signals("在吗？忙吗？吃了吗？"))).toBe("complex");
  });

  it("treats a Chinese go-ahead like an English one", () => {
    expect(classifyTurn(signals("继续"))).toBe("complex");
    expect(classifyTurn({ ...signals("谢谢！"), priorTurnUsedTools: true })).toBe("simple");
  });
});
