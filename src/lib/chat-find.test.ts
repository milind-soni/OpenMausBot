// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requestChatFind, useChatFindOpen, useChatFindRequests, useChatFindShortcut } from "./chat-find";

let root: Root;
let container: HTMLDivElement;
const seen: Record<string, boolean> = {};

function Chat({ threadId }: { threadId: string }) {
  const [open, setOpen] = useState(false);
  useChatFindRequests(threadId, open, setOpen);
  return createElement("span", { "data-find": open ? "open" : "closed" });
}
function Menu({ threadId }: { threadId: string }) {
  seen[threadId] = useChatFindOpen(threadId);
  return null;
}
function ShortcutChat({ panel, panelOpen }: { panel: boolean; panelOpen: boolean }) {
  const [open, setOpen] = useState(false);
  useChatFindShortcut(panel, panelOpen, setOpen);
  return createElement("span", { "data-panel": panel ? "fork" : "main", "data-open": open ? "yes" : "no" });
}
const bar = () => container.querySelector("[data-find]")?.getAttribute("data-find");
const render = (threadId: string) => flushSync(() => root.render([
  createElement(Chat, { key: "chat", threadId }),
  createElement(Menu, { key: "menu", threadId }),
  createElement(Menu, { key: "other", threadId: "elsewhere" }),
]));

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

describe("the chat find bar, opened from a menu outside the chat", () => {
  it("toggles the bar of the chat on that thread and tells menus it is open", () => {
    render("t1");
    expect(bar()).toBe("closed");
    flushSync(() => requestChatFind("t1"));
    expect(bar()).toBe("open");
    expect(seen).toMatchObject({ t1: true, elsewhere: false });
    flushSync(() => requestChatFind("t1"));
    expect(bar()).toBe("closed");
    expect(seen.t1).toBe(false);
  });

  it("ignores a request for another thread", () => {
    render("t1");
    flushSync(() => requestChatFind("t2"));
    expect(bar()).toBe("closed");
  });

  it("follows the chat to its new thread, and forgets the bar once the chat is gone", () => {
    render("t1");
    render("t2");
    flushSync(() => requestChatFind("t2"));
    expect(bar()).toBe("open");
    expect(seen.t2).toBe(true);
    flushSync(() => root.render(createElement(Menu, { threadId: "t2" })));
    expect(seen.t2).toBe(false);
  });
});

it("routes Cmd+F to the fork when its panel is open", () => {
  flushSync(() => root.render([
    createElement(ShortcutChat, { key: "main", panel: false, panelOpen: true }),
    createElement(ShortcutChat, { key: "fork", panel: true, panelOpen: true }),
  ]));
  flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true })));
  expect(container.querySelector('[data-panel="main"]')?.getAttribute("data-open")).toBe("no");
  expect(container.querySelector('[data-panel="fork"]')?.getAttribute("data-open")).toBe("yes");
});

describe("useChatFindShortcut guards", () => {
  it("ignores Cmd+F while an aria-modal dialog is open and leaves the event uncancelled", () => {
    flushSync(() => root.render(createElement(ShortcutChat, { panel: false, panelOpen: false })));
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    try {
      const event = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
      flushSync(() => window.dispatchEvent(event));
      expect(container.querySelector('[data-panel="main"]')?.getAttribute("data-open")).toBe("no");
      expect(event.defaultPrevented).toBe(false);
    } finally {
      dialog.remove();
    }
  });

  it("ignores Ctrl+F while an open <dialog> element is shown", () => {
    flushSync(() => root.render(createElement(ShortcutChat, { panel: false, panelOpen: false })));
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    try {
      const event = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true });
      flushSync(() => window.dispatchEvent(event));
      expect(container.querySelector('[data-panel="main"]')?.getAttribute("data-open")).toBe("no");
      expect(event.defaultPrevented).toBe(false);
    } finally {
      dialog.remove();
    }
  });

  it("ignores Cmd+F when already handled earlier in the bubble path", () => {
    flushSync(() => root.render(createElement(ShortcutChat, { panel: false, panelOpen: false })));
    const event = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
    event.preventDefault();
    flushSync(() => window.dispatchEvent(event));
    expect(container.querySelector('[data-panel="main"]')?.getAttribute("data-open")).toBe("no");
  });

  it("ignores Shift or Alt combinations like Cmd+Shift+F and Cmd+Alt+F", () => {
    flushSync(() => root.render(createElement(ShortcutChat, { panel: false, panelOpen: false })));
    const shiftEvent = new KeyboardEvent("keydown", { key: "f", metaKey: true, shiftKey: true, cancelable: true });
    const altEvent = new KeyboardEvent("keydown", { key: "f", metaKey: true, altKey: true, cancelable: true });
    flushSync(() => {
      window.dispatchEvent(shiftEvent);
      window.dispatchEvent(altEvent);
    });
    expect(container.querySelector('[data-panel="main"]')?.getAttribute("data-open")).toBe("no");
    expect(shiftEvent.defaultPrevented).toBe(false);
    expect(altEvent.defaultPrevented).toBe(false);
  });

  it("still opens when only a non-modal side panel dialog is present", () => {
    flushSync(() => root.render(createElement(ShortcutChat, { panel: false, panelOpen: false })));
    const panel = document.createElement("aside");
    panel.setAttribute("role", "dialog");
    document.body.append(panel);
    try {
      const event = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
      flushSync(() => window.dispatchEvent(event));
      expect(container.querySelector('[data-panel="main"]')?.getAttribute("data-open")).toBe("yes");
      expect(event.defaultPrevented).toBe(true);
    } finally {
      panel.remove();
    }
  });
});
