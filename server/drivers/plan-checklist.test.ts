import { describe, expect, it } from "vitest";
import { planChanges, planChecklist, todoChecklist } from "./plan-checklist.ts";

describe("an engine's own plan as a checklist", () => {
  it("marks each entry done, in hand or still to do, in every engine's status words", () => {
    expect(planChecklist([
      { content: "Read the brief", status: "completed" },
      { content: "Write  the\ntests", status: "in_progress" },
      { content: "Ship it", status: "pending" },
      { content: "Tell the team", status: "blocked" },
    ])).toBe("- [x] Read the brief\n- [~] Write the tests\n- [ ] Ship it\n- [ ] Tell the team");
    expect(planChecklist([{ step: "Run the build", status: "inProgress" }], "step")).toBe("- [~] Run the build");
  });

  it("is nothing for a list without words or for what is not a list", () => {
    expect(planChecklist([])).toBeNull();
    expect(planChecklist([{ content: "  ", status: "pending" }, null, "x"])).toBeNull();
    expect(planChecklist({ content: "Read" })).toBeNull();
  });

  it("reads Claude's TodoWrite input and no other tool's", () => {
    expect(todoChecklist("TodoWrite", { todos: [{ content: "Fix the login", status: "in_progress", activeForm: "Fixing the login" }] })).toBe("- [~] Fix the login");
    expect(todoChecklist("Write", { todos: [{ content: "Fix the login", status: "pending" }] })).toBeNull();
    expect(todoChecklist("TodoWrite", null)).toBeNull();
  });

  it("gives a whole list sent again only when it reads differently", () => {
    const changed = planChanges("step");
    const first = [{ step: "Read", status: "inProgress" }];
    expect(changed(first)).toBe("- [~] Read");
    expect(changed(first)).toBeNull();
    expect(changed([])).toBeNull();
    expect(changed([{ step: "Read", status: "completed" }])).toBe("- [x] Read");
  });
});
