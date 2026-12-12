import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { groupTranscript } from "./activity-runs";
import { liveToolIds } from "./tool-liveness";
import { isPlanStep, planCard, planSteps, planStoppedIds, taskPlans } from "./task-plan";
import { quietRow } from "@/components/chat-bubble";
import { STOPPED_TURN_NAME } from "../../shared/client-cancel";

let at = 0;
const step = (id: string, name: string, input: string | undefined, extra: Partial<Message> = {}): Message =>
  ({ id, at: ++at, role: "bot", kind: "activity", turnId: "turn-1", tool: { name, ok: true, input }, ...extra });
const text = (id: string, role: "bot" | "user", extra: Partial<Message> = {}): Message => ({ id, at: ++at, role, kind: "text", text: id, ...extra });

const FIRST = "- [~] Read the report\n- [ ] Draft the reply\n- [ ] Send it";
const SECOND = "- [x] Read the report\n- [~] Draft the reply\n- [ ] Send it";
const DONE = "- [x] Read the report\n- [x] Draft the reply\n- [x] Send it";

describe("reading an engine's plan", () => {
  it("reads the checklist the server writes and nothing else", () => {
    expect(planSteps(SECOND)).toEqual([
      { text: "Read the report", mark: "done" }, { text: "Draft the reply", mark: "doing" }, { text: "Send it", mark: "todo" },
    ]);
    expect(planSteps("- [x] one\nand some prose")).toBeNull();
    expect(planSteps('{"todos":[]}')).toBeNull();
    expect(planSteps(undefined)).toBeNull();
  });

  it("still reads a long list the preview cut short", () => {
    expect(planSteps(`${SECOND}\n[… preview shortened]`)).toHaveLength(3);
  });

  it("knows Claude's, Codex's and an ACP engine's plan steps from other tool steps", () => {
    expect(isPlanStep(step("a", "TodoWrite", FIRST))).toBe(true);
    expect(isPlanStep(step("b", "update_plan", FIRST))).toBe(true);
    expect(isPlanStep(step("c", "Plan: 1 of 3 done — Draft the reply", SECOND))).toBe(true);
    expect(isPlanStep(step("d", "Plan: 1 of 3 done — Draft the reply", "not a list"))).toBe(false);
    expect(isPlanStep(step("e", "Bash", FIRST))).toBe(false);
    expect(isPlanStep(text("f", "bot"))).toBe(false);
  });
});

