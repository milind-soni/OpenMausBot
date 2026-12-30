// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots: [bot] }, dispatch: fixture.dispatch }) };
});
vi.mock("@/lib/analytics", () => ({ track: () => {} }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./CallView", () => ({ CallButton: () => null }));

import { confirmSend, failedComposerSends, holdUnsentSend, rememberFailedComposerSend, restoreComposerDraft } from "@/lib/drafts";
import { Composer } from "./Composer";

const bot: Bot = {
  id: "unsent-bot", threadId: "unsent-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "claude", model: "fake" },
};
const draftId = `bot:${bot.id}:${bot.threadId}`;
const stored = () => (JSON.parse(localStorage.getItem("omb-unsent-sends") ?? "[]") as Array<{ sendId: string }>).map((send) => send.sendId);

describe("a message on its way", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    for (const failed of failedComposerSends(draftId)) confirmSend(failed.sendId);
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    localStorage.clear();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const render = (messages: Message[] = []) => flushSync(() => root.render(createElement(Composer, { bot: { ...bot, messages } })));
  const button = (name: string) => [...container.querySelectorAll("button")].find((one) => one.textContent === name);
  const waiting = { sendId: "send-1", text: "Book the train", requestText: "Book the train", threadId: bot.threadId };

  it("is saved when it is sent, and again when it is retried, under the same send identity", () => {
    restoreComposerDraft(draftId, { text: "Book the train", attachments: [] });
    render();
    flushSync(() => container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    const sent = fixture.dispatch.mock.calls[0]![0];
    expect(sent).toMatchObject({ type: "send", text: "Book the train" });
    expect(stored()).toEqual([sent.sendId]);
    confirmSend(sent.sendId);

    flushSync(() => { rememberFailedComposerSend(draftId, waiting); });
    flushSync(() => button("Retry")!.click());
    expect(fixture.dispatch.mock.lastCall![0]).toMatchObject({ type: "send", text: "Book the train", sendId: "send-1" });
    expect(button("Retry")).toBeUndefined();
    expect(stored()).toEqual(["send-1"]);
  });

  it("is no longer offered once the conversation shows the server has it", () => {
    holdUnsentSend(draftId, waiting);
    rememberFailedComposerSend(draftId, waiting);
    render();
    expect(button("Retry")).toBeDefined();
    render([{ id: "accepted", role: "user", kind: "text", text: "Book the train", at: 1, parentId: null, sendId: "send-1" }]);
    expect(button("Retry")).toBeUndefined();
    expect(stored()).toEqual([]);
  });
});
