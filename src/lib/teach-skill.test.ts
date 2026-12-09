import { describe, expect, it } from "vitest";
import { activeConversations, notchStatus, replyPreview, taughtDraft, taughtFiles } from "./teach-skill";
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

  const bot = (id: string, fields: Partial<Bot>) => ({ id, threadId: `${id}-main`, messages: [], ...fields }) as Bot;

  it("lists conversations waiting on the person before those at work, skipping hidden bots", () => {
    const bots = [
      bot("a", { busy: true }),
      bot("b", { hidden: true, activity: "waiting-on-you" }),
      bot("c", { tasks: [{ threadId: "c1", title: "", createdAt: 0 }, { threadId: "c2", title: "", createdAt: 0, activity: "waiting-on-you" }] }),
    ];
    expect(activeConversations(bots)).toEqual([{ botId: "c", threadId: "c2", state: "needs-you" }, { botId: "a", threadId: "a-main", state: "working" }]);
    expect(activeConversations([bot("a", {})])).toEqual([]);
  });

  it("shows needs-you first, then a conversation that just finished, then one at work, with how many more", () => {
    const working = { botId: "a", threadId: "a1", state: "working" as const };
    const waiting = { botId: "b", threadId: "b1", state: "needs-you" as const };
    const done = { kind: "done" as const, botId: "c", threadId: "c1", more: 0, preview: "Sent." };
    expect(notchStatus([waiting, working], done)).toEqual({ kind: "needs-you", botId: "b", threadId: "b1", more: 1 });
    expect(notchStatus([working], done)).toEqual({ ...done, more: 1 });
    expect(notchStatus([working, { ...working, threadId: "a2" }], null)).toEqual({ kind: "working", botId: "a", threadId: "a1", more: 1 });
    expect(notchStatus([], null)).toBeNull();
  });

  it("previews the first line of the last reply only for the loaded conversation", () => {
    const loaded = bot("a", { messages: [{ id: "1", role: "bot", kind: "text", text: "\nReport sent to Dana.\nDetails below" }] as Bot["messages"] });
    expect(replyPreview(loaded, "a-main")).toBe("Report sent to Dana.");
    expect(replyPreview(loaded, "other")).toBe("");
  });
});
