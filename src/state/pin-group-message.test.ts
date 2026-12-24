import { expect, it } from "vitest";
import { initialState, reducer, type AppState, type Group } from "./store";

const room = {
  id: "room", threadId: "active", pinnedMessageId: undefined,
  tasks: [{ threadId: "active", title: "Active", createdAt: 1 }, { threadId: "side", title: "Side", createdAt: 2 }],
} as unknown as Group;
const start = (): AppState => ({ ...initialState, groups: [room] }) as unknown as AppState;
const task = (state: AppState, threadId: string) => state.groups[0]!.tasks!.find((one) => one.threadId === threadId);

it("pins a message on the room thread named, keeping the room's open thread pin separate", () => {
  const activePinned = reducer(start(), { type: "pinGroupMessage", groupId: "room", threadId: "active", messageId: "m-active" });
  expect(task(activePinned, "active")?.pinnedMessageId).toBe("m-active");
  expect(activePinned.groups[0]!.pinnedMessageId).toBe("m-active");

  const sidePinned = reducer(activePinned, { type: "pinGroupMessage", groupId: "room", threadId: "side", messageId: "m-side" });
  expect(task(sidePinned, "side")?.pinnedMessageId).toBe("m-side");
  expect(task(sidePinned, "active")?.pinnedMessageId).toBe("m-active");
  expect(sidePinned.groups[0]!.pinnedMessageId).toBe("m-active");

  const cleared = reducer(sidePinned, { type: "pinGroupMessage", groupId: "room", threadId: "active", messageId: "" });
  expect(task(cleared, "active")?.pinnedMessageId).toBeUndefined();
  expect(cleared.groups[0]!.pinnedMessageId).toBeUndefined();
  expect(task(cleared, "side")?.pinnedMessageId).toBe("m-side");
});

it("keeps a direct message's pinned message on the room itself", () => {
  const dm = { id: "dm", threadId: "chat", dm: true, pinnedMessageId: undefined } as unknown as Group;
  const state = { ...initialState, groups: [dm] } as unknown as AppState;
  const pinned = reducer(state, { type: "pinGroupMessage", groupId: "dm", threadId: "chat", messageId: "m1" });
  expect(pinned.groups[0]!.pinnedMessageId).toBe("m1");
  const cleared = reducer(pinned, { type: "pinGroupMessage", groupId: "dm", threadId: "chat", messageId: "" });
  expect(cleared.groups[0]!.pinnedMessageId).toBeUndefined();
});
