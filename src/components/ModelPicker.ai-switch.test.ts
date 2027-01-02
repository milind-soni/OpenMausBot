// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot, InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: (() => {}) as (...args: unknown[]) => void, instances: [] as unknown[], advanced: true, ownerOrAdmin: true, bots: [] as unknown[],
  refreshInstances: (() => Promise.resolve()) as () => Promise<void>, refreshModels: ((_id: string) => Promise.resolve()) as (id: string) => Promise<void> }));
const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/api", () => ({ api, ApiError: Error }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: () => {} }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.ownerOrAdmin }));
// The store's refresh callbacks keep one identity across renders, as the real store's do.
const refresh = { instances: () => fixture.refreshInstances(), models: (id: string) => fixture.refreshModels(id) };
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({
    state: { instances: fixture.instances, bots: fixture.bots, modelVariantSessions: {}, config: {} },
    dispatch: fixture.dispatch,
    refreshInstances: refresh.instances,
    refreshModels: refresh.models,
  }),
}));

const { ModelPicker } = await import("./ModelPicker");
const { resetAiSwitch, requestAiSwitch } = await import("@/lib/ai-switch");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const available = { state: "available", version: "1.0.0", authenticated: true } as const;
const opencode = {
  instanceId: "opencodeGo", driverKind: "opencodeGo", displayName: "OpenCode", access: "subscription", snapshot: available,
  models: { default: "free", options: [{ id: "free", label: "Free model" }] },
} as unknown as InstanceInfo;
const codex = {
  instanceId: "codex", driverKind: "codex", displayName: "Codex", access: "subscription", snapshot: available,
  models: { default: "gpt-5.6", options: [{ id: "gpt-5.6", label: "GPT-5.6" }] },
} as unknown as InstanceInfo;
const busyBot = {
  id: "maus", threadId: "thread-1", name: "Maus", title: "", description: "", notifications: true, color: "green", unread: false,
  busy: true, modelSelection: { instanceId: "opencodeGo", model: "free" }, messages: [],
} as unknown as Bot;

let host: HTMLDivElement;
let root: Root;
const trigger = () => host.querySelector<HTMLButtonElement>('[data-tour="model"]')!;
const buttonNamed = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
  .find((button) => button.getAttribute("aria-label") === name || button.textContent?.includes(name));
/** Simple's menu shows one AI's models: its AI row opens the page of AIs, where Codex picks its own model, GPT-5.6. */
const pickCodex = () => {
  act(() => document.querySelector<HTMLButtonElement>('[data-simple-go="ai"]')!.click());
  act(() => document.querySelector<HTMLButtonElement>('[data-simple-ai="codex"]')!.click());
};

beforeEach(() => {
  fixture.advanced = true;
  fixture.ownerOrAdmin = true;
  fixture.bots = [];
  api.mockReset();
  api.mockResolvedValue({ ok: true });
  fixture.dispatch = vi.fn();
  fixture.instances = [opencode, codex];
  fixture.refreshInstances = () => Promise.resolve();
  fixture.refreshModels = () => Promise.resolve();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(ModelPicker, { bot: busyBot, threadId: "thread-1" })));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetAiSwitch();
});

