import { describe, expect, it } from "vitest";
import type { BoardItem } from "../../shared/board";
import { workStatus } from "./room-work";

const item = (extra: Partial<BoardItem>): BoardItem => ({
  threadId: "t1", groupId: "g1", title: "Draft the post", state: "ready", needs: [], labels: {}, attempts: 0,
  createdBy: { kind: "bot", id: "lead", name: "Lead" }, createdAt: 1, updatedAt: 1, ...extra,
});
const names: Record<string, string> = { writer: "Writer" };
const status = (extra: Partial<BoardItem>, viewer: string | null = "p_me") => workStatus(item(extra), viewer, (id) => names[id]);

describe("a work thread's one status", () => {
  it("separates ready work from dependencies and only names visible items", () => {
    expect(status({ state: "ready" })).toEqual({ kind: "next", label: "Up next" });
    expect(status({ state: "waiting", needs: ["t0"] })).toEqual({ kind: "next", label: "Waiting for earlier work" });
    const child = item({ state: "waiting", needs: ["t0"] });
    const first = item({ threadId: "t0", title: "Approve claims" });
    const items = new Map([[first.threadId, first]]);
    expect(workStatus(child, null, () => undefined, items)?.label).toBe("Waiting for Approve claims");
    first.state = "cancelled";
    expect(workStatus(child, null, () => undefined, items)).toEqual({ kind: "stopped", label: "Blocked by Approve claims" });
  });

  it("is a person's or a department's while it is theirs and no bot holds it", () => {
    expect(status({ state: "ready", forPerson: { key: "p_theo", name: "Theo" } })).toEqual({ kind: "needs", label: "Needs Theo", someoneElse: true });
    expect(status({ state: "waiting", needs: ["t0"], forPerson: { key: "p_me", name: "Me" } })).toEqual({ kind: "next", label: "Waiting for earlier work" });
    expect(status({ state: "ready", forDepartment: "Engineering" })).toEqual({ kind: "needs", label: "Needs Engineering", someoneElse: true });
    expect(status({ state: "working", forDepartment: "Engineering", holder: { botId: "writer", since: 1 } })).toEqual({ kind: "working", label: "Writer working" });
  });

  it("names the bot working on it", () => {
    expect(status({ state: "working", holder: { botId: "writer", since: 1 } })).toEqual({ kind: "working", label: "Writer working" });
    expect(status({ state: "working", holder: { botId: "gone", since: 1 } })).toEqual({ kind: "working", label: "In progress" });
  });

  it("needs you when you were asked, or nobody in particular was; else names whom it needs", () => {
    const asked = { text: "Which date?", askedAt: 1 };
    expect(status({ state: "needs_person", question: { ...asked, person: "p_me", name: "Me" } })).toEqual({ kind: "needs", label: "Needs you" });
    expect(status({ state: "needs_person", question: asked })).toEqual({ kind: "needs", label: "Needs you" });
    expect(status({ state: "needs_person", question: { ...asked, person: "p_mira", name: "Mira" } })).toEqual({ kind: "needs", label: "Needs Mira", someoneElse: true });
    expect(status({ state: "needs_person", question: { ...asked, person: "p_mira" } }), "an item asked before names were kept").toEqual({ kind: "needs", label: "Needs an answer", someoneElse: true });
    expect(status({ state: "needs_person", question: { ...asked, person: "p_me" } }, null), "before the viewer is known").toEqual({ kind: "needs", label: "Needs an answer", someoneElse: true });
  });

  it("is Done or Stopped once settled, and nothing once cancelled or with no item", () => {
    expect(status({ state: "done", result: "Posted." })).toEqual({ kind: "done", label: "Done" });
    expect(status({ state: "failed" })).toEqual({ kind: "stopped", label: "Stopped" });
    expect(status({ state: "cancelled" })).toBeNull();
    expect(workStatus(undefined, "p_me", () => undefined)).toBeNull();
  });
});
