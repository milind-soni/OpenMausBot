// @vitest-environment happy-dom
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group, InstanceInfo, Message } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { ChatView } = await import("./ChatView");
const { GroupView } = await import("./GroupView");
const { BotEditorStore, initialState } = await import("@/state/store");

const at = new Date(2026, 11, 7, 9, 0).getTime();
const vite = "\u001b[32mVITE v6.0.0\u001b[39m ready in 300 ms\n  ➜  Local:   \u001b[36mhttp://localhost:\u001b[1m5174\u001b[22m/\u001b[39m";
const messages: Message[] = [
  { id: "ask", parentId: undefined, at, role: "user", kind: "text", text: "Start the site so I can see it" },
  { id: "run", parentId: "ask", at, role: "bot", kind: "activity", tool: { name: "Bash", ok: true, input: "pnpm dev --port 5174", output: vite } },
  { id: "answer", parentId: "run", at, role: "bot", kind: "text", text: "The dev server is up." },
];
const bot: Bot = {
  id: "pepper", threadId: "pepper-thread", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages, activeLeafId: "answer", modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: "pepper-thread", title: "Thread", createdAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" }],
};
const state: AppState = {
  ...initialState,
  connected: true,
  selectedId: "pepper",
  bots: [bot],
  instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
  config: { features: { showToolCalls: false }, rooms: { turnTimeoutMinutes: 30 } } as unknown as AppState["config"],
};

const asked: string[] = [];
function answerPreviews() {
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = String(input);
    if (!url.includes("/browser/preview")) return new Promise(() => {});
    asked.push(url);
    return Promise.resolve(new Response(JSON.stringify({ state: "running", url: "http://localhost:5174/", machine: "MSI" }), { headers: { "content-type": "application/json" } }));
  });
}

async function mount(children: React.ReactElement) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const value = { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children })));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return { container, unmount: () => { root.unmount(); container.remove(); } };
}

afterEach(() => { asked.length = 0; vi.unstubAllGlobals(); });

describe("a dev server a thread's work started", () => {
  it("is offered under the reply, from the work's printed address, even with tool calls hidden", async () => {
    answerPreviews();
    const mounted = await mount(createElement(ChatView, { bot }));
    try {
      const offer = mounted.container.querySelector<HTMLElement>('[data-dev-preview="http://localhost:5174/"]');
      expect(offer).not.toBeNull();
      expect(asked.some((url) => url.includes("/api/bots/pepper/browser/preview?threadId=pepper-thread&url=http%3A%2F%2Flocalhost%3A5174%2F"))).toBe(true);
      expect(offer!.textContent).toContain("Open preview on MSI");
      const reply = [...mounted.container.querySelectorAll("[data-mid]")].find((row) => row.getAttribute("data-mid") === "answer");
      expect(reply?.contains(offer)).toBe(true);
    } finally {
      mounted.unmount();
    }
  });

  it("is not offered in a room, whose members' machines differ", async () => {
    answerPreviews();
    const from: NonNullable<Message["from"]> = { botId: "pepper", name: "Pepper", color: "green" };
    const group: Group = {
      id: "room", threadId: "room-thread", name: "Site", memberIds: ["pepper"],
      defaultResponder: { kind: "member", botId: "pepper" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1,
      messages: messages.map((message) => (message.role === "bot" ? { ...message, from } : message)),
    };
    const mounted = await mount(createElement(GroupView, { group }));
    try {
      expect(mounted.container.querySelector("[data-dev-preview]")).toBeNull();
      expect(asked).toEqual([]);
    } finally {
      mounted.unmount();
    }
  });
});
