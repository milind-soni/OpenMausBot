// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Action, Bot, InstanceInfo, Message } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { ChatView } = await import("./ChatView");
const { BotEditorStore, initialState } = await import("@/state/store");
const { followKeptDrafts, forgetKeptDrafts } = await import("@/lib/kept-drafts");
const { publishLiveFrame } = await import("@/lib/live-events");
const { noteRefusedRequest, sessionCheck } = await import("@/lib/session-ended");

const SENT: Record<string, string> = { m1: "Book the small room.", m2: "And lunch for four." };
const messages: Message[] = [
  { id: "m1", role: "user", kind: "text", at: 1, text: SENT.m1 },
  { id: "r1", parentId: "m1", role: "bot", kind: "text", at: 2, text: "Booked." },
  { id: "m2", parentId: "r1", role: "user", kind: "text", at: 3, text: SENT.m2 },
  { id: "r2", parentId: "m2", role: "bot", kind: "text", at: 4, text: "Ordered." },
];
/** A fork copies its chat's messages, ids included. */
const botIn = (threadId: string): Bot => ({
  id: "pepper", threadId, name: "Pepper", title: "", description: "", color: "green", notifications: true, unread: false,
  busy: false, messages, activeLeafId: "r2", modelSelection: { instanceId: "test", model: "m" },
});
const sent: Array<Extract<Action, { type: "editMessage" }>> = [];
const dispatch = (action: Action) => { if (action.type === "editMessage") sent.push(action); };
let host: HTMLDivElement, root: Root;

/** Draws the chats side by side in one place each; none stands for a group on screen. */
const show = (...threadIds: string[]) => act(async () => root.render(createElement("div", null, ...threadIds.map((threadId, place) => {
  const bot = botIn(threadId);
  const state = { ...initialState, connected: true, selectedId: bot.id, bots: [bot], instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo] };
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return createElement("section", { key: place }, createElement(BotEditorStore, { value, children: createElement(ChatView, { bot }) }));
}))));
const chat = (place = 0) => host.querySelectorAll("section")[place]!;
const field = (place = 0) => chat(place).querySelector<HTMLTextAreaElement>("[data-mid] textarea");
/** The message being edited in that place, with the words in its editor. */
const editing = (place = 0) => { const at = field(place); return at && [at.closest<HTMLElement>("[data-mid]")!.dataset.mid, at.value]; };
const press = (button: Element | undefined) => act(async () => (button as HTMLButtonElement).click());
const edit = async (id: string, place = 0) => {
  const message = chat(place).querySelector(`[data-mid="${id}"]`)!;
  await act(async () => { for (const row of message.querySelectorAll("[data-message-row]")) row.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" })); });
  await press(message.querySelector("button[aria-haspopup=menu]")!);
  await press([...message.querySelectorAll("[role=menuitem]")].find((item) => item.textContent?.startsWith("Edit")));
};
const click = (label: "Send" | "Cancel", place = 0) => press([...field(place)!.closest("[data-chat-bubble]")!.querySelectorAll("button")].find((button) => button.textContent === label));
const write = (text: string, place = 0) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(place), text);
  field(place)!.dispatchEvent(new Event("input", { bubbles: true }));
});
const fail = (index: number) => act(async () => sent[index]!.onFailed!());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  sent.length = 0;
  forgetKeptDrafts();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("an edit that was not sent", () => {
  it("is open again after a look at another chat, and leaves the focus alone", async () => {
    await show("chat"); await edit("m1");
    expect(document.activeElement).toBe(field());
    await write("Book the large room."); await show("other");
    expect(editing()).toBeNull();
    await show("chat");
    expect(editing()).toEqual(["m1", "Book the large room."]);
    expect(document.activeElement).not.toBe(field());
    expect(sent).toEqual([]);
  });

  it.each([["chat", "fork"], ["fork", "chat"]])("stays in its own conversation: from the %s to the %s", async (first, second) => {
    await show(second); await edit("m2"); await write("And dinner.");
    await show(first); expect(editing()).toBeNull();
    await edit("m1"); await write("Book the large room.");
    await show(second); expect(editing()).toEqual(["m2", "And dinner."]);
    await show(first); expect(editing()).toEqual(["m1", "Book the large room."]);
    await show(second); await click("Send");
    expect(sent).toEqual([expect.objectContaining({ threadId: second, messageId: "m2", text: "And dinner." })]);
  });

  it("stays in its own conversation when both have the same message open", async () => {
    await show("chat"); await edit("m1"); await write("Book the large room.");
    await show("fork"); await edit("m1");
    expect(editing()).toEqual(["m1", SENT.m1]);
    await write("Book the garden."); await show("chat");
    expect(editing()).toEqual(["m1", "Book the large room."]);
    await show("fork");
    expect(editing()).toEqual(["m1", "Book the garden."]);
  });

  it("is open again after a look at a group", async () => {
    await show("chat"); await edit("m1"); await write("Book the large room.");
    await show(); await show("fork"); expect(editing()).toBeNull();
    await show(); await show("chat");
    expect(editing()).toEqual(["m1", "Book the large room."]);
  });

  it("is gone once it is cancelled or has no changes, and waits while another message is edited", async () => {
    await show("chat"); await edit("m1"); await show("fork"); await show("chat");
    expect(editing()).toBeNull();
    await edit("m1"); await write("Book the large room."); await click("Cancel"); await show("fork"); await show("chat");
    expect(editing()).toBeNull();
    await edit("m1"); await write("Book the large room."); await edit("m2");
    expect(editing()).toEqual(["m2", SENT.m2]);
    await edit("m1");
    expect(editing()).toEqual(["m1", "Book the large room."]);
  });
});

