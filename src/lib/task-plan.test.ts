import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { groupTranscript } from "./activity-runs";
import { PERSON_STOPPED_TURN_NAME } from "../../shared/client-cancel";
import { isPlanStep, planCard, planCardRowIds, planRequests, planSteps, taskPlans } from "./task-plan";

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
  it("collapses a turn's successive lists into the latest, at the first one's place", () => {
    const messages = [text("ask", "user"), step("p1", "TodoWrite", FIRST), step("bash", "Bash", "ls"), step("p2", "TodoWrite", SECOND), step("p3", "TodoWrite", DONE)];
    const plans = taskPlans(messages);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ anchorId: "p1", ids: ["p1", "p2", "p3"], failed: false });
    expect(plans[0]!.steps.every((one) => one.mark === "done")).toBe(true);
    // As events arrive: the same card, one step further.
    expect(taskPlans(messages.slice(0, 4))[0]).toMatchObject({ anchorId: "p1", ids: ["p1", "p2"] });
  });

  it("starts a new plan with each turn, and with each message from the person when rows carry no turn id", () => {
    const byTurn = taskPlans([step("p1", "TodoWrite", FIRST), step("p2", "TodoWrite", FIRST, { turnId: "turn-2" })]);
    expect(byTurn.map((plan) => plan.anchorId)).toEqual(["p1", "p2"]);
    const bare = { turnId: undefined };
    const byAsk = taskPlans([step("p1", "update_plan", FIRST, bare), step("p2", "update_plan", SECOND, bare), text("ask", "user"), step("p3", "update_plan", FIRST, bare)]);
    expect(byAsk.map((plan) => plan.ids)).toEqual([["p1", "p2"], ["p3"]]);
  });

  it("derives the same plan from a transcript read back from storage", () => {
    const messages = [text("ask", "user"), step("p1", "TodoWrite", FIRST), step("p2", "TodoWrite", SECOND), text("answer", "bot", { turnId: "turn-1", turnTerminal: true })];
    expect(taskPlans(JSON.parse(JSON.stringify(messages)) as Message[])).toEqual(taskPlans(messages));
  });

  it("marks a plan whose turn failed afterwards", () => {
    const failure = step("err", "error: The engine stopped answering", undefined, { tool: { name: "error: The engine stopped answering", ok: false } });
    expect(taskPlans([step("p1", "TodoWrite", SECOND), failure])[0]!.failed).toBe(true);
    expect(taskPlans([step("p1", "TodoWrite", SECOND), text("ask", "user"), failure])[0]!.failed).toBe(false);
  });

  it("speaks for the row that says its turn was stopped, unless it has no steps to draw", () => {
    const stopped = step("stop", PERSON_STOPPED_TURN_NAME, undefined);
    expect(taskPlans([step("p1", "TodoWrite", SECOND), stopped])[0]).toMatchObject({ failed: false, stopped: { id: "stop" } });
    expect([...planCardRowIds([step("p1", "TodoWrite", SECOND), stopped])]).toEqual(["stop"]);
    expect(planCardRowIds([step("p1", "TodoWrite", SECOND), text("ask", "user"), stopped]).size).toBe(0);
    expect(planCardRowIds([step("p1", "TodoWrite", '{"todos":[]}'), stopped]).size).toBe(0);
  });

  it("groups the attempts at one request, oldest first, and holds the engine's technical notes for the latest card", () => {
    const note = step("note", "recovery: Claude Code could not reopen this conversation's session, so it started again.", undefined, { turnId: "turn-2" });
    const signIn = step("sign-in", "notice: Claude is signed out.", undefined, { tool: { name: "notice: Claude is signed out.", ok: true, setup: true } });
    const messages = [
      text("ask", "user"), step("p1", "TodoWrite", SECOND), step("stop1", PERSON_STOPPED_TURN_NAME, undefined),
      note, signIn, step("p2", "TodoWrite", SECOND, { turnId: "turn-2" }), step("stop2", PERSON_STOPPED_TURN_NAME, undefined, { turnId: "turn-2" }),
      text("next", "user"), step("p3", "TodoWrite", FIRST, { turnId: "turn-3" }),
    ];
    const requests = planRequests(messages);
    expect(requests.map((request) => request.attempts.map((plan) => plan.anchorId))).toEqual([["p1", "p2"], ["p3"]]);
    expect(requests[0]!.notes.map((one) => one.id), "a note asking the person to act stays its own row").toEqual(["note"]);
    expect([...planCardRowIds(messages)].sort()).toEqual(["note", "stop1", "stop2"]);
    expect(planCardRowIds([text("ask", "user"), step("p1", "TodoWrite", '{"todos":[]}'), note]).size, "no card, no fold").toBe(0);
  });

  it("stands in the transcript once, out of the folded steps", () => {
    const messages = [text("ask", "user"), step("bash1", "Bash", "ls"), step("p1", "TodoWrite", FIRST), step("bash2", "Bash", "ls"), step("p2", "TodoWrite", DONE), text("answer", "bot", { turnId: "turn-1", turnTerminal: true })];
    const items = groupTranscript(messages);
    const shown = items.map((item) => item.kind === "message" ? item.message.id : item.messages.map((one) => one.id));
    expect(shown).toEqual(["ask", ["bash1", "bash2"], "p1", "answer"]);
  });
});

describe("what the card shows", () => {
  const plan = (input: string, failed = false) => ({ steps: planSteps(input) ?? [], failed });

  it("counts progress while the turn is live", () => {
    const card = planCard(plan(SECOND), true);
    expect(card).toMatchObject({ state: "running", done: 1, total: 3, progress: "determinate" });
    expect(card.steps.map((one) => one.state)).toEqual(["completed", "running", "pending"]);
  });

  it("is indeterminate while a live turn has named no steps", () => {
    expect(planCard(plan('{"todos":[]}'), true)).toMatchObject({ state: "running", total: 0, progress: "indeterminate" });
  });

  it("keeps the count's bar after the turn ended, and has none for a plan with no steps", () => {
    expect(planCard(plan(DONE), false)).toMatchObject({ state: "completed", progress: "determinate" });
    expect(planCard(plan(SECOND), false)).toMatchObject({ done: 1, total: 3, progress: "determinate" });
    expect(planCard(plan('{"todos":[]}'), false).progress).toBe("none");
  });

  it("never calls a step running or done after its turn ended without finishing it", () => {
    expect(planCard(plan(SECOND), false)).toMatchObject({ state: "stopped", done: 1 });
    expect(planCard(plan(SECOND), false).steps.map((one) => one.state)).toEqual(["completed", "stopped", "pending"]);
    expect(planCard(plan(SECOND, true), false)).toMatchObject({ state: "failed" });
    expect(planCard(plan(SECOND, true), false).steps.map((one) => one.state)).toEqual(["completed", "failed", "pending"]);
  });
});
