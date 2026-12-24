import { describe, expect, it } from "vitest";
import type { BoardItem } from "../../shared/board";
import type { Group, Message } from "@/state/store";
import { catchUpBrief, catchUpThreads, late, needsAttention } from "./team-work";

const work = (extra: Partial<BoardItem> = {}): BoardItem => ({
  groupId: "launch", threadId: "one", createdBy: { id: "a", name: "Ada", kind: "person" },
  createdAt: 1, updatedAt: 12, attempts: 0, needs: [], labels: {}, title: "Release window", state: "ready", ...extra,
});

describe("Team work in Inbox", () => {
  it("limits catch-up to recent group work and ordinary shared lines", () => {
    const message = (text: string, extra: Partial<Message> = {}): Message => ({ id: text, text, kind: "text", role: "user", at: 11, ...extra });
    const brief = catchUpBrief("launch", 10, [
      work({ decision: true, state: "done", result: "Ship Friday" }),
      work({ groupId: "pay", title: "Payroll" }), work({ updatedAt: 3, title: "Old work" }),
    ], [{ title: "Scheduling", messages: [message("Staff only", { peopleOnly: true }), message("Old line", { at: 5 }), message("At noon")] }]);
    expect(brief).toContain("Ship Friday");
    expect(brief).toContain("At noon");
    expect(brief).not.toMatch(/Payroll|Old work|Old line|Staff only/);
    expect(catchUpBrief("launch", 25, [work()], [])).toBe("");
  });

  it("uses at most eight recent unarchived threads without reordering the feed", () => {
    const tasks = Array.from({ length: 12 }, (_, i) => ({ threadId: String(i), title: "Item", createdAt: i, archivedAt: i === 11 ? 12 : undefined }));
    expect(catchUpThreads({ tasks } as Group, 2).map(task => task.threadId)).toEqual(["10", "9", "8", "7", "6", "5", "4", "3"]);
    expect(tasks[0].threadId).toBe("0");
  });

  it("surfaces unowned, blocked and overdue work, and clears settled items", () => {
    expect(needsAttention(work(), 20)).toBe(true);
    expect(needsAttention(work({ state: "waiting" }), 20)).toBe(true);
    const item = work({ forBotId: "writer", handoff: { dueAt: 19, phase: "assigned", target: { kind: "bot", id: "writer" }, review: true, deliveries: [] } });
    expect(needsAttention(item, 15)).toBe(false);
    expect(late(item, 20)).toBe(true);
    expect(needsAttention({ ...item, state: "done" }, 20)).toBe(false);
  });
});
