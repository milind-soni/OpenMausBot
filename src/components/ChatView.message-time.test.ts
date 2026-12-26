// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo, Message } from "@/state/store";

const mode = vi.hoisted(() => ({ advanced: false }));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => mode.advanced,
}));
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { ChatView } = await import("./ChatView");
const { BotEditorStore, initialState } = await import("@/state/store");
const { formatTime } = await import("@/lib/clock-time");
const { intlLocale } = await import("@/lib/i18n");

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  root.unmount();
  container.remove();
  vi.unstubAllGlobals();
});

const instances = [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo];
const base = new Date(2026, 11, 13, 9, 0).getTime();
const line = (id: string, role: "user" | "bot", minute: number): Message => ({ id, role, kind: "text", text: `Line ${id}`, at: base + minute * 60_000 });
const transcript = [line("u1", "user", 0), line("u2", "user", 1), line("b1", "bot", 2), line("b2", "bot", 3), line("u3", "user", 4)];
const atOf = (id: string) => transcript.find((m) => m.id === id)!.at;
const scout: Bot = {
  id: "scout", threadId: "t", name: "Scout", title: "", description: "", color: "green", notifications: true, unread: false,
  busy: false, messages: transcript, modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: "t", title: "Chat", createdAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" }],
};
const draw = () => {
  const state: AppState = { ...initialState, connected: true, selectedId: scout.id, bots: [scout], instances };
  const value = { state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(ChatView, { bot: scout }) })));
};
const rowOf = (id: string) => container.querySelector(`[data-mid="${id}"]`);
const hoverTime = (id: string) => rowOf(id)?.querySelector("[data-message-time-side]") ?? null;

describe.each([["Simple", false], ["Advanced", true]])("%s mode", (_name, advanced) => {
  it("shows the time under the last bubble of each sender's run, with the full date on hover", () => {
    mode.advanced = advanced;
    draw();
    for (const id of ["u2", "b2", "u3"]) {
      const stamp = rowOf(id)?.querySelector("[data-message-time]");
      expect(stamp?.textContent, id).toBe(formatTime(atOf(id)));
      expect(stamp?.getAttribute("title"), id).toContain(new Date(atOf(id)).toLocaleString(intlLocale()));
      expect(hoverTime(id), id).toBeNull();
    }
    expect(rowOf("u1")?.querySelector("[data-message-time]")).toBeNull();
    expect(hoverTime("u1")?.textContent).toBe(formatTime(atOf("u1")));

    const interior = rowOf("b1");
    expect(interior?.querySelector("[data-message-time]")).toBeNull();
    expect(hoverTime("b1")).toBeNull();
    expect(interior?.querySelector("[data-chat-bubble]")?.getAttribute("title")).toBe(new Date(atOf("b1")).toLocaleString(intlLocale()));
    const tray = interior?.querySelector("[data-message-actions]");
    expect(tray?.classList.contains("touch:absolute")).toBe(true);
    expect(tray?.querySelector("span.touch\\:inline")?.textContent).toBe(formatTime(atOf("b1")));
  });
});

it("retains the standalone time separator after a quiet spell", () => {
  mode.advanced = false;
  const afterGap = line("gap", "bot", 20);
  scout.messages = [transcript[2]!, transcript[3]!, afterGap];
  try {
    draw();
    expect(rowOf("b2")?.querySelector("[data-message-time]")?.textContent).toBe(formatTime(atOf("b2")));
    expect(rowOf("gap")?.querySelector("[data-day-line]")?.textContent).toContain(formatTime(afterGap.at));
    expect(rowOf("gap")?.querySelector("[data-message-time]")?.textContent).toBe(formatTime(afterGap.at));
  } finally {
    scout.messages = transcript;
  }
});

it("ends a run where another person's bubble follows, where several people write", () => {
  mode.advanced = false;
  const ada = { ...line("a1", "user", 0), sender: { id: "ada", name: "Ada" } };
  const bob = { ...line("o1", "user", 1), sender: { id: "bob", name: "Bob" } };
  scout.messages = [ada, bob];
  try {
    draw();
    expect(rowOf("a1")?.querySelector("[data-message-time]")?.textContent).toBe(formatTime(ada.at));
    expect(rowOf("o1")?.querySelector("[data-message-time]")?.textContent).toBe(formatTime(bob.at));
  } finally {
    scout.messages = transcript;
  }
});
