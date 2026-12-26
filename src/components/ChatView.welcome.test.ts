// @vitest-environment happy-dom
// Simple mode on a desktop: a conversation nobody has written in opens on the welcome, around the chat's own message box.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo, Message } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => mode.advanced, setAdvancedMode: vi.fn() }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
const mode = vi.hoisted(() => ({ advanced: false }));

const { ChatView } = await import("./ChatView");
const { BotEditorStore, initialState } = await import("@/state/store");

const CREATED = new Date(2026, 9, 3, 9, 0).getTime();
const greeting: Message = { id: "g1", role: "bot", kind: "text", at: CREATED, text: "Hi, I'm Pepper. What would you like me to do?" };
const asked: Message = { id: "u1", parentId: "g1", role: "user", kind: "text", at: CREATED + 60_000, text: "Find me a plumber" };
const profile = (extra: Partial<Bot> = {}): Bot => ({
  id: "pepper", threadId: "pepper-thread", name: "Pepper", title: "", description: "Runs errands", soul: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: "pepper-thread", title: "Thread", createdAt: CREATED, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" }],
  ...extra,
});

const posted: string[] = [];
const dispatch = vi.fn();
let root: Root;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
async function draw(bot: Bot, more: Partial<AppState> = {}) {
  const state: AppState = {
    ...initialState, connected: true, selectedId: bot.id, bots: [bot],
    instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" }, capabilities: { agentsMcp: true } } as InstanceInfo],
    ...more,
  };
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(ChatView, { bot }) })));
  await settle();
}
const welcome = () => document.querySelector<HTMLElement>("[data-chat-welcome]");
const field = () => document.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea');
const starters = () => [...document.querySelectorAll<HTMLButtonElement>("[data-starter]")].map((button) => button.dataset.starter);
const log = () => document.querySelector('[role="log"]')?.textContent ?? "";

beforeAll(() => {
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (init?.method === "POST") posted.push(String(url));
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
beforeEach(() => {
  localStorage.clear();
  mode.advanced = false;
});
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});

