import { expect, it } from "vitest";
import type { Message } from "@/state/store";
import { turnMilestones } from "./turn-milestones";

const call = (id: string, ok?: boolean, turnId = "turn"): Message => ({
  id, role: "bot", kind: "activity", at: 1, turnId, tool: { name: "Bash", itemId: id, ok, input: "private command" },
});

it("counts confirmed steps once per request across steers and speaks only categories", () => {
  const ask: Message = { id: "ask", role: "user", kind: "text", at: 1 };
  const messages = [call("old", true), ask, call("other", true, "prior"), call("a"), call("a", true), { ...ask, steered: true }, call("b", false), call("c")];
  expect(turnMilestones(messages, "turn", { activity: "web", target: "private search" })).toEqual({
    face: "searching", summary: "1 step done · 1 failed", speech: "1 step done. 1 failed. Searching the web",
  });
  expect(turnMilestones([...messages, ask], "turn", { activity: "reply" })).toEqual({
    face: "writing", summary: "", speech: "Writing a reply",
  });
});
