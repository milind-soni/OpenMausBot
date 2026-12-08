// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardItem } from "../../../shared/board";
import type { Group, GroupTask } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), find: vi.fn(), api: vi.fn(async () => ({ item: {} })), team: false }));
vi.mock("@/state/api", async (original) => ({ ...(await original<typeof import("@/state/api")>()), api: fixture.api }));
vi.mock("@/lib/chat-find", async (original) => ({ ...(await original<typeof import("@/lib/chat-find")>()), requestChatFind: fixture.find }));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  return { ...real, useStore: () => ({ state: { ...real.initialState, config: { rooms: { turnTimeoutMinutes: 5 }, ...(fixture.team ? { team: { id: "acme", name: "Acme" } } : {}) } }, dispatch: fixture.dispatch }) };
});
vi.mock("@/state/store-ref", () => ({ useStoreRef: () => ({ dispatch: fixture.dispatch, state: () => ({}) }) }));

const { ThreadPanelHeading } = await import("./ThreadPanelHeading");

const task: GroupTask = { threadId: "side", title: "Logo files", createdAt: 2, turnTimeoutMinutes: 60 };
const group = { id: "room", name: "Launch room", threadId: "current", memberIds: [], messages: [], bulletin: "", unread: false, createdAt: 1,
  defaultResponder: { kind: "auto" }, tasks: [{ threadId: "current", title: "", createdAt: 1 }, task] } as unknown as Group;

let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; fixture.dispatch.mockClear(); fixture.find.mockClear(); fixture.api.mockClear(); });
const show = (work?: { kind: "needs" | "done" | "stopped" | "blocked"; label: string }, extra?: { workItem?: BoardItem; workDetail?: string }) => {
  root = createRoot(document.body.appendChild(document.createElement("header")));
  act(() => root!.render(createElement(ThreadPanelHeading, { group, task, messages: [], working: false, work, ...extra, onClose: vi.fn() })));
};
const open = () => {
  show();
  act(() => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
};
const menuItem = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("[data-thread-overlay] button")].find((button) => button.textContent?.trim() === label);

describe("the heading of a room thread beside its feed", () => {
  it("on a team, says who reads the thread only when its room's own header is not beside it", () => {
    fixture.team = true;
    try {
      for (const roomShown of [true, false]) {
        root = createRoot(document.body.appendChild(document.createElement("header")));
        act(() => root!.render(createElement(ThreadPanelHeading, { group, task, messages: [], working: false, onClose: vi.fn(), roomShown })));
        expect(document.querySelectorAll("[data-room-audience]").length, `room shown: ${roomShown}`).toBe(roomShown ? 0 : 1);
        act(() => root!.unmount());
        document.body.innerHTML = "";
      }
    } finally {
      fixture.team = false;
      root = null;
    }
  });

  it("says where its piece of work stands after the room's name, and nothing for a thread that is not one", () => {
    show({ kind: "needs", label: "Needs Mira" });
    expect(document.querySelector("header p")!.textContent).toBe("Launch room · Needs Mira");
    expect(document.querySelector("[data-thread-work]")?.getAttribute("data-thread-work")).toBe("needs");
    act(() => root!.unmount());
    show();
    expect(document.querySelector("header p")!.textContent).toBe("Launch room");
    expect(document.querySelector("[data-thread-work]")).toBeNull();
  });
});

describe("the menu of a room thread beside its feed", () => {
  it("finds in that thread, not the room's current one", () => {
    open();
    act(() => menuItem("Find in conversation")!.click());
    expect(fixture.find).toHaveBeenCalledWith("side");
  });

  it("sets that thread's time per turn, showing the one it has", () => {
    open();
    expect(menuItem("60 minutes")!.getAttribute("aria-pressed")).toBe("true");
    act(() => menuItem("120 minutes")!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "setConversationTurnLimit", groupId: "room", threadId: "side", minutes: 120, dm: false });
  });

  it("offers inline Try again for a stopped work item and menu actions for open work", async () => {
    const failedItem: BoardItem = {
      threadId: "side", groupId: "room", title: "Logo files", state: "failed", needs: [], labels: {}, attempts: 3,
      result: "Stopped after 3 tries", createdBy: { kind: "person", id: "p_me", name: "Me" }, createdAt: 1, updatedAt: 2,
    };
    show({ kind: "stopped", label: "Stopped" }, { workItem: failedItem, workDetail: "Stopped after 3 tries" });
    expect(document.querySelector("[data-thread-work]")?.getAttribute("title")).toBe("Stopped after 3 tries");
    const retry = document.querySelector<HTMLButtonElement>("[data-work-retry]")!;
    expect(retry.textContent).toBe("Try again");
    await act(async () => retry.click());
    expect(fixture.api).toHaveBeenCalledWith("/api/board/items/side", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ move: "reopen" }) }));

    act(() => root!.unmount());
    fixture.api.mockClear();
    const askedItem: BoardItem = { ...failedItem, state: "needs_person", question: { text: "Which color?", askedAt: 2 } };
    show({ kind: "needs", label: "Needs you" }, { workItem: askedItem, workDetail: "Which color?" });
    act(() => document.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(menuItem("Mark done")).toBeDefined();
    expect(menuItem("Hand back to a bot")).toBeDefined();
    expect(menuItem("Cancel work")).toBeDefined();
    await act(async () => menuItem("Hand back to a bot")!.click());
    expect(fixture.api).toHaveBeenCalledWith("/api/board/items/side", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ move: "release" }) }));
  });
});
