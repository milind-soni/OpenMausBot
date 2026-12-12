import { describe, expect, it, vi } from "vitest";

import { recentlySettledFor } from "./assignment-recent.ts";
import type { Assignment } from "./runtime/types.ts";

const NOW = 1_000_000_000;

function assignment(id: string, patch: Partial<Assignment> = {}): Assignment {
  return {
    id, rootId: "root", parentId: "root", depth: 1,
    origin: { kind: "person", source: "chat" }, requester: { kind: "bot_turn", botId: "parent", threadId: "parent-chat" },
    assignee: { botId: "helper", destination: { kind: "work_thread", threadId: `${id}-thread` } },
    mode: "work", reply: "resume", brief: "work", status: "completed", level: "ask", levelSource: "own",
    executions: 1, restarts: 0, createdAt: NOW - 2_000, lastActivityAt: NOW - 1_000,
    finishedAt: NOW - 1_000, result: "done", rework: false, version: 1, ...patch,
  };
}

function read(rows: Assignment[], readable: (assignment: Assignment) => boolean = () => true) {
  return recentlySettledFor({ job: () => ({ scopes: ["root"], rows }) }, "parent-chat", "parent",
    (botId) => botId === "helper" ? "Helper" : undefined, readable, NOW);
}

describe("recently settled assignments", () => {
  it("keeps only readable terminal children in the window, newest first and bounded to five", () => {
    const rows = [
      assignment("root", { parentId: undefined }),
      assignment("running", { status: "running", finishedAt: undefined }),
      assignment("old", { finishedAt: NOW - 8 * 24 * 60 * 60 * 1000 }),
      assignment("hidden", { assignee: { botId: "hidden", destination: { kind: "work_thread", threadId: "hidden-thread" } } }),
      assignment("other-chat", { requester: { kind: "bot_turn", botId: "parent", threadId: "another-chat" } }),
      assignment("other-bot", { requester: { kind: "bot_turn", botId: "another-bot", threadId: "parent-chat" } }),
      ...Array.from({ length: 6 }, (_, index) => assignment(`done-${index}`, { finishedAt: NOW - index })),
    ];
    const settled = read(rows, (row) => row.assignee.botId !== "hidden");
    expect(settled.map((row) => row.id)).toEqual(["done-0", "done-1", "done-2", "done-3", "done-4"]);
    expect(settled[0]).toMatchObject({ botId: "helper", botName: "Helper", status: "completed", resultPreview: "done" });
  });

  it("flattens and clips the preview without returning the full result", () => {
    const [settled] = read([assignment("long", { result: `  first\nsecond\t${"x".repeat(300)}  ` })]);
    expect(settled.resultPreview).toHaveLength(240);
    expect(settled.resultPreview).toMatch(/^first second x+…$/);
    expect(settled).not.toHaveProperty("result");
    expect(read([assignment("empty", { result: "  " })])[0]).not.toHaveProperty("resultPreview");
  });

  it("queries only this bot's conversation and retains every terminal outcome without mutating rows", () => {
    const rows = [
      assignment("done", { outcome: "done", finishedAt: NOW }),
      assignment("failed", { status: "failed", outcome: "provider_error", finishedAt: NOW - 1 }),
      assignment("cancelled", { status: "cancelled", outcome: "stopped", finishedAt: NOW - 2 }),
      assignment("boundary", { finishedAt: NOW - 7 * 24 * 60 * 60 * 1000 }),
    ];
    const before = structuredClone(rows);
    const job = vi.fn(() => ({ scopes: ["root"], rows }));
    const settled = recentlySettledFor({ job }, "parent-chat", "parent", () => undefined, () => true, NOW);
    expect(job).toHaveBeenCalledExactlyOnceWith("parent-chat", NOW - 7 * 24 * 60 * 60 * 1000, "parent");
    expect(settled.map((row) => row.id)).toEqual(["done", "failed", "cancelled", "boundary"]);
    expect(settled[1]).toMatchObject({ status: "failed", outcome: "provider_error", botName: "helper" });
    expect(settled[2]).toMatchObject({ status: "cancelled", outcome: "stopped" });
    expect(rows).toEqual(before);
  });
});
