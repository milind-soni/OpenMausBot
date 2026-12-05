// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initialState, reducer, type Action, type AppState, type Bot, type Message } from "./state/store";

const text: Message = { id: "m1", role: "user", kind: "text", text: "hello", at: 1 };
const bot: Bot = {
  id: "pepper", threadId: "side", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [text], activeLeafId: "m1",
  modelSelection: { instanceId: "test", model: "m" },
};

let state: AppState;
vi.mock("./state/store", async (original) => ({
  ...await original<typeof import("./state/store")>(),
  StoreProvider: ({ children }: { children: import("react").ReactNode }) =>
    createElement(StoreContext.Provider, { value: store() }, children),
  useStore: () => store(),
}));
vi.mock("./lib/analytics", () => ({ initAnalytics: () => {}, track: () => {}, emailGateDone: () => true, analyticsEnabled: () => false }));
const { StoreContext } = await import("./state/store");
const { default: App } = await import("./App");

const dispatch = vi.fn((action: Action) => {
  if (["toggleShortcuts", "toggleAppSettings", "showChat", "showFiles"].includes(action.type)) state = reducer(state, action);
});
const store = () => ({ state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} });

let container: HTMLDivElement;
let root: Root;

function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  flushSync(() => target.dispatchEvent(event));
  return event;
}

const composer = () => container.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea')!;
const sidebarButton = () => container.querySelector<HTMLButtonElement>("[data-sidebar-root] button")!;
const rerender = () => flushSync(() => root.render(createElement(App)));

function leaveFocus(target: HTMLElement, key = "i", init: KeyboardEventInit = {}) {
  target.focus();
  expect(document.activeElement).toBe(target);
  expect(press(target, key, init).defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(target);
}

beforeEach(() => {
  dispatch.mockClear();
  localStorage.clear();
  state = { ...initialState, connected: true, hydrated: true, selectedId: bot.id, bots: [bot] };
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json" } })));
  (window as { ogb?: unknown }).ogb = { environments: { onOpenSettings: () => () => {}, state: async () => ({ environments: [] }) } };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  rerender();
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  delete (window as { ogb?: unknown }).ogb;
  vi.unstubAllGlobals();
});

it("returns to the same draft and selection from the sidebar after Escape", async () => {
  const textarea = composer();
  await vi.waitFor(() => expect(document.activeElement).toBe(textarea));
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "draft message");
  flushSync(() => textarea.dispatchEvent(new Event("input", { bubbles: true })));
  textarea.setSelectionRange(2, 5);
  press(textarea, "Escape");
  expect(document.activeElement).not.toBe(textarea);

  const sidebar = sidebarButton();
  sidebar.focus();
  expect(document.activeElement).toBe(sidebar);
  const event = press(sidebar, "i");

  expect(document.activeElement).toBe(textarea);
  expect(textarea.value).toBe("draft message");
  expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([2, 5]);
  expect(event.defaultPrevented).toBe(true);

  press(textarea, "Escape");
  expect(press(document.body, "?").defaultPrevented).toBe(true);
  rerender();
  await vi.waitFor(() => expect(container.querySelector("dialog[open]")).not.toBeNull());
  const sheet = container.querySelector("dialog[open]")!;
  const search = sheet.querySelector("input")!;
  leaveFocus(search);
  flushSync(() => sheet.querySelector<HTMLButtonElement>('[aria-label="Close keyboard shortcuts"]')!.click());
  rerender();
  await vi.waitFor(() => expect(container.querySelector("dialog[open]")).toBeNull());
  expect(press(document.body, "i").defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(textarea);
  expect(textarea.value).toBe("draft message");
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "draft message continued");
  flushSync(() => textarea.dispatchEvent(new Event("input", { bubbles: true })));
  rerender();
  expect(textarea.value).toBe("draft message continued");
});

it("returns from the Files view to the current chat, keeping its draft, and focuses the composer", async () => {
  const textarea = composer();
  await vi.waitFor(() => expect(document.activeElement).toBe(textarea));
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "files draft");
  flushSync(() => textarea.dispatchEvent(new Event("input", { bubbles: true })));
  press(textarea, "Escape");

  dispatch({ type: "showFiles" });
  rerender();
  expect(composer()).toBeNull();
  leaveFocus(sidebarButton(), "i", { shiftKey: true });
  expect(dispatch).not.toHaveBeenCalledWith({ type: "showChat" });

  expect(press(sidebarButton(), "i").defaultPrevented).toBe(true);
  expect(dispatch).toHaveBeenCalledWith({ type: "showChat" });
  rerender();
  await vi.waitFor(() => expect(document.activeElement).toBe(composer()));
  expect(state.selectedId).toBe(bot.id);
  expect(composer().value).toBe("files draft");
});

it("leaves editable fields and contenteditable descendants alone", () => {
  const input = document.createElement("input");
  const editor = document.createElement("div");
  const child = document.createElement("span");
  editor.contentEditable = "true";
  child.tabIndex = 0;
  editor.append(child);
  container.append(input, editor);
  leaveFocus(input);
  leaveFocus(child);
});