describe("the header model chip and Switch AI", () => {
  it("stays shut while the bot works, until Switch AI asks for it", () => {
    expect(trigger().disabled).toBe(true);
    act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "header" }));
    expect(trigger().disabled).toBe(false);
    expect(document.querySelector("[data-model-picker-content]")).not.toBeNull();
  });

  it("stops that turn, not the store's model, when another AI is picked", () => {
    act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "header" }));
    // Codex sits on the rail as its sign-in family, OpenAI.
    act(() => buttonNamed("OpenAI")!.click());
    act(() => buttonNamed("GPT-5.6")!.click());
    expect(api).toHaveBeenCalledWith("/api/bots/maus/interrupt", { method: "POST", body: JSON.stringify({ threadId: "thread-1", turnId: "turn-1" }) });
    expect(vi.mocked(fixture.dispatch).mock.calls.filter(([action]) => (action as { type: string }).type === "setModel")).toEqual([]);
  });

  it("opens the bot panel's picker for Switch AI in Simple mode, where the panel's own Thinking row is the only effort control", () => {
    fixture.advanced = false;
    fixture.instances = [{ ...opencode, capabilities: { effortLevels: ["low", "high"] } }, codex];
    act(() => root.render(createElement(ModelPicker, { bot: busyBot, threadId: "thread-1", contained: true })));
    act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "panel" }));
    expect(document.querySelector("[data-model-picker-content]")).not.toBeNull();
    expect(document.querySelector("[data-simple-effort]")).toBeNull();
  });

  it("shows no thinking-level buttons in the chat's menu while the turn runs: the server refuses them until it ends", () => {
    fixture.advanced = false;
    fixture.instances = [{ ...opencode, capabilities: { effortLevels: ["low", "high"] } }, codex];
    const show = (bot: Bot) => act(() => root.render(createElement(ModelPicker, { bot, threadId: "thread-1" })));
    show(busyBot);
    act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "header" }));
    expect(document.querySelector("[data-model-picker-content]")).not.toBeNull();
    expect(document.querySelector("[data-simple-effort]")).toBeNull();
    show({ ...busyBot, busy: false });
    expect(document.querySelector("[data-simple-effort]")).not.toBeNull();
  });

  it("asks before a thread-only switch when the thread, not the bot, is on Custom permissions", () => {
    const bot = { ...busyBot, busy: false, approvalMode: "ask",
      tasks: [{ threadId: "thread-1", approvalMode: "custom", modelSelection: busyBot.modelSelection }] } as unknown as Bot;
    act(() => root.render(createElement(ModelPicker, { bot, threadId: "thread-1" })));
    act(() => trigger().click());
    act(() => buttonNamed("OpenAI")!.click());
    act(() => buttonNamed("GPT-5.6")!.click());
    expect(document.body.textContent).toContain("Switch model with Ask permissions?");
    const setModels = () => vi.mocked(fixture.dispatch).mock.calls.filter(([action]) => (action as { type: string }).type === "setModel");
    expect(setModels()).toEqual([]);
    act(() => buttonNamed("Switch with Ask")!.click());
    expect(setModels()).toEqual([[expect.objectContaining({ threadId: "thread-1", resetApprovalToAsk: true })]]);
  });

  /** Simple mode's Bot settings Model row, under a Switch AI for thread-1, with the app's keeper mounted. */
  const panel = async () => {
    fixture.advanced = false;
    const { ModelRows } = await import("./bot-panel/DetailsTab");
    const { useAiSwitchKeeper, AI_SWITCH_SETTLE_MS } = await import("@/lib/ai-switch");
    const { forgetStops, noteRuntimeTurn } = await import("@/lib/stop-turn");
    forgetStops();
    const Keeper = ({ bot }: { bot: Bot }) => { useAiSwitchKeeper({ bots: [bot], groups: [], sidePanel: null, dispatch: fixture.dispatch as never }); return null; };
    const show = (bot: Bot) => act(() => root.render(createElement("div", null, createElement(ModelRows, { bot, show: "model" }), createElement(Keeper, { bot }))));
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    return {
      /** Picks GPT-5.6 while the turn runs, then lets the stopped turn end and the keeper save. */
      async midTurn() {
        noteRuntimeTurn({ type: "turn.started", threadId: "thread-1", turnId: "turn-1" });
        show(busyBot);
        act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "panel" }));
        pickCodex();
        await wait(0);
        noteRuntimeTurn({ type: "turn.completed", threadId: "thread-1", turnId: "turn-1" });
        show({ ...busyBot, busy: false });
        await wait(AI_SWITCH_SETTLE_MS);
      },
      /** Picks GPT-5.6 after the turn has ended. */
      async idle() {
        show({ ...busyBot, busy: false });
        act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "panel" }));
        pickCodex();
        await wait(0);
      },
    };
  };
  /** The server: Stops are answered, and a save asking for the bot's own model gets `refusal` when one is given. */
  const server = (refusal?: { status: number; message: string }) => api.mockImplementation((path: string, init?: { body?: string }) => {
    if (path.endsWith("/interrupt")) return Promise.resolve({ ok: true });
    if (refusal && JSON.parse(init?.body ?? "{}").updateBotDefault) return Promise.reject(Object.assign(new Error(refusal.message), { status: refusal.status }));
    return Promise.resolve({ bot: { id: "maus", threadId: "thread-1" } });
  });
  const saved = () => api.mock.calls.filter(([path]) => String(path).includes("/tasks/")).map(([, init]) => JSON.parse(init.body));
  const actions = (type: string) => vi.mocked(fixture.dispatch).mock.calls.map(([action]) => action as { type: string }).filter((action) => action.type === type);
  const kept = { type: "notice", notice: expect.objectContaining({ text: "Switched this chat only. Maus's own model, which its rooms use, stayed as it was." }) };

  it("sets the bot's own model from Bot settings under Switch AI, so its rooms and new threads move too", async () => {
    fixture.advanced = false;
    const { ModelRows } = await import("./bot-panel/DetailsTab");
    act(() => root.render(createElement(ModelRows, { bot: { ...busyBot, busy: false }, show: "model" })));
    act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "panel" }));
    pickCodex();
    // Through the store, as any pick: shown at once, and a message sent next waits for the save.
    expect(saved()).toEqual([]);
    expect(actions("setModel")).toEqual([expect.objectContaining({ threadId: "thread-1", updateBotDefault: true,
      selection: expect.objectContaining({ instanceId: "codex" }), orChatAlone: { ask: false, name: "Maus" } })]);
  });

  it("drops the chat to Ask on the chat-alone fallback only when the chat's own switch needs it", async () => {
    fixture.advanced = false;
    const { ModelRows } = await import("./bot-panel/DetailsTab");
    // The bot is on Custom, which never crosses engines; the chat is on Ask.
    const bot = { ...busyBot, busy: false, approvalMode: "custom", tasks: [{ threadId: "thread-1", approvalMode: "ask" }] } as unknown as Bot;
    fixture.bots = [bot];
    act(() => root.render(createElement(ModelRows, { bot, show: "model" })));
    act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "panel" }));
    pickCodex();
    act(() => buttonNamed("Switch with Ask")!.click());
    expect(actions("setModel")).toEqual([expect.objectContaining({ updateBotDefault: true, resetApprovalToAsk: true, orChatAlone: { ask: false, name: "Maus" } })]);
  });

  describe("a Switch AI pick in Bot settings", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("saves a mid-turn pick as the bot's model once the stopped turn has ended", async () => {
      server();
      await (await panel()).midTurn();
      expect(saved()).toEqual([{ modelSelection: expect.objectContaining({ instanceId: "codex" }), updateBotDefault: true }]);
      expect(actions("notice")).toEqual([]);
    });

    it("from someone who is not an owner or admin switches the chat alone, as the server lets them", async () => {
      fixture.ownerOrAdmin = false;
      await (await panel()).idle();
      expect(actions("setModel")).toEqual([expect.objectContaining({ threadId: "thread-1", updateBotDefault: false })]);
    });

    it.each([
      ["the bot has a room round elsewhere (409)", { status: 409, message: "the bot is working — stop it before changing models" }],
      ["the session may not change the bot's model (403)", { status: 403, message: "forbidden: this session may change this thread's model, not the bot's default (needs the admin scope)" }],
    ])("still switches the chat when the bot's model is refused because %s, and says the bot's model stayed", async (_why, refusal) => {
      server(refusal);
      await (await panel()).midTurn();
      expect(saved()).toEqual([
        { modelSelection: expect.objectContaining({ instanceId: "codex" }), updateBotDefault: true },
        { modelSelection: expect.objectContaining({ instanceId: "codex" }) },
      ]);
      expect(actions("error")).toEqual([]);
      expect(actions("notice")).toEqual([kept]);
    });

    it("takes a lost request for a failure, not a refusal: no chat-alone save and no note", async () => {
      api.mockImplementation((path: string) => path.endsWith("/interrupt") ? Promise.resolve({ ok: true }) : Promise.reject(new TypeError("Failed to fetch")));
      await (await panel()).midTurn();
      expect(saved()).toEqual([{ modelSelection: expect.objectContaining({ instanceId: "codex" }), updateBotDefault: true }]);
      expect(actions("notice")).toEqual([]);
      expect(actions("error")).toEqual([{ type: "error", message: "Failed to fetch" }]);
    });
  });

  it("ignores an intent for another place", () => {
    act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "panel" }));
    expect(trigger().disabled).toBe(true);
  });
});

