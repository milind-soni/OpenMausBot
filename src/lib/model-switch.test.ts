import { expect, it } from "vitest";
import type { Message } from "@/state/store";
import { modelSwitchesByStart } from "./model-switch";

const bot = (id: string, fields: Partial<Message> = {}): Message => ({ id, role: "bot", kind: "text", at: 1, ...fields });
const step = (id: string, turnId?: string) => bot(id, { kind: "activity", ...(turnId ? { turnId } : {}) });
const person = (id: string, fields: Partial<Message> = {}) => bot(id, { role: "user", ...fields });
const reply = bot("reply", { turnId: "t2", modelSwitch: { from: { instanceId: "claude", model: "sonnet" }, to: { instanceId: "claude", model: "opus" } } });
const starts = (...rows: Message[]) => [...modelSwitchesByStart(rows)].map(([id, message]) => `${id}: ${message.id}`);

it("starts at the message the new model answers, above its steps and what was said meanwhile", () => {
  expect(starts(person("first"), bot("before", { turnId: "t1" }), person("ask"), step("read", "t2"), person("hurry", { steered: true }), reply)).toEqual(["ask: reply"]);
});

it("starts at the first of several messages answered together", () => {
  expect(starts(bot("before", { turnId: "t1" }), person("one"), person("two"), reply)).toEqual(["one: reply"]);
});

it("starts at the new model's own first row when it carries on what another model began", () => {
  expect(starts(person("ask"), step("tried", "t1"), step("limit reached"), step("read", "t2"), reply)).toEqual(["read: reply"]);
});

it("stands under the notice that the model asked first could not start", () => {
  expect(starts(person("ask"), step("could not start"), step("read", "t2"), reply)).toEqual(["read: reply"]);
});

it("passes over an emoji that woke the bot, which the chat does not show", () => {
  const emoji = person("emoji", { reaction: "👍" });
  expect(starts(bot("before", { turnId: "t1" }), emoji, step("read", "t2"), reply)).toEqual(["read: reply"]);
  expect(starts(person("ask"), emoji, reply)).toEqual(["ask: reply"]);
});

it("starts at the reply when nothing before it is loaded, and nowhere without a change", () => {
  expect(starts(reply)).toEqual(["reply: reply"]);
  expect(starts(bot("before"), { ...reply, turnId: undefined })).toEqual(["reply: reply"]);
  expect(starts(person("ask"), bot("answer", { turnId: "t1" }))).toEqual([]);
});
