// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { isToolStep } from "@/lib/activity-runs";
import en from "@/locales/en.json";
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

let done = () => {}, redraw: (line: Message) => void = () => {};
afterEach(() => { done(); vi.unstubAllGlobals(); });

function draw(line = follow, showToolCalls = false) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (line: Message) => {
    const shown = { ...bot, messages: [...messages.slice(0, -1), line] };
    const state: AppState = {
      ...initialState, connected: true, selectedId: "pepper", bots: [shown],
      instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
      config: { features: { showToolCalls }, rooms: { turnTimeoutMinutes: 30 } } as unknown as AppState["config"],
    };
    const value = { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
    flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(ChatView, { bot: shown }) })));
  };
  render(line);
  redraw = render;
  done = () => { root.unmount(); container.remove(); };
  return container;
}
const lines = (container: HTMLElement) => [...container.querySelectorAll("[data-app-follow]")].map((line) => line.textContent);

it.each([false, true])("says that it tells when they answer, as one quiet line with a Don't (tool calls shown: %s)", (showToolCalls) => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  expect(lines(draw(follow, showToolCalls))).toEqual(["I'll tell you when they answer.·Don't"]);
});

it("Don't asks the server to stop following that conversation, and says when that failed", async () => {
  const asked = vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.includes("/app-follows/")) return new Promise<Response>(() => {});
    void init;
    return new Response(JSON.stringify({ error: "no" }), { status: 500 });
  });
  vi.stubGlobal("fetch", asked);
  const container = draw();
  container.querySelector<HTMLButtonElement>("[data-app-follow] button")!.click();
  await vi.waitFor(() => expect(lines(container)).toEqual(["I'll tell you when they answer.·Don'tCouldn't change this. Try again."]));
  expect(asked.mock.calls.filter(([url]) => url.includes("/app-follows/"))).toEqual([[expect.stringMatching(/\/api\/threads\/pepper-thread\/app-follows\/f1\/stop$/), expect.objectContaining({ method: "POST" })]]);
});

it("says that it does not tell any more once the conversation is closed, with nothing to press", () => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  const container = draw({ ...follow, appFollow: { id: "f1", closed: true } });
  expect(lines(container)).toEqual([en["watch.card.notFollowing"]]);
  expect(container.querySelector("[data-app-follow] button")).toBeNull();
});

it("keeps the keyboard in the line after Don't, and says there what holds now", async () => {
  vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
  const container = draw(), row = () => container.querySelector("[data-app-follow]")!, button = row().querySelector("button")!;
  // The message box takes the focus as the chat opens.
  await vi.waitFor(() => expect(document.activeElement?.tagName).toBe("TEXTAREA"));
  button.focus();
  button.click();
  await vi.waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
  expect(document.activeElement).toBe(button);
  redraw({ ...follow, appFollow: { id: "f1", closed: true } });
  await vi.waitFor(() => expect([document.activeElement === row().querySelector('[role="status"]'), document.activeElement!.textContent]).toEqual([true, en["watch.card.notFollowing"]]));
});

it("is never folded into the turn's tool steps", () => {
  expect(isToolStep(follow)).toBe(false);
});
