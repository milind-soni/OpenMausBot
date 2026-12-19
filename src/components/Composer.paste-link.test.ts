// @vitest-environment happy-dom
// A web address pasted over selected words links those words, as Slack does; every other paste stays as it was.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [bot], instances: [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: true },
    }] },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("@/lib/attach-notice", () => ({ intakeFilesWithNotice: () => new Promise(() => {}) }));

import { Composer } from "./Composer";

const bot: Bot = {
  id: "link-bot", threadId: "link-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const draftId = `bot:${bot.id}:${bot.threadId}`;
const DRAFT = "Read the project brief today";
const BRIEF = [DRAFT.indexOf("project brief"), DRAFT.indexOf("project brief") + "project brief".length] as const;
const LINKED = "Read the [project brief](https://example.com/brief) today";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  restoreComposerDraft(draftId, { text: "", attachments: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(Composer, { bot })));
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  restoreComposerDraft(draftId, { text: "", attachments: [] });
  Reflect.deleteProperty(document, "execCommand");
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const input = () => container.querySelector("textarea")!;
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function draft(text: string, start: number, end: number) {
  flushSync(() => restoreComposerDraft(draftId, { text, attachments: [] }));
  input().focus();
  input().setSelectionRange(start, end);
}

function paste(text: string, files: File[] = []) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { files, items: [], types: ["text/plain"], getData: (type: string) => (type === "text/plain" ? text : "") },
  });
  flushSync(() => input().dispatchEvent(event));
  return event;
}

function editCommand(accepts: boolean) {
  const command = vi.fn((name: string, _ui: boolean, inserted: string) => {
    if (!accepts || name !== "insertText") return false;
    const area = input();
    const next = area.value.slice(0, area.selectionStart) + inserted + area.value.slice(area.selectionEnd);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, next);
    area.setSelectionRange(next.length, next.length);
    flushSync(() => area.dispatchEvent(new Event("input", { bubbles: true })));
    return true;
  });
  Object.defineProperty(document, "execCommand", { configurable: true, value: command });
  return command;
}

function send() {
  flushSync(() => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
}
const sent = () => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "send");

describe("pasting a web address over selected text", () => {
  it("links the selection through the browser's own edit, so Undo takes it back, and sends the link", () => {
    const command = editCommand(true);
    draft(DRAFT, ...BRIEF);
    const event = paste("https://example.com/brief");
    expect(event.defaultPrevented).toBe(true);
    expect(command).toHaveBeenCalledWith("insertText", false, "[project brief](https://example.com/brief)");
    expect(input().value).toBe(LINKED);
    send();
    expect(sent()).toEqual([expect.objectContaining({ type: "send", botId: bot.id, text: LINKED })]);
  });

  it("writes the link itself and puts the caret after it where the edit command is refused", async () => {
    editCommand(false);
    draft(DRAFT, ...BRIEF);
    const event = paste("  https://example.com/brief\n");
    expect(event.defaultPrevented).toBe(true);
    expect(input().value).toBe(LINKED);
    await nextFrame();
    const after = LINKED.indexOf(")") + 1;
    expect([input().selectionStart, input().selectionEnd]).toEqual([after, after]);
    send();
    expect(sent()).toEqual([expect.objectContaining({ type: "send", text: LINKED })]);
  });

  it.each([
    ["no selection", "https://example.com/brief", [DRAFT.length, DRAFT.length]],
    ["text around the address", "see https://example.com/brief", BRIEF],
    ["two addresses", "https://a.example https://b.example", BRIEF],
    ["a javascript: address", "javascript:alert(1)", BRIEF],
    ["plain words", "the new brief", BRIEF],
  ] as const)("leaves the browser's own paste for %s", (_case, clipboard, [start, end]) => {
    const command = editCommand(true);
    draft(DRAFT, start, end);
    const event = paste(clipboard);
    expect(event.defaultPrevented).toBe(false);
    expect(command).not.toHaveBeenCalled();
    expect(input().value).toBe(DRAFT);
  });

  it("still attaches a pasted file instead of linking the selection", () => {
    const command = editCommand(true);
    draft(DRAFT, ...BRIEF);
    const event = paste("https://example.com/brief", [new File(["notes"], "notes.txt", { type: "text/plain" })]);
    expect(event.defaultPrevented).toBe(true);
    expect(command).not.toHaveBeenCalled();
    expect(input().value).toBe(DRAFT);
  });
});
