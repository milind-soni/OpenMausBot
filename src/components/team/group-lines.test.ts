import { describe, expect, it } from "vitest";

import type { ActivityTranscriptItem } from "@/lib/activity-runs";
import type { Bot, Message } from "@/state/store";
import { groupIntro } from "./group-intro";
import { groupLines } from "./group-lines";

const bots = [{ id: "a", name: "Scout", color: "teal" }, { id: "b", name: "Payroll", color: "blue" }] as Bot[];
let at = 0;
const message = (id: string, extra: Partial<Message>): ActivityTranscriptItem => ({ kind: "message", message: { id, role: "bot", kind: "text", at: ++at, text: id, ...extra } as Message });
const bot = (id: string, botId: string, extra: Partial<Message> = {}) => message(id, { from: { botId, name: botId, color: "teal" } as Message["from"], ...extra });
const person = (id: string, sender: string, extra: Partial<Message> = {}) => message(id, { role: "user", sender: { id: sender, name: sender }, ...extra });
const lines = (items: ActivityTranscriptItem[], extra: Partial<Parameters<typeof groupLines>[1]> = {}) => groupLines(items, { viewer: "me", bots, showsSteps: false, unreadIds: null, ...extra });
const shape = (items: ActivityTranscriptItem[], extra?: Partial<Parameters<typeof groupLines>[1]>) =>
  lines(items, extra).map(({ voice, opens, join }) => [voice === "own" ? "own" : voice?.name ?? null, opens, join.above, join.below]);

describe("how a group chat's rows stand together", () => {
  it("joins one speaker's bubbles and starts again with the next, bots and people alike", () => {
    expect(shape([person("1", "me"), person("2", "me"), bot("3", "a"), bot("4", "a"), bot("5", "b"), person("6", "dan")])).toEqual([
      ["own", false, false, true], ["own", false, true, false], ["Scout", true, false, true], ["Scout", false, true, false], ["Payroll", true, false, false], ["dan", true, false, false],
    ]);
  });
  it("names a speaker again after a long pause and under the unread line", () => {
    expect(shape([bot("1", "a"), bot("2", "a", { at: 40 * 60_000 })]).map((row) => row[1])).toEqual([true, true]);
    at = 0;
    expect(shape([bot("1", "a"), bot("2", "a"), bot("3", "a")], { unreadIds: new Set(["2", "3"]) }).map((row) => row[1])).toEqual([true, true, false]);
  });
  it("looks through steps that are not drawn", () => {
    const steps: ActivityTranscriptItem = { kind: "run", id: "r", messages: [{ id: "s", role: "bot", kind: "activity", at: ++at, from: { botId: "a", name: "a", color: "teal" }, tool: { name: "ls" } } as unknown as Message] };
    expect(shape([bot("1", "a"), steps, bot("2", "a")]).at(-1)).toEqual(["Scout", false, true, false]);
    expect(shape([bot("3", "a"), steps, bot("4", "a")], { showsSteps: true }).at(-1)).toEqual(["Scout", false, false, false]);
  });
});

describe("the first words over an empty group chat", () => {
  const group = (defaultResponder: unknown) => ({ defaultResponder }) as Parameters<typeof groupIntro>[0];
  const many = ["Scout", "Payroll", "Helpdesk", "Triage", "Sales"].map((name, id) => ({ id: String(id), name }));
  it("says who is there and how to ask one", () => {
    expect(groupIntro(group({ kind: "mentions" }), bots, "Acme")).toBe("Scout and Payroll are here. Type @ to ask one of them.");
    expect(groupIntro(group({ kind: "mentions" }), [bots[0]!], "Acme")).toBe("Scout is here. Type @ to ask.");
    expect(groupIntro(group({ kind: "mentions" }), many, "Acme")).toBe("Scout, Payroll, Helpdesk, and 2 more are here. Type @ to ask one of them.");
  });
  it("says who answers without being asked", () => {
    expect(groupIntro(group({ kind: "member", botId: "b" }), bots, "Acme")).toBe("Payroll answers here. Type @ to ask Scout.");
    expect(groupIntro(group({ kind: "everyone" }), [bots[0]!], "Acme")).toBe("Scout answers here.");
    expect(groupIntro(group({ kind: "everyone" }), bots, "Acme")).toBe("Scout and Payroll all answer here. Type @ to ask one of them.");
  });
  it("names no bot where only people are", () => {
    expect(groupIntro(group({ kind: "mentions" }), [], "Acme")).toBe("Everyone in Acme can read and write here.");
  });
});
