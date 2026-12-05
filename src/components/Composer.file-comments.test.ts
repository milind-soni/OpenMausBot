// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";
import { addFileComment, addPointedChip, forgetPointedChips } from "@/lib/pointed-chips";
import type { FileComment } from "../../shared/file-comment";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots: [bot] }, dispatch: fixture.dispatch }) };
});
vi.mock("@/lib/analytics", () => ({ track: () => {} }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./CallView", () => ({ CallButton: () => null }));

import { Composer } from "./Composer";

const bot: Bot = {
  id: "comment-bot", threadId: "comment-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "claude", model: "fake" },
};
const draftId = `bot:${bot.id}:${bot.threadId}`;
const comment: FileComment = {
  kind: "file", threadId: bot.threadId, path: "/w/lake-survey.pdf", quote: "Tuesday was the busiest", before: "", after: "",
  anchor: { kind: "page", page: 1 }, note: "Say which hour was busiest.",
};

describe("a message with comments on files and no typed words", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    forgetPointedChips();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const render = () => flushSync(() => root.render(createElement(Composer, { bot })));
  const enter = () => flushSync(() => container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  const sentComments = () => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "send")
    .map((action) => ({ text: action.text, pointed: action.pointed }));

  it("sends on Enter, carrying each comment with the person's note", () => {
    addFileComment(bot.threadId, comment);
    render();
    enter();
    expect(sentComments()).toEqual([{ text: "", pointed: [{ ...comment }] }]);
    expect(container.querySelector("[data-file-comment-chip]")).toBeNull();
  });

  it("sends from the send button", () => {
    addFileComment(bot.threadId, comment);
    render();
    const button = container.querySelector<HTMLButtonElement>("[data-composer-send]");
    expect(button).not.toBeNull();
    flushSync(() => button!.click());
    expect(sentComments()).toEqual([{ text: "", pointed: [{ ...comment }] }]);
  });

  it("still needs words to go with parts of a page", () => {
    addPointedChip(bot.threadId, { appId: "m-page", rev: 0, tag: "button", role: "button", text: "Choose Pro", selector: "main > button", html: "<button>Choose Pro</button>", title: "Pricing" });
    render();
    expect(container.querySelector("[data-composer-send]")).toBeNull();
    enter();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
});
