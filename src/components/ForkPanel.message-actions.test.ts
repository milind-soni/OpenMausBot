// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group, InstanceInfo, Message } from "@/state/store";

const mode = vi.hoisted(() => ({ advanced: true }));

vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => mode.advanced,
}));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...await original<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { ForkPanel } = await import("./ForkPanel");
const { ChatView } = await import("./ChatView");
const { GroupView } = await import("./GroupView");
const { BotEditorStore, initialState } = await import("@/state/store");
const { clearReplyDraft, replyDraft } = await import("@/lib/drafts");
const { t } = await import("@/lib/i18n");
const { formatTime } = await import("@/lib/clock-time");

const messages: Message[] = [
  { id: "request", role: "user", kind: "text", at: 1, text: "Can you check the build?" },
  { id: "answer", role: "bot", kind: "text", at: 2, text: "The build is green.", from: { botId: "scout", name: "Scout", color: "green" } },
];
const task = { threadId: "fork", title: "Build check", createdAt: 1 };
const bot: Bot = {
  id: "scout", threadId: "fork", name: "Scout", title: "", description: "", color: "green", notifications: true, unread: false,
  busy: false, messages, modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ ...task, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" }],
};
const group: Group = {
  id: "room", threadId: "fork", name: "Room", memberIds: [bot.id], defaultResponder: { kind: "member", botId: bot.id },
  bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages, tasks: [task],
};
const instances = [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo];

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  mode.advanced = true;
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  clearReplyDraft("fork");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const draw = (kind: "bot" | "group", side: boolean) => {
  const ownerId = kind === "bot" ? bot.id : group.id;
  const state: AppState = {
    ...initialState, connected: true, selectedId: ownerId, bots: [bot], groups: [group], instances,
    forkPanel: side ? { kind, ownerId, threadId: "fork", messages, activeLeafId: null, loading: false, loadFailed: false, loadId: "load" } : null,
  };
  const value = { state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  const children = side ? createElement(ForkPanel) : kind === "bot" ? createElement(ChatView, { bot }) : createElement(GroupView, { group });
  flushSync(() => root.render(createElement(BotEditorStore, { value, children })));
};
const rowFor = (message: Message) => [...host.querySelectorAll("[data-message-row]")].find((row) => row.querySelector("[data-chat-bubble]")?.textContent?.includes(message.text!))!;
const inline = (row: Element, label: string) => row.querySelector(`[data-message-actions] > button[aria-label="${label}"]`);
const menuItems = (row: Element) => [...row.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
const hover = (row: Element) => flushSync(() => row.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" })));
const click = (button: Element) => flushSync(() => (button as HTMLButtonElement).click());

describe.each(["bot", "group"] as const)("a %s conversation", (kind) => {
  it("keeps Reply and Copy inline outside the side panel", () => {
    draw(kind, false);
    for (const message of messages) {
      const row = rowFor(message);
      hover(row);
      expect(inline(row, "Reply to message")).not.toBeNull();
      expect(inline(row, "Copy message")).not.toBeNull();
    }
  });

  it("only uses the side panel's More menu for Reply and Copy", async () => {
    const writes = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    draw(kind, true);
    for (const message of messages) {
      const row = rowFor(message);
      hover(row);
      const more = row.querySelector<HTMLButtonElement>("[data-message-actions] > button[aria-haspopup=menu]")!;
      expect(inline(row, "Reply to message")).toBeNull();
      expect(inline(row, "Copy message")).toBeNull();
      click(more);
      expect(document.activeElement?.textContent).toBe("Reply");
      flushSync(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
      expect(document.activeElement?.textContent).toBe("Copy message");
      click(menuItems(row).find((item) => item.textContent === "Copy message")!);
      await vi.waitFor(() => expect(writes).toHaveBeenCalledWith(message.text));
      expect(more.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(more);
      await vi.waitFor(() => expect(row.querySelector("[role=status]")?.textContent).toBe(t("chat.copyMessageDone")));

      const bubble = row.querySelector("[data-chat-bubble]")!;
      flushSync(() => bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      expect(menuItems(row).filter((item) => item.textContent === "Reply")).toHaveLength(1);
      expect(menuItems(row).filter((item) => item.textContent === "Copy message")).toHaveLength(1);
      click(menuItems(row).find((item) => item.textContent === "Reply")!);
      expect(replyDraft("fork")).toBe(message.id);
    }
  });

  it.each([
    { name: "side-panel overflow", advanced: true, side: true, context: false },
    { name: "Advanced context menu", advanced: true, side: false, context: true },
    { name: "Simple overflow", advanced: false, side: true, context: false },
  ])("shows and clears failure feedback from $name", async ({ advanced, side, context }) => {
    mode.advanced = advanced;
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Clipboard denied"));
    if (typeof document.execCommand === "function") vi.spyOn(document, "execCommand").mockReturnValue(false);
    draw(kind, side);
    for (const message of messages) {
      const row = rowFor(message);
      hover(row);
      const more = row.querySelector<HTMLButtonElement>("[data-message-actions] > button[aria-haspopup=menu]")!;
      if (context) {
        const bubble = row.querySelector("[data-chat-bubble]")!;
        flushSync(() => bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      } else {
        click(more);
      }
      click(menuItems(row).find((item) => item.textContent === "Copy message")!);
      expect(more.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(more);
      await vi.waitFor(() => {
        expect(more.title).toBe(t("chat.copyMessageFailed"));
        expect(more.querySelector("svg")?.classList.contains("text-danger")).toBe(true);
        expect(row.querySelector("[role=status]")?.textContent).toBe(t("chat.copyMessageFailed"));
      });
    }
    await vi.waitFor(() => {
      for (const message of messages) {
        const row = rowFor(message);
        expect(row.querySelector("[role=status]")).toBeNull();
        expect(row.querySelector("[aria-haspopup=menu]")?.getAttribute("title")).toBe(t("chat.messageActions"));
      }
    }, { timeout: 2500 });
  });
});

it.each([false, true])("places room timestamps below side-panel bubbles only (Advanced: %s)", (advanced) => {
  mode.advanced = advanced;
  for (const inPanel of [false, true]) {
    draw("group", inPanel);
    for (const message of messages) {
      const row = rowFor(message);
      const bubbleLine = row.querySelector("[data-chat-bubble]")!.parentElement!;
      const stamp = row.querySelector("[data-room-message-time]");
      expect(stamp?.textContent).toBe(formatTime(message.at));
      expect(stamp?.parentElement).toBe(inPanel ? row : bubbleLine);
      if (inPanel) expect(bubbleLine.nextElementSibling).toBe(stamp);
    }
  }
});
