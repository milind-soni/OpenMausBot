import { describe, expect, it } from "vitest";
import { firstWork, taughtDraft, taughtFiles } from "./teach-skill";
import type { Bot } from "@/state/store";

const step = (seconds: number, marked = false) => ({ jpeg: new Uint8Array([1, 2]), seconds, pointer: { x: 10, y: 20 }, marked });

describe("Teach a skill", () => {
  it("drafts /learn with what the person said and a line per screenshot", () => {
    const draft = taughtDraft({ steps: [step(3), step(75, true)], narration: "always pick last month" });
    expect(draft.startsWith("/learn I just showed you")).toBe(true);
    expect(draft).toContain("What I said while doing it: always pick last month");
    expect(draft).toContain("Step 1 at 0:03: my pointer was at (10, 20).");
    expect(draft).toContain("Step 2 at 1:15 (I marked this one): my pointer was at (10, 20).");
    expect(taughtDraft({ steps: [step(1)], narration: "" })).not.toContain("What I said");
  });

  it("names the screenshots in order", () => {
    expect(taughtFiles({ steps: [step(1), step(2)], narration: "" }).map((file) => [file.name, file.type])).toEqual([["step-1.jpg", "image/jpeg"], ["step-2.jpg", "image/jpeg"]]);
  });

  it("finds the first conversation at work, skipping hidden bots", () => {
    const bot = (id: string, fields: Partial<Bot>) => ({ id, threadId: `${id}-main`, ...fields }) as Bot;
    expect(firstWork([bot("a", {}), bot("b", { hidden: true, busy: true }), bot("c", { tasks: [{ threadId: "c1", title: "", createdAt: 0 }, { threadId: "c2", title: "", createdAt: 0, activity: "working" }] })])).toEqual({ botId: "c", threadId: "c2" });
    expect(firstWork([bot("a", { busy: true })])).toEqual({ botId: "a", threadId: "a-main" });
    expect(firstWork([bot("a", {})])).toBeNull();
  });
});
