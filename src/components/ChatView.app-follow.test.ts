// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { isToolStep } from "@/lib/activity-runs";
import type { AppState, Bot, InstanceInfo, Message } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { ChatView } = await import("./ChatView");
const { BotEditorStore, initialState } = await import("@/state/store");

const at = new Date(2026, 11, 28, 9, 0).getTime();
const follow: Message = { id: "follow", parentId: "answer", at, role: "bot", kind: "activity", tool: { name: "The server's words", ok: true }, appFollow: { id: "f1" } };
const messages: Message[] = [
  { id: "ask", parentId: undefined, at, role: "user", kind: "text", text: "Send Dana the offer" },
  { id: "step", parentId: "ask", at, role: "bot", kind: "activity", tool: { name: "GMAIL_SEND_EMAIL", ok: true } },
  { id: "answer", parentId: "step", at, role: "bot", kind: "text", text: "Sent." },
  follow,
];
const modelSelection = { instanceId: "test", model: "m" };
const bot: Bot = {
  id: "pepper", threadId: "pepper-thread", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages, activeLeafId: "follow", modelSelection,
  tasks: [{ threadId: "pepper-thread", title: "Thread", createdAt: 1, busy: false, activity: "idle", modelSelection, approvalMode: "ask" }],
};

it.each([false, true])("says that it tells when they answer, as one quiet line with nothing to press (tool calls shown: %s)", (showToolCalls) => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const state: AppState = {
    ...initialState, connected: true, selectedId: "pepper", bots: [bot],
    instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
    config: { features: { showToolCalls }, rooms: { turnTimeoutMinutes: 30 } } as unknown as AppState["config"],
  };
  const value = { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  try {
    flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(ChatView, { bot }) })));
    const lines = container.querySelectorAll("[data-app-follow]");
    expect([...lines].map((line) => line.textContent)).toEqual(["I'll tell you when they answer."]);
    expect(lines[0]!.querySelector("button")).toBeNull();
  } finally {
    root.unmount();
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("is never folded into the turn's tool steps", () => {
  expect(isToolStep(follow)).toBe(false);
});
