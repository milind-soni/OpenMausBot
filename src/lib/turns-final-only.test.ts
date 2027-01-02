import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { PERSON_STOPPED_TURN_NAME } from "../../shared/client-cancel";
import { planFinalOnlySpeech } from "./turns-final-only";

const message = (id: string, text: string, more: Partial<Message> = {}): Message =>
  ({ id, role: "bot", kind: "text", text, at: 1, ...more });

describe("planFinalOnlySpeech", () => {
  it("holds untagged text while busy and speaks only the last one after the turn", () => {
    const stopped = new Set<string>();
    const first = message("untagged-1", "Still checking.");
    expect(planFinalOnlySpeech([first], true, stopped)).toEqual({ seen: [] });
    const second = message("untagged-2", "All done now.");
    expect(planFinalOnlySpeech([first, second], true, stopped)).toEqual({ seen: [] });
    expect(planFinalOnlySpeech([first, second], false, stopped)).toEqual({
      seen: ["untagged-1", "untagged-2"],
      speak: "All done now.",
    });
  });

  it("keeps newer pending rows when an older terminal reply is present", () => {
    const stopped = new Set<string>();
    const old = message("old-final", "The old answer.", { turnId: "t1", turnTerminal: true });
    const pending = message("new-pending", "Still working on the new answer.", { turnId: "t2" });
    expect(planFinalOnlySpeech([old, pending], true, stopped)).toEqual({ seen: ["old-final"], speak: "The old answer." });
    const final = { ...pending, turnTerminal: true };
    expect(planFinalOnlySpeech([final], true, stopped)).toEqual({ seen: ["new-pending"], speak: "Still working on the new answer." });
  });

  it("never speaks a stopped turn and consumes only messages", () => {
    const stopped = new Set<string>();
    const reply = message("stopped-reply", "Never mind.", { turnId: "t1", turnTerminal: true });
    const stopRow = message("stop-row", "", {
      kind: "activity", turnId: "t1", tool: { name: PERSON_STOPPED_TURN_NAME, ok: true },
    });
    expect(planFinalOnlySpeech([reply, stopRow], true, stopped)).toEqual({ seen: ["stopped-reply", "stop-row"] });
    expect(stopped.has("t1")).toBe(true);
    expect(planFinalOnlySpeech([message("after-stop", "Never mind.", { turnId: "t1", turnTerminal: true })], false, stopped))
      .toEqual({ seen: ["after-stop"] });
  });

  it("suppresses untagged replies when the stop row has no turn id", () => {
    const reply = message("untagged-stop", "Never mind.");
    const stopRow = message("untagged-stop-row", "", {
      kind: "activity", tool: { name: PERSON_STOPPED_TURN_NAME, ok: true },
    });
    expect(planFinalOnlySpeech([reply, stopRow], false, new Set())).toEqual({ seen: ["untagged-stop", "untagged-stop-row"] });
  });

  it("says nothing for tool rows and marks them seen", () => {
    const tool = message("tool-row", "", { kind: "activity", tool: { name: "Bash", ok: true, spoken: "running a command" } });
    expect(planFinalOnlySpeech([tool], true, new Set())).toEqual({ seen: ["tool-row"] });
  });
});
