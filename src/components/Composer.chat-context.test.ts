// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { isDraftAttachmentPending, getDraftAttachments, restoreComposerDraft } from "@/lib/drafts";

const dispatch = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({ bots: [] as Bot[] }));
const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: state.bots, instances: [{ instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: {} }] },
    dispatch,
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/use-slash-skills", () => ({ useSlashSkills: () => [] }));
vi.mock("./CallView", () => ({ CallButton: () => null }));

import { Composer } from "./Composer";

const bot: Bot = {
  id: "ctx-bot", threadId: "here", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: ENGINE, model: "fake" },
  tasks: [
    { threadId: "here", title: "Writing now", createdAt: 1, updatedAt: 30 },
    { threadId: "pricing", title: "Pricing plan", createdAt: 1, updatedAt: 20 },
    { threadId: "launch", title: "Launch notes", createdAt: 1, updatedAt: 10 },
  ],
};
const draftId = `bot:${bot.id}:${bot.threadId}`;
const page = {
  activeLeafId: null,
  messages: [
    { id: "m1", role: "user", kind: "text", text: "What should we charge?", at: 1 },
    { id: "m2", role: "bot", kind: "text", text: "Start at $10 a month.", at: 2 },
  ],
};

describe("/chat in the composer", () => {
  let root: Root;
  let container: HTMLDivElement;
  let fetch: ReturnType<typeof vi.fn>;

  function render(current: Bot = bot) {
    state.bots = [current];
    flushSync(() => root.render(createElement(Composer, { bot: current })));
  }

  beforeEach(() => {
    dispatch.mockClear();
    fetch = vi.fn(async (url: string) => String(url).includes("/api/threads/pricing/messages") ? Response.json(page) : Response.json({}));
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    render();
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function fill(text: string, caret = text.length) {
    flushSync(() => restoreComposerDraft(draftId, { text, attachments: getDraftAttachments(localStorage, draftId) }));
    const input = container.querySelector("textarea")!;
    input.setSelectionRange(caret, caret);
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keyup", { key: "/", bubbles: true })));
    return input;
  }
  const options = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
  const labels = () => options().map((option) => option.querySelector(".truncate")?.textContent);
  const press = (input: HTMLTextAreaElement, key: string) => flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
  const settle = () => vi.waitFor(() => expect(container.querySelector("[data-chat-context]")).not.toBeNull());

  it("offers /chat in the / menu, and picking it lists the other chats, newest first", () => {
    const input = fill("/chat");
    expect(labels()[0]).toBe("/chat");
    expect(options()[0]!.textContent).toContain("Add another chat as context");
    press(input, "Enter");
    expect(input.value).toBe("/chat ");
    fill("/chat ");
    expect(container.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Chats to add as context");
    expect(labels()).toEqual(["Pricing plan", "Launch notes"]);
  });

  it("attaches the picked chat as a chip and takes /chat out of the message", async () => {
    const input = fill("Compare with /chat pri");
    expect(labels()).toEqual(["Pricing plan"]);
    press(input, "Enter");
    expect(input.value).toBe("Compare with ");
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/api/threads/pricing/messages?limit=40"), expect.anything());
    await settle();
    const chip = container.querySelector("[data-chat-context='pricing']")!;
    expect(chip.textContent).toContain("Pricing plan");
    expect(chip.textContent).toContain("2 messages");
    expect(container.querySelector('[aria-label="Remove chat Pricing plan"]')).not.toBeNull();
    const [attachment] = getDraftAttachments(localStorage, draftId);
    expect(attachment).toMatchObject({ kind: "paste", chat: { threadId: "pricing", title: "Pricing plan", ownerName: "Atlas", messages: 2 } });
  });

  it("releases the draft and allows a retry when the chat read times out", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const input = fill("Keep this /chat pricing");
    fetch.mockImplementationOnce((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    press(input, "Enter");
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(isDraftAttachmentPending(draftId)).toBe(true);
    press(input, "Enter");
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "send" }));

    deadline.abort(new DOMException("Timed out", "TimeoutError"));
    await vi.waitFor(() => expect(isDraftAttachmentPending(draftId)).toBe(false));
    expect(input.value).toBe("Keep this ");
    expect(getDraftAttachments(localStorage, draftId)).toHaveLength(0);
    timeout.mockRestore();
    press(fill("Keep this /chat pricing"), "Enter");
    await settle();
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", text: expect.stringContaining("Keep this") }));
  });

  it("sends the snapshot with the next message", async () => {
    const input = fill("/chat ");
    press(input, "Enter");
    await settle();
    fill("What did we decide?");
    press(input, "Enter");
    const send = dispatch.mock.calls.map(([action]) => action).find((action) => action.type === "send");
    expect(send.text).toContain("What did we decide?");
    expect(send.text).toContain('<pasted-text index="1">\nContext from another chat, "Pricing plan" with Atlas.');
    expect(send.text).toContain("User: What should we charge?\n\nAtlas: Start at $10 a month.");
  });

  it("refuses a /btw question while a chat is attached, and keeps the chat for the next message", async () => {
    const input = fill("/chat ");
    press(input, "Enter");
    await settle();
    fill("/btw Summarize");
    press(input, "Enter");
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "A side question can't take a chat. Remove the chat, or send a normal message." });
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("/api/side-question"), expect.anything());
    expect(input.value).toBe("/btw Summarize");
    expect(container.querySelector("[data-chat-context='pricing']")).not.toBeNull();
  });

  it("does not attach the same chat twice", async () => {
    let input = fill("/chat pricing");
    press(input, "Enter");
    await settle();
    input = fill("/chat pricing");
    press(input, "Enter");
    expect(fetch.mock.calls.filter(([url]) => String(url).includes("/api/threads/pricing/messages"))).toHaveLength(1);
    expect(getDraftAttachments(localStorage, draftId)).toHaveLength(1);
  });

  it("closes the picker on Escape and leaves the text", () => {
    const input = fill("/chat la");
    press(input, "Escape");
    expect(options()).toEqual([]);
    expect(input.value).toBe("/chat la");
  });

  it("says when no chat matches, and Enter then sends nothing", () => {
    const input = fill("/chat zzz");
    expect(document.body.querySelector("[data-chat-context-menu]")?.textContent).toContain("No chats match");
    press(input, "Enter");
    expect(input.value).toBe("/chat zzz");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(["New thread", ""])("uses the displayed title for the remove button when the saved title is %j", async (title) => {
    render({ ...bot, tasks: bot.tasks!.map((task) => task.threadId === "pricing" ? { ...task, title } : task) });
    press(fill("/chat "), "Enter");
    await settle();
    expect(container.querySelector("[data-chat-context]")?.textContent).toContain("Untitled chat");
    expect(container.querySelector('[aria-label="Remove chat Untitled chat"]')).not.toBeNull();
  });

  it("reports an empty chat instead of attaching it", async () => {
    fetch.mockImplementation(async () => Response.json({ activeLeafId: null, messages: [] }));
    const input = fill("/chat ");
    press(input, "Enter");
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "That chat has no messages to add yet." }));
    expect(getDraftAttachments(localStorage, draftId)).toEqual([]);
  });

  it("reports a page that is not JSON as a failed read, not an empty chat", async () => {
    fetch.mockImplementation(async () => new Response("<html>bad gateway</html>", { headers: { "Content-Type": "text/html" } }));
    const input = fill("/chat ");
    press(input, "Enter");
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "Couldn't read that chat. Try again." }));
    expect(getDraftAttachments(localStorage, draftId)).toEqual([]);
  });

  it("fails when the page leaves out the chat's active branch, instead of copying another branch", async () => {
    fetch.mockImplementation(async () => Response.json({ activeLeafId: "a", hasMore: true, messages: [{ id: "b", role: "bot", kind: "text", text: "other branch", at: 2 }] }));
    const input = fill("/chat ");
    press(input, "Enter");
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "Couldn't read that chat. Try again." }));
    expect(getDraftAttachments(localStorage, draftId)).toEqual([]);
  });

  it.each([true, false])("reports an activity-only page with hasMore=%s as having no recent text", async (hasMore) => {
    fetch.mockImplementation(async () => Response.json({ activeLeafId: null, hasMore, messages: [{ id: "a", role: "bot", kind: "activity", text: "tool", at: 1 }] }));
    const input = fill("/chat ");
    press(input, "Enter");
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith({ type: "error", message: "No text in that chat's latest messages." }));
  });

  it("does not attach a chat twice when it is picked again while it loads", async () => {
    let input = fill("/chat pricing");
    press(input, "Enter");
    input = fill("/chat pricing");
    press(input, "Enter");
    await settle();
    expect(fetch.mock.calls.filter(([url]) => String(url).includes("/api/threads/pricing/messages"))).toHaveLength(1);
    expect(getDraftAttachments(localStorage, draftId)).toHaveLength(1);
  });

  it("moves to the first and last chat with Home and End", () => {
    const input = fill("/chat ");
    const selected = () => options().findIndex((option) => option.getAttribute("aria-selected") === "true");
    press(input, "End");
    expect(selected()).toBe(options().length - 1);
    press(input, "Home");
    expect(selected()).toBe(0);
  });

  it("names the highlighted chat on the textarea while focus stays in it", () => {
    const input = fill("/chat ");
    const list = document.body.querySelector('[role="listbox"]')!;
    expect(input.getAttribute("aria-controls")).toBe(list.id);
    expect(input.getAttribute("aria-activedescendant")).toBe(options()[0]!.id);
    press(input, "ArrowDown");
    expect(input.getAttribute("aria-activedescendant")).toBe(options()[1]!.id);
    press(input, "Escape");
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("offers no /chat when the bot has no other chat", () => {
    render({ ...bot, tasks: [bot.tasks![0]!] });
    fill("/ch");
    expect(labels()).not.toContain("/chat");
  });
});
