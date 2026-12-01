// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Task } from "@/state/store";

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => dispatch }));

import { ArchiveThreadHeaderButton, headerArchivableThread } from "./ArchiveThreadHeaderButton";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task = (threadId: string, extra: Partial<Task> = {}): Task => ({ threadId, title: threadId, createdAt: 1, ...extra });
type HeaderBot = Pick<Bot, "id" | "threadId" | "mainThreadId" | "tasks" | "busy" | "switchingTo">;
const kiwi = (threadId: string, tasks: Task[] = [task("main"), task("side")], extra: Partial<HeaderBot> = {}): HeaderBot =>
  ({ id: "kiwi", threadId, mainThreadId: "main", tasks, ...extra });

let root: Root | null = null;
beforeEach(() => { dispatch.mockClear(); vi.spyOn(Date, "now").mockReturnValue(1234); });
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; vi.restoreAllMocks(); });

const draw = (bot: HeaderBot) => {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root!.render(createElement(ArchiveThreadHeaderButton, { bot })));
};
const button = () => document.querySelector<HTMLButtonElement>("[data-archive-thread]");

describe("Simple header Archive button", () => {
  it("is offered on a side thread but never on the main thread or an archived one", () => {
    expect(headerArchivableThread(kiwi("side"))?.threadId).toBe("side");
    expect(headerArchivableThread(kiwi("main"))).toBeUndefined();
    expect(headerArchivableThread(kiwi("side", [task("main"), task("side", { archivedAt: 5 })]))).toBeUndefined();
    draw(kiwi("main"));
    expect(button()).toBeNull();
  });

  it("is not offered when the bot has no known main thread to go back to", () => {
    expect(headerArchivableThread(kiwi("side", undefined, { mainThreadId: undefined }))).toBeUndefined();
    draw(kiwi("side", undefined, { mainThreadId: undefined }));
    expect(button()).toBeNull();
  });

  it("archives the open thread, goes back to the main thread, and Undo brings it back", () => {
    draw(kiwi("side"));
    expect(button()?.getAttribute("aria-label")).toBe("Archive");
    act(() => button()!.click());
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "updateTask", botId: "kiwi", threadId: "side", patch: { archivedAt: 1234 } },
      { type: "switchTask", botId: "kiwi", threadId: "main" },
    ]);
    draw(kiwi("main", [task("main"), task("side", { archivedAt: 1234 })]));
    expect(button()).toBeNull();
    const undo = [...document.querySelectorAll("button")].find((one) => one.textContent === "Undo");
    expect(document.body.textContent).toContain("Thread hidden");
    dispatch.mockClear();
    act(() => undo!.click());
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "updateTask", botId: "kiwi", threadId: "side", patch: { archivedAt: null } },
      { type: "switchTask", botId: "kiwi", threadId: "side" },
    ]);
  });

  it("can't archive a thread while the bot is working in it", () => {
    draw(kiwi("side", [task("main"), task("side", { busy: true })]));
    expect(button()?.disabled).toBe(true);
  });

  it("can't archive the open thread while the bot is busy there, even when the thread has no busy mark of its own", () => {
    draw(kiwi("side", undefined, { busy: true }));
    expect(button()?.disabled).toBe(true);
  });

  it("can't archive while a switch to another thread is still pending", () => {
    draw(kiwi("side", [task("main"), task("side"), task("next")], { switchingTo: "next" }));
    expect(button()?.disabled).toBe(true);
  });
});
