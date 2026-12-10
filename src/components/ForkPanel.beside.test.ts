// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn() }));
vi.mock("@/state/store", () => ({ useStore: () => store, currentTaskBot: (bot: object) => bot }));
vi.mock("@/lib/default-bot", () => ({ useViewerEmail: () => null }));
vi.mock("./room-feed/use-room-feed", () => ({ useRoomFeedHere: () => true }));
vi.mock("./ChatView", () => ({ ChatView: () => createElement("div", { "data-tour": "composer" }, createElement("textarea")) }));
vi.mock("./GroupView", () => ({ GroupView: () => createElement("div", { "data-tour": "composer" }, createElement("textarea")) }));

import { ForkPanel } from "./ForkPanel";

it("names the conversation opened beside the chat, and hands the cursor back to the chat when it closes", () => {
  const chat = document.createElement("div");
  chat.innerHTML = '<div data-tour="composer"><textarea></textarea></div>';
  const container = document.createElement("div");
  document.body.append(chat, container);
  const root = createRoot(container);
  store.state = {
    forkPanel: { kind: "bot", ownerId: "bot", threadId: "other", messages: [], activeLeafId: null, loading: false, loadFailed: false, loadId: "load", beside: true },
    bots: [{ id: "bot", name: "Bot", tasks: [{ threadId: "other", title: "Quarter numbers" }] }],
    groups: [],
  };
  try {
    flushSync(() => root.render(createElement(ForkPanel)));
    expect(container.querySelector("h2")?.textContent).toBe("Quarter numbers");
    expect(container.querySelector("p")?.textContent).toBe("Bot");
    container.querySelector<HTMLButtonElement>("aside header button")!.click();
    expect(store.dispatch).toHaveBeenCalledWith({ type: "closeForkPanel" });
    expect(document.activeElement).toBe(chat.querySelector("textarea"));
  } finally {
    flushSync(() => root.unmount());
    chat.remove();
    container.remove();
  }
});

it("leaves the cursor where it is when a fork's panel closes", () => {
  const input = document.createElement("input");
  const container = document.createElement("div");
  document.body.append(input, container);
  const root = createRoot(container);
  store.state = {
    forkPanel: { kind: "bot", ownerId: "bot", threadId: "fork", messages: [], activeLeafId: null, loading: false, loadFailed: false, loadId: "load" },
    bots: [{ id: "bot", name: "Bot", tasks: [{ threadId: "fork", title: "Fork", origin: { messageId: "m" } }] }],
    groups: [],
  };
  try {
    input.focus();
    flushSync(() => root.render(createElement(ForkPanel)));
    container.querySelector<HTMLButtonElement>("aside header button")!.click();
    expect(store.dispatch).toHaveBeenCalledWith({ type: "closeForkPanel" });
    expect(document.activeElement).toBe(input);
  } finally {
    flushSync(() => root.unmount());
    input.remove();
    container.remove();
  }
});

it("preserves beside when retrying a failed beside panel", () => {
  store.dispatch.mockClear();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  store.state = {
    forkPanel: { kind: "bot", ownerId: "bot", threadId: "other", messages: [], activeLeafId: null, loading: false, loadFailed: true, loadId: "load", focusComposer: true, beside: true },
    bots: [{ id: "bot", name: "Bot", tasks: [{ threadId: "other", title: "Quarter numbers" }] }],
    groups: [],
  };
  try {
    flushSync(() => root.render(createElement(ForkPanel)));
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
    expect(retry).toBeTruthy();
    retry!.click();
    expect(store.dispatch).toHaveBeenCalledWith({
      type: "openForkPanel", kind: "bot", ownerId: "bot", threadId: "other", focusComposer: true, beside: true,
    });
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});