describe("an edit that could not be sent", () => {
  const sendFrom = async (id: string, text: string) => { await edit(id); await write(text); await click("Send"); };

  it("is open again in the chat on screen, and not in its fork beside it", async () => {
    await show("chat", "fork"); await sendFrom("m1", "Book the large room.");
    expect(editing()).toBeNull();
    await fail(0);
    expect(editing()).toEqual(["m1", "Book the large room."]);
    expect(editing(1)).toBeNull();
  });

  it("waits while the fork edits the same message", async () => {
    await show("chat"); await sendFrom("m1", "Book the large room.");
    await show("fork"); await edit("m1"); await write("Book the garden.");
    await fail(0);
    expect(editing()).toEqual(["m1", "Book the garden."]);
    await show("chat"); expect(editing()).toEqual(["m1", "Book the large room."]);
    await show("fork"); expect(editing()).toEqual(["m1", "Book the garden."]);
  });

  it("is open again when a group was on screen in between, before the failure or during it", async () => {
    await show("chat"); await sendFrom("m1", "Book the large room.");
    await show(); await show("chat"); expect(editing()).toBeNull();
    await fail(0); expect(editing()).toEqual(["m1", "Book the large room."]);
    await click("Send"); await show(); await fail(1); await show("chat");
    expect(editing()).toEqual(["m1", "Book the large room."]);
  });

  it("outlives an untouched editor on another message", async () => {
    await show("chat"); await sendFrom("m1", "Book the large room."); await edit("m2");
    await fail(0); expect(editing()).toEqual(["m2", SENT.m2]);
    await click("Cancel"); await show("fork"); await show("chat");
    expect(editing()).toEqual(["m1", "Book the large room."]);
  });

  it("leaves another message's words where they are, and opens after them", async () => {
    await show("chat"); await sendFrom("m1", "Book the large room."); await sendFrom("m2", "And dinner.");
    await fail(0); await fail(1);
    expect(editing()).toEqual(["m1", "Book the large room."]);
    await click("Cancel"); await show("fork"); await show("chat");
    expect(editing()).toEqual(["m2", "And dinner."]);
  });

  it.each([[0, 1], [1, 0]])("gives back the newer of two edits of one message: failures in the order %i, %i", async (...order) => {
    await show("chat"); await sendFrom("m1", "Book the large room."); await sendFrom("m1", "Book the garden.");
    for (const index of order) await fail(index);
    expect(editing()).toEqual(["m1", "Book the garden."]);
  });

  it("never replaces words written since", async () => {
    await show("chat"); await sendFrom("m1", "Book the large room."); await edit("m1"); await write("Book the garden.");
    await fail(0); await show("fork"); await show("chat");
    expect(editing()).toEqual(["m1", "Book the garden."]);
  });

  it("comes back whole, also with what looks like a password in it", async () => {
    const text = `The key is ${"sk-proj-"}${"a1B2c3D4".repeat(6)}`;
    await show("chat"); await sendFrom("m1", text);
    await show("fork"); await fail(0); await show("chat");
    expect(editing()).toEqual(["m1", text]);
    await show("fork"); await show("chat");
    expect(editing()).toBeNull();
  });
});

describe("an edit refused after everything was forgotten", () => {
  const TEXT = "Book the large room.";
  let account: { id: string; changed(): void };
  let stop: () => void;
  beforeEach(async () => {
    account = { id: "a1", changed: () => {} };
    (window as unknown as { ogb?: unknown }).ogb = { accounts: { list: async () => ({ active: { id: account.id } }), onChanged: (changed: () => void) => { account.changed = changed; return () => {}; } } };
    stop = followKeptDrafts();
    await show("chat"); await edit("m1"); await write(TEXT); await click("Send");
  });
  afterEach(() => { stop(); delete (window as unknown as { ogb?: unknown }).ogb; });
  const refusedAndBack = async () => { await fail(0); await show("other"); await show("chat"); return editing(); };
  const deleted = (threadId: string) => act(async () => publishLiveFrame({ kind: "thread.deleted", botId: "pepper", threadIds: [threadId] } as never));

  it("stays forgotten when its conversation was deleted", async () => {
    await deleted("chat");
    expect(await refusedAndBack()).toBeNull();
  });

  it("comes back when only another conversation was deleted", async () => {
    await deleted("other");
    expect(await refusedAndBack()).toEqual(["m1", TEXT]);
  });

  it("stays forgotten when another account is in use, and comes back in the same one", async () => {
    await act(async () => account.changed());
    await fail(0); expect(editing()).toEqual(["m1", TEXT]);
    await click("Send"); account.id = "a2"; await act(async () => account.changed());
    await fail(1); await show("other"); await show("chat");
    expect(editing()).toBeNull();
  });

  it("stays forgotten after signing out", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "pair" }), { status: 401, headers: { "content-type": "application/json" } }));
    noteRefusedRequest(); await act(async () => sessionCheck());
    expect(await refusedAndBack()).toBeNull();
  });
});