describe("one plan per turn", () => {
  it("keeps a turn's latest list at the place of its first", () => {
    const messages = [text("ask", "user"), step("p1", "TodoWrite", FIRST), step("bash", "Bash", "ls"), step("p2", "TodoWrite", SECOND), step("p3", "TodoWrite", DONE)];
    const plans = taskPlans(messages);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ anchorId: "p1", ids: ["p1", "p2", "p3"], failed: false });
    expect(plans[0]!.steps.every((one) => one.mark === "done")).toBe(true);
    expect(taskPlans(messages.slice(0, 4))[0]).toMatchObject({ anchorId: "p1", ids: ["p1", "p2"] });
  });

  it("starts again with each turn, and with each message from the person when rows carry no turn id", () => {
    const byTurn = taskPlans([step("p1", "TodoWrite", FIRST), step("p2", "TodoWrite", FIRST, { turnId: "turn-2" })]);
    expect(byTurn.map((plan) => plan.anchorId)).toEqual(["p1", "p2"]);
    const bare = { turnId: undefined };
    const byAsk = taskPlans([step("p1", "update_plan", FIRST, bare), step("p2", "update_plan", SECOND, bare), text("ask", "user"), step("p3", "update_plan", FIRST, bare)]);
    expect(byAsk.map((plan) => plan.ids)).toEqual([["p1", "p2"], ["p3"]]);
  });

  it("marks a plan whose turn failed afterwards", () => {
    const failure = step("err", "error: The engine stopped answering", undefined, { tool: { name: "error: The engine stopped answering", ok: false } });
    expect(taskPlans([step("p1", "TodoWrite", SECOND), failure])[0]!.failed).toBe(true);
    expect(taskPlans([step("p1", "TodoWrite", SECOND), text("ask", "user"), failure])[0]!.failed).toBe(false);
  });

  it("takes over the stopped row of its turn only when it has steps to show", () => {
    const stopped = step("stop", STOPPED_TURN_NAME, undefined, { tool: { name: STOPPED_TURN_NAME, ok: false } });
    expect(taskPlans([step("p1", "TodoWrite", SECOND), stopped])[0]!.stopped?.id).toBe("stop");
    expect([...planStoppedIds([step("p1", "TodoWrite", SECOND), stopped])]).toEqual(["stop"]);
    expect([...planStoppedIds([step("p1", "TodoWrite", "{}"), stopped])]).toEqual([]);
  });

  it("leaves a later turn's stop or failure to that turn, even when no one wrote in between", () => {
    const stopped = step("stop", STOPPED_TURN_NAME, undefined, { turnId: "turn-2", tool: { name: STOPPED_TURN_NAME, ok: true } });
    const failure = step("err", "error: The engine stopped answering", undefined, { turnId: "turn-2", tool: { name: "error: The engine stopped answering", ok: false } });
    const done = text("answer", "bot", { turnId: "turn-1", turnTerminal: true });
    expect(taskPlans([step("p1", "TodoWrite", DONE), done, stopped])[0]!.stopped).toBeUndefined();
    expect([...planStoppedIds([step("p1", "TodoWrite", DONE), done, stopped])]).toEqual([]);
    expect(taskPlans([step("p1", "TodoWrite", DONE), done, failure])[0]!.failed).toBe(false);
  });

  it("stands in the transcript once, outside the folded steps", () => {
    const messages = [text("ask", "user"), step("bash1", "Bash", "ls"), step("p1", "TodoWrite", FIRST), step("bash2", "Bash", "ls"), step("p2", "TodoWrite", DONE), text("answer", "bot", { turnId: "turn-1", turnTerminal: true })];
    const shown = groupTranscript(messages).map((item) => item.kind === "message" ? item.message.id : item.messages.map((one) => one.id));
    expect(shown).toEqual(["ask", ["bash1", "bash2"], "p1", "answer"]);
  });

  it("is never a run of steps while the turn is still going", () => {
    const messages = [text("ask", "user"), step("bash1", "Bash", "ls"), step("p1", "TodoWrite", FIRST), step("bash2", "Bash", "ls")];
    const shown = groupTranscript(messages).map((item) => item.kind === "message" ? item.message.id : item.messages.map((one) => one.id));
    expect(shown).toEqual(["ask", "bash1", "p1", "bash2"]);
  });

  it("shows while tool steps are hidden", () => {
    expect(quietRow(step("p1", "TodoWrite", FIRST), false)).toBe(false);
    expect(quietRow(step("bash", "Bash", "ls"), false)).toBe(true);
  });

  it("is live while its turn runs, even though its step already settled", () => {
    const messages = [text("ask", "user"), step("p1", "TodoWrite", SECOND)];
    expect(liveToolIds(messages, { busy: true, turnStartedAt: 0 }).has("p1")).toBe(true);
  });
});

describe("what the card shows", () => {
  const stop = { id: "stop", at: 0, role: "bot", kind: "activity", tool: { name: STOPPED_TURN_NAME, ok: true } } satisfies Message;
  const plan = (input: string, failed = false, stopped?: Message) => ({ steps: planSteps(input) ?? [], failed, stopped });

  it("counts progress while the turn is live", () => {
    const card = planCard(plan(SECOND), true);
    expect(card).toMatchObject({ state: "running", done: 1, total: 3, progress: "determinate" });
    expect(card.steps.map((one) => one.state)).toEqual(["completed", "running", "pending"]);
  });

  it("is indeterminate while a live turn has named no steps", () => {
    expect(planCard(plan('{"todos":[]}'), true)).toMatchObject({ state: "running", total: 0, progress: "indeterminate" });
  });

  it("says Stopped only for a stopped turn and Failed only for a failed one", () => {
    expect(planCard(plan(SECOND, false, stop), false)).toMatchObject({ state: "stopped", done: 1 });
    expect(planCard(plan(SECOND, false, stop), false).steps.map((one) => one.state)).toEqual(["completed", "stopped", "pending"]);
    expect(planCard(plan(SECOND, true), false)).toMatchObject({ state: "failed" });
    expect(planCard(plan(SECOND, true), false).steps.map((one) => one.state)).toEqual(["completed", "failed", "pending"]);
  });

  it("is done when its turn ended on its own, with steps still unchecked", () => {
    const card = planCard(plan(SECOND), false);
    expect(card).toMatchObject({ state: "completed", done: 1, total: 3 });
    expect(card.steps.map((one) => one.state)).toEqual(["completed", "pending", "pending"]);
  });

  it("is done when every step is", () => {
    expect(planCard(plan(DONE), true)).toMatchObject({ state: "completed", done: 3, total: 3 });
    expect(planCard(plan(DONE), false)).toMatchObject({ state: "completed" });
  });
});
