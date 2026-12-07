// @vitest-environment happy-dom
// A browser pick and its picture go in one message or neither does: a send that cannot carry the pick leaves both.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { getDraftAttachments, restoreComposerDraft } from "@/lib/drafts";
import { addBrowserPick, browserPicksFor, removeBrowserPick } from "@/lib/browser-picks";
import { newChatThreadId } from "@/state/new-chat";

const dispatch = vi.hoisted(() => vi.fn());
const ENGINE = "claude-browser-picks";
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [bot], instances: [{ instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { images: true } }] },
    dispatch,
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: () => {} }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./CallView", () => ({ CallButton: () => null }));

import { Composer } from "./Composer";

const bot: Bot = {
  id: "pick-bot", threadId: "pick-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, activeLeafId: "earlier",
  messages: [{ id: "earlier", role: "user", kind: "text", text: "Earlier", at: 1 }],
  modelSelection: { instanceId: ENGINE, model: "fake" },
  tasks: [{ threadId: "pick-thread", title: "A thread", createdAt: 1 }],
};
const draftId = `bot:${bot.id}:${bot.threadId}`;
const picture = { kind: "image" as const, id: "drawn", path: "/tmp/drawn.png", name: "drawn.png", size: 4, mime: "image/png" };

describe("a browser pick and its picture", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    addBrowserPick(bot.threadId, { kind: "browser", what: "drawing", pageUrl: "https://example.test/", title: "Example", viewport: { width: 800, height: 600 }, picture: picture.name });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    for (const pick of browserPicksFor(bot.threadId)) removeBrowserPick(bot.threadId, pick.id);
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    dispatch.mockClear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const sendWith = (text: string) => {
    restoreComposerDraft(draftId, { text, attachments: [picture] });
    flushSync(() => root.render(createElement(Composer, { bot })));
    flushSync(() => container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    return dispatch.mock.calls.map(([action]) => action).find((action) => action.type === "send");
  };

  it("go together in a chat send", () => {
    const sent = sendWith("fix this");
    expect(sent.text).toContain("drawn.png");
    expect(sent.pointed).toEqual([expect.objectContaining({ kind: "browser", picture: "drawn.png" })]);
    expect(browserPicksFor(bot.threadId)).toEqual([]);
    expect(getDraftAttachments(localStorage, draftId)).toEqual([]);
  });

  it("both stay in the message box when a goal, which carries no picks, is sent", () => {
    const sent = sendWith("/goal fix this");
    expect(sent).toEqual(expect.objectContaining({ mode: "goal", text: "fix this" }));
    expect(sent.pointed).toBeUndefined();
    expect(browserPicksFor(bot.threadId)).toHaveLength(1);
    expect(getDraftAttachments(localStorage, draftId)).toEqual([picture]);
  });

  it("both stay in this conversation's message box when /new starts another", () => {
    const sent = sendWith("/new fix this");
    expect(sent).toEqual(expect.objectContaining({ threadId: newChatThreadId(bot.id), text: "fix this" }));
    expect(sent.pointed).toBeUndefined();
    expect(browserPicksFor(bot.threadId)).toHaveLength(1);
    expect(getDraftAttachments(localStorage, draftId)).toEqual([picture]);
  });
});
