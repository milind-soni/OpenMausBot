import { describe, expect, it } from "vitest";

import type { BoardItem } from "../../../shared/board";
import type { Group } from "@/state/store";
import { EVERYONE, workFacts, workLists, workPlace, workPlaces, type WorkWords } from "./work";

const DAY = 86_400_000, NOW = 1_800_000_000_000;
const item = (over: Partial<BoardItem> = {}): BoardItem => ({ threadId: "a", groupId: "g", title: "Send the pricing", state: "ready", needs: [], labels: {}, attempts: 0, createdAt: 1, updatedAt: 1,
  createdBy: { kind: "person", id: "olive", name: "Olive" }, forPerson: { key: "me", name: "Ada" }, handoff: { target: { kind: "person", key: "me", name: "Ada" }, review: true, phase: "assigned", deliveries: [] }, ...over });
const words = (you = "me", items: BoardItem[] = []): WorkWords => ({ you, bot: (id) => ({ scout: "Scout" })[id], items: new Map(items.map((one) => [one.threadId, one])), now: NOW });
const line = (one: BoardItem, said = words()) => workFacts(one, said).map((fact) => fact.text).join(" · ");
const review = item({ forPerson: { key: "olive", name: "Olive" }, handoff: { target: { kind: "person", key: "me", name: "Ada" }, review: true, phase: "review", deliveries: [{ by: "Ada", at: 1, text: "Here" }] } });

describe("the line under a piece of work", () => {
  it("says who has it, for the person it is for and for everyone else", () => {
    expect(line(item())).toBe("From Olive");
    expect(line(item({ createdBy: { kind: "person", id: "me", name: "Ada" } }))).toBe("You gave yourself this");
    expect(line(item(), words("bob"))).toMatch(/^Ada/);
    expect(line(review, words("olive"))).toBe("Ada asked for your approval");
    expect(line(review, words("bob"))).toBe("Waiting for Olive to approve");
    expect(line(item({ handoff: { ...item().handoff!, phase: "accepted" } })), "still theirs once they said yes").toBe("From Olive");
    expect(line(item({ handoff: { ...item().handoff!, phase: "returned", deliveries: [{ by: "Ada", at: 1, text: "Here", reviewer: "Olive", feedback: "Shorter" }] } }))).toBe("Olive asked for changes");
  });

  it("puts a title inside a sentence in quotation marks", () => {
    const first = item({ threadId: "demo", title: "Record the demo video" }), waits = item({ state: "waiting", needs: ["demo"], forPerson: undefined, handoff: undefined });
    expect(line(waits, words("bob", [first]))).toBe('Waiting for "Record the demo video"');
    expect(line(waits, words("bob", [{ ...first, state: "failed" }]))).toBe('Blocked by "Record the demo video"');
  });

  it("marks only work that is past its day and still open", () => {
    const due = (at: number, state: BoardItem["state"] = "ready") => workFacts(item({ state, handoff: { ...item().handoff!, dueAt: at } }), words()).filter((fact) => fact.late);
    expect(due(NOW - DAY)).toHaveLength(1);
    expect(due(NOW + DAY)).toHaveLength(0);
    expect(due(NOW - DAY, "done")).toHaveLength(0);
  });

  it("names nobody twice and says when nobody has it", () => {
    const held = line(item({ state: "working", forPerson: undefined, handoff: undefined, holder: { botId: "scout", since: 1 } }), words("bob"));
    expect(held.match(/Scout/g)).toHaveLength(1);
    expect(line(item({ forPerson: undefined, handoff: undefined }))).toBe("Unassigned");
  });
});

describe("the list", () => {
  it("puts what waits on the person first, folds what is finished, and leaves out chats they are not in", () => {
    const all = [item({ threadId: "mine" }), item({ threadId: "accepted", updatedAt: 0, handoff: { ...item().handoff!, phase: "accepted" } }), item({ threadId: "old", updatedAt: 2, forPerson: { key: "bob", name: "Bob" } }), item({ threadId: "new", updatedAt: 3, state: "working" }),
      item({ threadId: "failed", updatedAt: 1, state: "failed" }), item({ threadId: "done", state: "done" }), item({ threadId: "off", state: "cancelled" }), item({ threadId: "hidden", groupId: "other" })];
    const lists = workLists(all, "me", new Set(["g"]));
    expect(lists.mine.map((one) => one.threadId)).toEqual(["mine", "accepted"]);
    expect(lists.open.map((one) => one.threadId)).toEqual(["new", "old", "failed"]);
    expect(lists.finished.map((one) => one.threadId)).toEqual(["done", "off"]);
  });
});

describe("where new work goes", () => {
  const group = (id: string, defaultKind?: "team") => ({ id, defaultKind }) as unknown as Group;
  const goes = (groups: Group[], asked?: string, open: string | null = null, removed = false) => workPlace(groups, workPlaces(groups, removed), asked, open);
  it("is the chat it came from, else the open one, else Everyone", () => {
    const groups = [group("g"), group("all", "team")];
    expect(goes(groups, "g", "all")).toBe("g");
    expect(goes(groups, undefined, "g")).toBe("g");
    expect(goes(groups, undefined, "a-bot")).toBe("all");
    expect(goes([group("g")], undefined, "a-bot"), "Everyone nobody opened yet").toBe(EVERYONE);
    expect(goes([])).toBe(EVERYONE);
  });

  it("leaves out an Everyone the team deleted, and asks when nothing says which", () => {
    expect(workPlaces([group("g")], true)).toEqual(["g"]);
    expect(goes([group("g")], undefined, null, true)).toBe("g");
    expect(goes([group("g"), group("h")], undefined, null, true)).toBe("");
  });
});
