// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ARM_MS, closeEdges, LEAVE_MS, readEdgePull } from "@/lib/edge-pull";
import { initialState, StoreContext, type Action } from "@/state/store";

import { EdgePull, KeepOpen } from "./EdgePull";

let container: HTMLDivElement, root: Root, dispatch: ReturnType<typeof vi.fn<(action: Action) => void>>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  closeEdges();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  dispatch = vi.fn<(action: Action) => void>();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove(); document.body.innerHTML = "";
  closeEdges(); vi.useRealTimers(); vi.unstubAllGlobals();
});

async function show(props: { botPanel?: boolean; top?: boolean; canOpenBotPanel?: boolean; captionRoom?: number; captionLeft?: number } = {}) {
  const value = { state: initialState, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  await act(async () => root.render(createElement(StoreContext.Provider, { value },
    createElement("aside", { "data-sidebar-root": "" }, createElement(KeepOpen, { edge: "left" })),
    createElement("main", { id: "chat" }),
    createElement(EdgePull, { top: props.top ?? true, botPanel: props.botPanel ?? false, canOpenBotPanel: props.canOpenBotPanel ?? true, captionRoom: props.captionRoom, captionLeft: props.captionLeft }))));
}
const zone = (edge: string) => container.querySelector<HTMLElement>(`[data-edge-zone="${edge}"]`)!;
const line = (edge: string) => container.querySelector<HTMLElement>(`[data-edge-line="${edge}"]`)!;
const rest = async (edge: string) => { await act(async () => { zone(edge).dispatchEvent(new PointerEvent("pointerover", { bubbles: true })); zone(edge).dispatchEvent(new PointerEvent("pointerenter")); }); };
const wait = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); };
const moveOnto = async (target: Element) => { await act(async () => { target.dispatchEvent(new PointerEvent("pointermove", { bubbles: true })); }); };
const press = async (init: KeyboardEventInit) => { await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { cancelable: true, ...init })); }); };

it("the cursor resting on the left edge shows a faint line, then pulls the sidebar in; it goes a moment after the cursor leaves it", async () => {
  await show();
  await rest("left");
  expect(line("left").className).toContain("opacity-100");
  await wait(ARM_MS);
  expect(readEdgePull().open.left).toBe(true);
  expect(zone("left").className, "the open panel takes the cursor, not its edge").toContain("pointer-events-none");
  await moveOnto(container.querySelector("[data-sidebar-root]")!);
  await wait(LEAVE_MS);
  expect(readEdgePull().open.left, "on the sidebar it stays").toBe(true);
  await moveOnto(container.querySelector("#chat")!);
  await wait(LEAVE_MS);
  expect(readEdgePull().open.left).toBe(false);
});

it("a cursor coming onto an edge with a button held, dragging a scrollbar or a selection, pulls nothing in", async () => {
  await show();
  await act(async () => {
    zone("left").dispatchEvent(new PointerEvent("pointerover", { bubbles: true, buttons: 1 }));
    zone("left").dispatchEvent(new PointerEvent("pointerenter", { buttons: 1 }));
    zone("left").dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 1 }));
  });
  await wait(ARM_MS * 2);
  expect(readEdgePull().open.left).toBe(false);
  expect(line("left").className).toContain("opacity-0");
  await act(async () => { zone("left").dispatchEvent(new PointerEvent("pointermove", { bubbles: true, buttons: 0 })); });
  await wait(ARM_MS);
  expect(readEdgePull().open.left, "let go and resting, it comes in").toBe(true);
});

it.each(["metaKey", "ctrlKey"])("ignores %s + period while the panel is unavailable without pinning a future chat", async (modifier) => {
  await show({ canOpenBotPanel: false });
  await press({ key: ".", [modifier]: true });
  await show({ canOpenBotPanel: true });
  await moveOnto(container.querySelector("#chat")!);
  await wait(ARM_MS);
  expect(zone("right")).toBeNull();
  expect(line("right")).toBeNull();
  expect(readEdgePull().pinned.right).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();
  await press({ key: ".", [modifier]: true });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "toggleSettings", open: true });
});

it("leaves the right edge clear for chat controls and keeps the bot panel shortcut", async () => {
  await show();
  expect(zone("right")).toBeNull();
  await press({ key: ".", metaKey: true });
  expect(dispatch).toHaveBeenLastCalledWith({ type: "toggleSettings", open: true });
  expect(readEdgePull().pinned.right, "⌘. keeps the bot panel open").toBe(true);
  await show({ botPanel: true });
  await show({ botPanel: false });
  expect(readEdgePull().pinned.right, "its X closed it").toBe(false);
});

it("Keep open is a pin named in its label; Esc lets a pulled panel go and keeps a docked one", async () => {
  await show();
  const toggle = container.querySelector<HTMLButtonElement>('[data-keep-open="left"]')!;
  expect(toggle.getAttribute("aria-label")).toBe("Keep the sidebar open");
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  await rest("top");
  await wait(ARM_MS);
  expect(readEdgePull().open.top).toBe(true);
  await press({ key: "Escape" });
  expect(readEdgePull()).toMatchObject({ open: { top: false, left: false, right: false }, pinned: { top: false, left: true, right: false } });
  expect(toggle.getAttribute("aria-pressed"), "Esc never undocks the sidebar").toBe("true");
});

it("in full screen the cursor leaving through the top of the screen, into macOS's menu bar, brings the top bar down", async () => {
  await show();
  const leave = async (clientY: number) => { await act(async () => { document.documentElement.dispatchEvent(new MouseEvent("mouseleave", { clientY })); }); };
  await leave(0);
  expect(readEdgePull().open.top, "in a window the strip is there to push on; leaving the window is not a push").toBe(false);
  document.documentElement.setAttribute("data-window-fullscreen", "");
  try {
    await leave(400);
    expect(readEdgePull().open.top, "leaving by a side is not the top").toBe(false);
    await leave(0);
    expect(readEdgePull().open.top).toBe(true);
  } finally { document.documentElement.removeAttribute("data-window-fullscreen"); }
});

it("keeps the top edge zone clear of both left and right caption button groups", async () => {
  await show({ top: true, captionLeft: 40, captionRoom: 70 });
  const topZone = zone("top");
  expect(topZone.style.left).toBe("40px");
  expect(topZone.style.right).toBe("70px");
});

it("without the top edge there is no top zone, and leaving full screen through the top brings nothing down", async () => {
  await show({ top: false });
  expect(container.querySelector('[data-edge-zone="top"]'), "the title bar's tabs keep the whole strip").toBeNull();
  document.documentElement.setAttribute("data-window-fullscreen", "");
  try {
    await act(async () => { document.documentElement.dispatchEvent(new MouseEvent("mouseleave", { clientY: 0 })); });
    expect(readEdgePull().open.top).toBe(false);
  } finally { document.documentElement.removeAttribute("data-window-fullscreen"); }
});