it.each([
  { repeat: true }, { isComposing: true }, { keyCode: 229 },
  { ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true },
])("ignores mismatching or reserved keydowns (%j)", (init) => {
  leaveFocus(sidebarButton(), "i", init);
});

it("yields to an open picker outside the key's path", () => {
  const picker = document.createElement("div");
  picker.setAttribute("role", "listbox");
  document.body.append(picker);
  try {
    leaveFocus(sidebarButton());
    picker.hidden = true;
    expect(press(sidebarButton(), "i").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(composer());
  } finally {
    picker.remove();
  }
});

it("ignores a consumed key and disabled, hidden or absent composers", () => {
  const sidebar = sidebarButton();
  sidebar.focus();
  sidebar.addEventListener("keydown", (event) => event.preventDefault(), { once: true });
  expect(press(sidebar, "i").defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(sidebar);

  const field = composer();
  vi.spyOn(field, "focus").mockImplementationOnce(() => {});
  leaveFocus(sidebar);
  field.disabled = true;
  leaveFocus(sidebar);
  field.disabled = false;
  field.closest("main")!.style.display = "none";
  leaveFocus(sidebar);

  state = { ...state, bots: [], selectedId: "" };
  rerender();
  expect(composer()).toBeNull();
  leaveFocus(sidebarButton());
});

it("focuses the fork composer only when the key comes from the thread panel", async () => {
  state = {
    ...state,
    bots: [{ ...bot, tasks: [{ threadId: "fork", title: "Fork", createdAt: 1 }] }],
    forkPanel: {
      kind: "bot", ownerId: bot.id, threadId: "fork", messages: [text], activeLeafId: text.id,
      loadId: "load", loading: false, loadFailed: false,
    },
  };
  rerender();
  const panel = await vi.waitFor(() => {
    const found = container.querySelector("[data-thread-panel]");
    expect(found).not.toBeNull();
    return found!;
  });
  const forkInput = panel.querySelector("textarea")!;
  expect(forkInput).not.toBeNull();
  const close = panel.querySelector("button")!;
  close.focus();
  expect(press(close, "i").defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(forkInput);
  forkInput.disabled = true;
  leaveFocus(close);

  const sidebar = sidebarButton();
  sidebar.focus();
  expect(press(sidebar, "i").defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(composer());
  expect(document.activeElement).not.toBe(forkInput);
});

async function openSettings() {
  await (await import("./components/lazy-screens")).SettingsModal.preload();
  dispatch({ type: "toggleAppSettings", open: true });
  rerender();
  const search = await vi.waitFor(() => {
    const input = document.querySelector<HTMLInputElement>("[data-settings-search]");
    expect(input).not.toBeNull();
    return input!;
  });
  typeIn(search, "focus chat input");
  const hit = document.querySelector<HTMLButtonElement>('[data-settings-hit="focus-composer-key"]')!;
  flushSync(() => hit.click());
  rerender();
  return vi.waitFor(() => {
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Focus chat input"]');
    expect(select).not.toBeNull();
    return select!;
  });
}

function typeIn(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
}

function closeSettings() {
  dispatch({ type: "toggleAppSettings", open: false });
  rerender();
}

function choose(select: HTMLSelectElement, key: string) {
  select.value = key;
  flushSync(() => select.dispatchEvent(new Event("change", { bubbles: true })));
  closeSettings();
}

async function openFilteredSheet() {
  dispatch({ type: "toggleShortcuts", open: true });
  rerender();
  const search = await vi.waitFor(() => {
    const input = container.querySelector<HTMLInputElement>("dialog[open] input");
    expect(input).not.toBeNull();
    return input!;
  });
  typeIn(search, "focus chat input");
  return search.closest("dialog")!;
}

function focusRowKeys(sheet: HTMLDialogElement) {
  const label = [...sheet.querySelectorAll("span")].find((span) => span.textContent === "Focus chat input");
  return [...label!.parentElement!.querySelectorAll("kbd")].map((key) => key.textContent);
}

it("applies the Settings choice, restores it on remount, and shows it in the searchable sheet", async () => {
  const initial = await openSettings();
  expect(initial.value).toBe("i");
  choose(initial, "shift-i");
  expect(localStorage.getItem("omb-focus-composer-key")).toBe("shift-i");
  leaveFocus(sidebarButton());
  expect(press(sidebarButton(), "I", { shiftKey: true }).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(composer());

  flushSync(() => root.unmount());
  root = createRoot(container);
  const remounted = await openSettings();
  expect(remounted.value).toBe("shift-i");

  closeSettings();
  expect(focusRowKeys(await openFilteredSheet())).toEqual(["Shift", "I"]);
  dispatch({ type: "toggleShortcuts", open: false });
  rerender();

  choose(await openSettings(), "off");
  leaveFocus(sidebarButton());
  leaveFocus(sidebarButton(), "I", { shiftKey: true });
  const sheet = await openFilteredSheet();
  expect(focusRowKeys(sheet)).toEqual(["Off"]);

  localStorage.setItem("omb-focus-composer-key", "i");
  flushSync(() => window.dispatchEvent(new StorageEvent("storage", {
    key: "omb-focus-composer-key", oldValue: "off", newValue: "i", storageArea: localStorage,
  })));
  expect(focusRowKeys(sheet)).toEqual(["i"]);
});
