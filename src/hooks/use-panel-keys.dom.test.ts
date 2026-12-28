// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeInbox, currentInboxPanel, setInboxSupport } from "@/state/inbox";
import { initialState, StoreContext, type Action } from "@/state/store";
import { usePanelKeys } from "./use-panel-keys";

let container: HTMLDivElement, root: Root;
const uncover = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ rows: [] })));
  setInboxSupport("yes");
  uncover.mockClear();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); closeInbox(); setInboxSupport("unknown"); });
  container.remove(); vi.unstubAllGlobals();
});

function Host({ notifications }: { notifications: boolean }) {
  usePanelKeys({ notifications, uncover });
  return createElement("textarea", { "data-composer": "" });
}

async function show(notifications = true) {
  const dispatch = vi.fn<(action: Action) => void>();
  const value = { state: initialState, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  await act(async () => root.render(createElement(StoreContext.Provider, { value }, createElement(Host, { notifications }))));
  return dispatch;
}

async function press(key: "E" | "Y", init: KeyboardEventInit = {}, target: EventTarget = document.body) {
  const event = new KeyboardEvent("keydown", { key, code: `Key${key}`, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, ...init });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}

it("opens the Inbox and closes it again, from the composer too", async () => {
  await show();
  const opening = await press("E", {}, container.querySelector("[data-composer]")!);
  expect(opening.defaultPrevented).toBe(true);
  expect(currentInboxPanel().open).toBe(true);
  await press("E");
  expect(currentInboxPanel().open).toBe(false);
});

it("toggles notifications, from the composer too", async () => {
  const dispatch = await show();
  const event = await press("Y", {}, container.querySelector("[data-composer]")!);
  expect(event.defaultPrevented).toBe(true);
  expect(dispatch.mock.calls).toEqual([[{ type: "toggleNotifications" }]]);
  expect(uncover).toHaveBeenCalledTimes(1);
});

it("takes a held key's repeats without flickering the panel", async () => {
  const dispatch = await show();
  await press("E");
  const repeats = [await press("E", { repeat: true }), await press("Y", { repeat: true })];
  expect(repeats.every((event) => event.defaultPrevented)).toBe(true);
  expect(currentInboxPanel().open).toBe(true);
  expect(dispatch).not.toHaveBeenCalled();
});

it("leaves the key alone where the window has no such panel", async () => {
  const dispatch = await show(false);
  await act(async () => setInboxSupport("no"));
  const events = [await press("E"), await press("Y")];
  expect(events.some((event) => event.defaultPrevented)).toBe(false);
  expect(currentInboxPanel().open).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();
});

it("stays out of the way of an open modal, but closes an Inbox that is one", async () => {
  const dispatch = await show();
  const modal = document.createElement("div");
  modal.setAttribute("aria-modal", "true");
  container.append(modal);
  await press("E"); await press("Y");
  expect(currentInboxPanel().open).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();
  expect(uncover).not.toHaveBeenCalled();
  modal.remove();

  await press("E");
  modal.setAttribute("data-inbox-panel", "");
  container.append(modal);
  await press("Y");
  expect(dispatch).not.toHaveBeenCalled();
  await press("E");
  expect(currentInboxPanel().open).toBe(false);
});