describe("a picker that opens before its engine has listed its models", () => {
  // Engines read their model lists lazily, so a fresh start can hand the picker an engine with none listed yet.
  const sonnet = { id: "claude-sonnet-5", label: "Claude Sonnet 5" };
  const claude = (options: Array<{ id: string; label: string; custom?: boolean }>) => ({
    instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
    snapshot: { state: "available", version: "2.1.300", authenticated: true }, models: { default: "claude-sonnet-5", options },
  }) as unknown as InstanceInfo;
  const onClaude = { ...busyBot, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } } as Bot;
  const text = () => document.querySelector("[data-model-picker-content]")?.textContent ?? "";
  let arrive: () => void;
  const readList = (listed: Array<{ id: string; label: string; custom?: boolean }>) => {
    const read = new Promise<void>((resolve) => { arrive = () => { fixture.instances = [claude(listed), codex]; resolve(); }; });
    fixture.refreshInstances = vi.fn(() => read);
    fixture.refreshModels = vi.fn(() => read);
  };

  it.each([
    ["Switch AI", () => act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "header" }))],
    ["the model chip", () => {
      act(() => root.render(createElement(ModelPicker, { bot: { ...onClaude, busy: false }, threadId: "thread-1" })));
      act(() => trigger().click());
    }],
  ])("opened by %s, says it is loading, then lands on the engine's own models when they arrive", async (_by, openPicker) => {
    fixture.instances = [claude([]), codex];
    readList([sonnet]);
    act(() => root.render(createElement(ModelPicker, { bot: onClaude, threadId: "thread-1" })));
    openPicker();
    expect(text()).toContain("Loading Claude models");
    expect(text()).not.toContain("No local models found");
    await act(async () => arrive());
    expect(text()).toContain("Claude Sonnet 5");
    expect(text()).not.toContain("Loading Claude models");
    expect(text()).not.toContain("No local models found");
    expect(text()).not.toContain("Back to Claude models");
  });

  it("offers local models once the read finds none of the engine's own", async () => {
    fixture.instances = [claude([]), codex];
    readList([]);
    act(() => root.render(createElement(ModelPicker, { bot: onClaude, threadId: "thread-1" })));
    act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "header" }));
    await act(async () => arrive());
    expect(text()).toContain("No local models found");
    expect(text()).not.toContain("Loading Claude models");
  });

  it("opens Switch AI on the bot's own engine, not the one the picker was last left on", () => {
    fixture.instances = [claude([sonnet]), codex];
    act(() => root.render(createElement(ModelPicker, { bot: { ...onClaude, busy: false }, threadId: "thread-1" })));
    act(() => trigger().click());
    act(() => buttonNamed("OpenAI")!.click());
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    act(() => root.render(createElement(ModelPicker, { bot: onClaude, threadId: "thread-1" })));
    act(() => requestAiSwitch({ botId: "maus", threadId: "thread-1", turnId: "turn-1", place: "header" }));
    expect(text()).toContain("Claude Sonnet 5");
    expect(text()).not.toContain("GPT-5.6");
  });
});
