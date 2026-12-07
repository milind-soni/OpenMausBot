import { describe, expect, it } from "vitest";

import { departmentRoomShown } from "./DefaultGroupRow";
import type { Group } from "@/state/store";

const room = (over: Partial<Group> = {}): Group => ({ id: "g", threadId: "t", name: "Corporate", memberIds: ["a"], messages: [], defaultResponder: { kind: "auto" }, bulletin: "", unread: false, createdAt: 1, defaultKind: "department", section: "Corporate", ...over });

describe("a department's own group in the list", () => {
  it("stays out until it is used", () => {
    expect(departmentRoomShown(room(), "other")).toBe(false);
  });
  it("shows once it holds a message, is unread, is working, has a second thread, or is open", () => {
    expect(departmentRoomShown(room({ messages: [{ id: "m" }] as unknown as Group["messages"] }), null)).toBe(true);
    expect(departmentRoomShown(room({ unread: true }), null)).toBe(true);
    expect(departmentRoomShown(room({ working: true } as Partial<Group>), null)).toBe(true);
    expect(departmentRoomShown(room({ tasks: [{}, {}] as unknown as Group["tasks"] }), null)).toBe(true);
    expect(departmentRoomShown(room(), "g")).toBe(true);
  });
});
