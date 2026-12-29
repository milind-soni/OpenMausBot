// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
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

const at = new Date(2026, 9, 10, 9, 0).getTime();
const rows: Partial<Message>[] = [
  { id: "first", role: "user", text: "Which regions?" },
  { id: "old", turnId: "t1", turnTerminal: true, text: "Three regions." },
  { id: "ask", role: "user", text: "And by month?" },
  { id: "step", kind: "activity", turnId: "t2", tool: { name: "Read", ok: true } },
  { id: "new", turnId: "t2", turnTerminal: true, text: "Here is each month.", modelSwitch: { from: { instanceId: "test", model: "small" }, to: { instanceId: "test", model: "large" } } },
];
const messages = rows.map((row, i): Message => ({ role: "bot", kind: "text", at, parentId: rows[i - 1]?.id, id: "", ...row }));
const selection = { instanceId: "test", model: "large" };
const bot: Bot = {
  id: "pepper", threadId: "pepper-thread", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages, activeLeafId: "new", modelSelection: selection,
  tasks: [{ threadId: "pepper-thread", title: "Thread", createdAt: 1, busy: false, activity: "idle", modelSelection: selection, approvalMode: "ask" }],
};
const models = { default: "large", options: [{ id: "small", label: "Small One" }, { id: "large", label: "Large One" }] };

it.each([true, false])("draws one line above the message the new model answered (steps shown: %s)", (showToolCalls) => {
  const state: AppState = {
    ...initialState, connected: true, selectedId: "pepper", bots: [bot],
    instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" }, models } as unknown as InstanceInfo],
    config: { features: { showToolCalls }, rooms: { turnTimeoutMinutes: 30 } } as unknown as AppState["config"],
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const value = { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(ChatView, { bot }) })));

  const lines = container.querySelectorAll<HTMLElement>("[data-model-switch]");
  expect(lines).toHaveLength(1);
  expect(lines[0]!.closest("[data-mid]")?.getAttribute("data-mid")).toBe("ask");
  expect(lines[0]!.textContent).toMatch(/Small One.*Large One/);
  const question = [...container.querySelectorAll("p, span, div")].findLast((node) => node.textContent === "And by month?")!;
  expect(lines[0]!.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING, "the line stands above the message").toBeTruthy();
  root.unmount();
  container.remove();
});