describe("a new conversation's welcome", () => {
  it("stands in for the transcript of a conversation with no messages, around the message box", async () => {
    await draw(profile());
    expect(welcome()?.querySelector("h2")?.textContent).toBe("I can help you do anything.");
    expect(welcome()?.textContent).toContain("Just say what you need. Pepper sets itself up for the job.");
    expect(welcome()?.contains(field())).toBe(true);
    expect(field()?.placeholder).toBe("Ask Pepper anything");
    expect(log()).toBe("");
    const order = [...welcome()!.querySelectorAll("textarea, [data-starter]")].map((el) => el.tagName);
    expect(order).toEqual(["TEXTAREA", "BUTTON", "BUTTON", "BUTTON", "BUTTON"]);
  });

  it("hides the bot's seeded greeting and its time while that line is all there is", async () => {
    await draw(profile({ messages: [greeting], activeLeafId: "g1" }));
    expect(welcome()).not.toBeNull();
    expect(document.querySelector('[data-mid="g1"]')).toBeNull();
    expect(log()).toBe("");
    expect(document.body.textContent).not.toContain("What would you like me to do?");
  });

  it("leaves a transcript alone: a written conversation, a bot line from any other moment, an open setup card, work under way", async () => {
    await draw(profile({ messages: [greeting, asked], activeLeafId: "u1" }));
    expect(welcome()).toBeNull();
    expect(log()).toContain("What would you like me to do?");
    expect(log()).toContain("Find me a plumber");
    expect(starters()).toEqual([]);

    await draw(profile({ messages: [{ ...greeting, at: CREATED + 5 }], activeLeafId: "g1" }));
    expect(welcome()).toBeNull();
    expect(log()).toContain("What would you like me to do?");

    await draw(profile({ description: "", messages: [{ ...greeting, setupOffer: true }], activeLeafId: "g1" }));
    expect(welcome()).toBeNull();
    expect(document.querySelector("[data-setup-card]")).not.toBeNull();
    await draw(profile({ messages: [{ ...greeting, setupOffer: true }], activeLeafId: "g1" }));
    expect(welcome()).not.toBeNull();

    const working = profile({ busy: true });
    await draw({ ...working, tasks: working.tasks!.map((task) => ({ ...task, busy: true, activity: "working" as const })) });
    expect(welcome()).toBeNull();
    await draw(profile(), { pendingQueued: { "pepper-thread": [{ queueId: "q1", text: "later" }] } });
    expect(welcome()).toBeNull();
  });

  it("calls the person to the message box until they click into it or type, and not again in that conversation", async () => {
    await draw(profile({ threadId: "call-thread", tasks: [{ ...profile().tasks![0], threadId: "call-thread" }] }));
    expect(welcome()?.dataset.call).toBe("");
    expect(welcome()?.style.getPropertyValue("--call-ring")).not.toBe("");
    field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(welcome()?.dataset.call).toBeUndefined();

    await draw(profile());
    await draw(profile({ threadId: "call-thread", tasks: [{ ...profile().tasks![0], threadId: "call-thread" }] }));
    expect(welcome()?.dataset.call).toBeUndefined();

    await draw(profile({ threadId: "click-thread", tasks: [{ ...profile().tasks![0], threadId: "click-thread" }] }));
    expect(welcome()?.dataset.call).toBe("");
    field()!.closest('[data-tour="composer"]')!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(welcome()?.dataset.call).toBeUndefined();
  });

  it("keeps Advanced mode's empty chat", async () => {
    mode.advanced = true;
    await draw(profile());
    expect(welcome()).toBeNull();
    expect(log()).toContain("Runs errands");
  });

  it("offers the computer card only to a bot with a computer to work on", async () => {
    await draw(profile());
    expect(starters()).toEqual(["research", "computer", "catchUp", "automate"]);
    await draw(profile({ computer: "off" }));
    expect(starters()).toEqual(["research", "catchUp", "automate"]);
    await draw(profile({ computer: "browser" }));
    expect(starters()).toEqual(["research", "catchUp", "automate"]);
    await draw(profile({ computer: "local" }));
    expect(starters()).toContain("computer");
  });

  it("writes a card's start in the message box, focused, and sends nothing", async () => {
    await draw(profile());
    posted.length = 0;
    dispatch.mockClear();
    const press = (id: string) => flushSync(() => document.querySelector<HTMLButtonElement>(`[data-starter="${id}"]`)!.click());
    press("research");
    await settle();
    expect(field()?.value).toBe("Research ");
    expect(document.activeElement).toBe(field());
    press("automate");
    await settle();
    expect(field()?.value).toBe("Every weekday morning, ");
    expect(welcome()).not.toBeNull();
    expect(posted).toEqual([]);
    expect(dispatch.mock.calls.filter(([action]) => /send|message|queue|setup/i.test(String(action?.type)))).toEqual([]);
  });

  it("is the same message box, with its draft and focus, once the conversation has a message and back", async () => {
    await draw(profile());
    flushSync(() => document.querySelector<HTMLButtonElement>('[data-starter="catchUp"]')!.click());
    await settle();
    const box = field()!, shell = box.closest('[data-tour="composer"]')!;
    expect(box.value).toBe("Catch me up on ");

    await draw(profile({ messages: [greeting, asked], activeLeafId: "u1" }));
    expect(welcome()).toBeNull();
    expect(field()).toBe(box);
    expect(box.closest('[data-tour="composer"]')).toBe(shell);
    expect(box.value).toBe("Catch me up on ");
    expect(document.activeElement).toBe(box);

    await draw(profile());
    expect(welcome()?.contains(box)).toBe(true);
    expect(field()).toBe(box);
    expect(box.value).toBe("Catch me up on ");
    expect(document.activeElement).toBe(box);
  });
});
