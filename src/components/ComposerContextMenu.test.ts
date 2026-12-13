// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contextReading, contextRows, roomContextReadings } from "@/lib/context-usage";
import { ADVANCED_MODE_KEY } from "@/lib/interface-mode";
import { BotEditorStore, type Bot, type Group, type Message, type TaskUsage, type useStore } from "@/state/store";
import type { ContextBreakdown } from "../../shared/context-breakdown";
import { ComposerContextMenu } from "./ComposerContextMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const store = { state: {}, dispatch: vi.fn(), flushBotPatches: vi.fn(async () => null) } as unknown as ReturnType<typeof useStore>;
const line = (id: string, role: Message["role"], kind: Message["kind"] = "text", more: Partial<Message> = {}): Message => ({ id, role, kind, at: 1, text: id, ...more });
const chat = (context: NonNullable<TaskUsage["context"]>, more: Partial<Bot> = {}): Bot => ({
  id: "b1", name: "Pepper", threadId: "t1", busy: false,
  messages: [line("m1", "user"), line("m2", "bot")],
  tasks: [{ threadId: "t1", usage: { input: 0, output: 0, costUsd: null, turns: 1, context } }],
  ...more,
}) as unknown as Bot;

let host: HTMLDivElement;
let root: Root;
let fetched: ReturnType<typeof vi.fn>;
let breakdown: ContextBreakdown | null;

const render = (props: Parameters<typeof ComposerContextMenu>[0]) => act(async () => {
  root.render(createElement(BotEditorStore, { value: store, children: createElement(ComposerContextMenu, props) }));
});
const trigger = () => host.querySelector<HTMLButtonElement>("[data-composer-context] > button")!;
const panel = () => host.querySelector<HTMLElement>("[data-context-panel]");
const press = (element: HTMLElement) => act(async () => { element.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
const withoutHints = (node: HTMLElement) => {
  const clone = node.cloneNode(true) as HTMLElement;
  for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
  return clone.textContent ?? "";
};
const words = () => withoutHints(panel()!).replace(/\s+/g, " ");
const requests = () => fetched.mock.calls.map(([url, init]) => [String(url).replace(/^.*(?=\/api\/)/, ""), JSON.parse(String((init as RequestInit).body))]);
const advancedMode = () => localStorage.setItem(ADVANCED_MODE_KEY, "1");
const posted = () => requests().filter(([path]) => !path.endsWith("/context"));
const counted: ContextBreakdown = {
  tokens: 136_000, window: 200_000,
  categories: [
    { id: "system_prompt", kind: "used", tokens: 8_000 }, { id: "system_tools", kind: "used", tokens: 10_000 },
    { id: "mcp_tools", kind: "used", tokens: 6_000 }, { id: "memory_files", kind: "used", tokens: 2_000 },
    { id: "skills", kind: "used", tokens: 3_000 }, { id: "custom_agents", kind: "used", tokens: 1_000 },
    { id: "something_new", kind: "used", tokens: 6_000 }, { id: "messages", kind: "used", tokens: 100_000 },
    { id: "autocompact_buffer", kind: "buffer", tokens: 24_000 }, { id: "free_space", kind: "free", tokens: 40_000 },
  ],
  messages: { toolCalls: 12_000, toolResults: 24_000, attachments: 4_000, assistant: 40_000, user: 20_000 },
  autoCompact: true, autoCompactAt: 176_000,
};

beforeEach(() => {
  breakdown = null;
  fetched = vi.fn(async (url: unknown) => new Response(String(url).endsWith("/context") ? JSON.stringify({ threadId: "t1", breakdown }) : "{}", { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetched);
  localStorage.setItem(ADVANCED_MODE_KEY, "0");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("the composer's context button", () => {
  it("names how full the chat is and opens a panel with the share used and both actions", async () => {
    breakdown = counted;
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    expect(trigger().getAttribute("aria-label")).toBe("Context 68%");
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(panel()).toBeNull();
    await press(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(words()).toBe("Context68% usedCompact contextStart fresh");
    expect(panel()!.querySelector("[data-context-meter]")!.getAttribute("data-context-meter")).toBe("68");
    expect([...panel()!.querySelectorAll("button")].map((button) => [withoutHints(button).trim(), button.disabled]))
      .toEqual([["Compact context", false], ["Start fresh", false]]);
    expect(requests()).toEqual([]);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(panel()).toBeNull();
  });

  it("is one gauge before and after the first reading: the needle rests like the plain icon, then points at the level", async () => {
    const needle = () => trigger().querySelector("[data-context-gauge] path:last-child")!.getAttribute("transform");
    await render({ bot: chat({ tokens: 0, window: 0 }) });
    expect(needle()).toBe("rotate(45 12 14)");
    await render({ bot: chat({ tokens: 100_000, window: 200_000 }) });
    expect(trigger().getAttribute("aria-label")).toBe("Context 50%");
    expect(needle()).toBe("rotate(0 12 14)");
    expect(trigger().querySelector("circle"), "no ring that reads as a spinner").toBeNull();
  });

  it("names the Start fresh chord on its menu row", async () => {
    const win = globalThis.window as unknown as { ogb?: { platform?: string } };
    win.ogb = { platform: "win32" };
    try {
      await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
      await press(trigger());
      const row = panel()!.querySelector<HTMLButtonElement>("[data-context-fresh]")!;
      expect(row.getAttribute("aria-keyshortcuts")).toBe("Meta+Shift+K Control+Shift+K");
      expect(row.querySelector("kbd")!.textContent).toBe("Ctrl Shift K");
    } finally {
      delete win.ogb;
    }
  });

  it("compacts through the chat's own route and stays open; starting fresh closes it", async () => {
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    await press(panel()!.querySelector<HTMLButtonElement>("[data-context-compact]")!);
    expect(posted()).toEqual([["/api/bots/b1/compact", { threadId: "t1" }]]);
    expect(panel()).not.toBeNull();
    await press(panel()!.querySelector<HTMLButtonElement>("[data-context-fresh]")!);
    expect(posted().at(-1)).toEqual(["/api/bots/b1/start-fresh", { threadId: "t1" }]);
    expect(panel()).toBeNull();
  });

  it("offers neither action while the bot works, and no stale reading once the chat was summarized", async () => {
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }, { busy: true }) });
    await press(trigger());
    expect([...panel()!.querySelectorAll("button")].map((button) => button.disabled)).toEqual([true, true]);
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }, { messages: [line("m1", "user"), line("m2", "bot"), line("m3", "bot", "compaction")] }) });
    expect(trigger().getAttribute("aria-label")).toBe("Context");
    expect(words()).toContain("No reading yet");
    expect(panel()!.querySelector<HTMLButtonElement>("[data-context-compact]")!.disabled).toBe(true);
    expect(panel()!.querySelector<HTMLButtonElement>("[data-context-fresh]")!.disabled).toBe(false);
  });

  it("shows no reading when the stored reading belongs to another model", async () => {
    const context = { tokens: 390_940, window: 256_000, model: "grokBuild:grok-4.6" };
    const switched = { instanceId: "opencodeGo", model: "opencode-go/deepseek-v4.1-flash", variant: "max" };
    const usage = { input: 0, output: 0, costUsd: null, turns: 1, context };
    await render({ bot: chat(context, {
      modelSelection: switched,
      tasks: [{ threadId: "t1", title: "Chat", createdAt: 1, modelSelection: switched, usage }],
    }) });
    expect(trigger().getAttribute("aria-label")).toBe("Context");
    await press(trigger());
    expect(words()).toContain("No reading yet");
    expect(panel()!.querySelector("[data-context-meter]")).toBeNull();

    const same = { instanceId: "grokBuild", model: "grok-4.6" };
    await render({ bot: chat(context, {
      modelSelection: same,
      tasks: [{ threadId: "t1", title: "Chat", createdAt: 1, modelSelection: same, usage }],
    }) });
    expect(trigger().getAttribute("aria-label")).toBe("Context 153%");
    expect(words()).toContain("153% used");
  });

  it("offers neither action while a thread switch is pending", async () => {
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }, { switchingTo: "t2" }) });
    await press(trigger());
    expect([...panel()!.querySelectorAll("button")].map((button) => button.disabled)).toEqual([true, true]);
  });

  it("takes the focus when it opens, on no action yet, and gives it back to the button on Escape", async () => {
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    trigger().focus();
    await press(trigger());
    expect(document.activeElement).toBe(panel());
    expect(panel()!.tabIndex).toBe(-1);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("keeps token counts out of Simple mode: a reading without a window shows as none, a room bot by name alone", async () => {
    await render({ bot: chat({ tokens: 170_000 }) });
    expect(trigger().getAttribute("aria-label")).toBe("Context");
    await press(trigger());
    expect(words()).toBe("ContextNo reading yet. It shows after the bot's next reply.Compact contextStart fresh");
    await press(trigger());
    await render({ group: { id: "g1", memberContext: { s: { tokens: 170_000 } } } as unknown as Group, members: [{ id: "s", name: "Scout" }] as Bot[] });
    await press(trigger());
    expect(words()).toBe("Context of each bot in this roomScoutCompact context");
    expect(requests()).toEqual([]);
  });

  it("in Advanced mode adds the tokens and asks the engine what fills the context when the panel opens", async () => {
    advancedMode();
    breakdown = counted;
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    expect(requests()).toEqual([]);
    await press(trigger());
    expect(requests()).toEqual([["/api/bots/b1/context", { threadId: "t1" }]]);
    expect(words()).toContain("68% used136k of 200k tokens");
    expect([...panel()!.querySelectorAll("[data-context-breakdown] > div")].map((row) => [row.querySelector("dt")!.textContent, row.querySelector("dd")!.textContent]))
      .toEqual([
        ["System prompt", "8k · 4%"], ["Memory files", "2k · 1%"], ["Tools", "16k · 8%"], ["Skills and subagents", "4k · 2%"],
        ["Tool calls and results", "36k · 18%"], ["Messages", "64k · 32%"], ["Other", "6k · 3%"],
        ["Reserved for compacting", "24k · 12%"], ["Free space", "40k · 20%"],
      ]);
    expect(words()).toContain("The provider compacts this conversation automatically.");
  });

  it("takes the total from the engine's count when it differs from the last turn's reading", async () => {
    advancedMode();
    breakdown = {
      tokens: 6_000, window: 200_000,
      categories: [
        { id: "system_prompt", kind: "used", tokens: 1_900 }, { id: "messages", kind: "used", tokens: 4_100 },
        { id: "free_space", kind: "free", tokens: 194_000 },
      ],
    };
    const bot = chat({ tokens: 12, window: 200_000 }, { id: "b3" });
    await render({ bot });
    expect(trigger().getAttribute("aria-label")).toBe("Context 0%");
    await press(trigger());
    expect(words()).toContain("3% used");
    expect(words()).toContain("6k of 200k tokens");
    expect(words()).not.toContain("0% used");
    expect(panel()!.querySelector("[data-context-meter]")!.getAttribute("data-context-meter")).toBe("3");
    expect(trigger().getAttribute("aria-label")).toBe("Context 3%");
    expect([...panel()!.querySelectorAll("[data-context-breakdown] dd")].map((cell) => cell.textContent)).toEqual(["1.9k · 1%", "4.1k · 2.1%", "194k · 97%"]);

    await press(trigger());
    fetched.mockImplementation(() => new Promise<Response>(() => {}));
    await render({ bot: { ...bot, messages: [...bot.messages!, line("m3", "bot", "compaction")] } as Bot });
    await press(trigger());
    expect(words()).toContain("No reading yet");
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();

    await press(trigger());
    await render({ bot: { ...bot, threadId: "t2", tasks: [{ threadId: "t2", usage: { input: 0, output: 0, costUsd: null, turns: 1, context: { tokens: 50_000, window: 200_000 } } }] } as unknown as Bot });
    await press(trigger());
    expect(words()).toContain("25% used");
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
  });

  it("shows no count after the chat was summarized, even when the engine still answers, until a new turn ends", async () => {
    advancedMode();
    const before: ContextBreakdown = {
      tokens: 6_000, window: 200_000,
      categories: [{ id: "system_prompt", kind: "used", tokens: 1_900 }, { id: "messages", kind: "used", tokens: 4_100 }, { id: "free_space", kind: "free", tokens: 194_000 }],
    };
    const bot = chat({ tokens: 12, window: 200_000 }, { id: "b4" });
    const unread = () => {
      expect(words()).not.toContain("6k");
      expect(panel()!.querySelector("[data-context-meter]")?.getAttribute("data-context-meter") ?? "").not.toBe("3");
      expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
    };
    breakdown = before;
    await render({ bot });
    await press(trigger());
    expect(words()).toContain("6k of 200k tokens");

    const summarized = [...bot.messages!, line("m3", "bot", "compaction")];
    await render({ bot: { ...bot, messages: summarized } as Bot });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(words()).toContain("No reading yet");
    unread();
    await press(trigger());
    await press(trigger());
    expect(words()).toContain("No reading yet");
    unread();

    const asked = [...summarized, line("m4", "user"), line("m5", "bot")];
    await render({ bot: { ...bot, busy: true, messages: asked } as Bot });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    unread();

    breakdown = { tokens: 18_000, window: 200_000, categories: [{ id: "messages", kind: "used", tokens: 18_000 }, { id: "free_space", kind: "free", tokens: 182_000 }] };
    await render({ bot: { ...bot, messages: asked } as Bot });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(words()).toContain("9% used");
    expect(words()).toContain("18k of 200k tokens");
    expect([...panel()!.querySelectorAll("[data-context-breakdown] dd")].map((cell) => cell.textContent)).toEqual(["18k · 9%", "182k · 91%"]);
  });

  it("drops the count and asks again when another branch of the conversation is picked", async () => {
    advancedMode();
    const bot = chat({ tokens: 12, window: 200_000 }, {
      id: "b5", activeLeafId: "m2",
      messages: [line("m1", "user"), line("m2", "bot", "text", { parentId: "m1" }), line("m2b", "bot", "text", { parentId: "m1" })],
    });
    const asked = () => requests().filter(([path]) => path.endsWith("/context")).length;
    breakdown = { tokens: 6_000, window: 200_000, categories: [{ id: "messages", kind: "used", tokens: 6_000 }, { id: "free_space", kind: "free", tokens: 194_000 }] };
    await render({ bot });
    await press(trigger());
    expect(words()).toContain("6k of 200k tokens");
    expect(asked()).toBe(1);

    breakdown = null;
    await render({ bot: { ...bot, activeLeafId: "m2b" } as Bot });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(asked()).toBe(2);
    expect(words()).not.toContain("6k");
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
  });

  it("keeps the total alone when the engine has no count, and the last count on screen while a new one loads", async () => {
    advancedMode();
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }, { id: "b2" }) });
    await press(trigger());
    expect(words()).toContain("68% used");
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
    expect(words()).not.toContain("The provider compacts");
    await press(trigger());

    breakdown = counted;
    await press(trigger());
    expect(panel()!.querySelector("[data-context-breakdown]")).not.toBeNull();
    await press(trigger());
    fetched.mockImplementation(() => new Promise<Response>(() => {}));
    await press(trigger());
    expect(panel()!.querySelectorAll("[data-context-breakdown] > div")).toHaveLength(9);

    await press(trigger());
    fetched.mockImplementation(async () => { throw new Error("offline"); });
    await press(trigger());
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
    expect(words()).toContain("68% used");
    expect(store.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  });

  it("invalidates cached breakdowns for other models when switching branches", async () => {
    advancedMode();
    const selection = { instanceId: "claude", model: "claude-sonnet-5-5" };
    const bot = chat({ tokens: 0 }, {
      id: "branch-models", activeLeafId: "m2", modelSelection: selection,
      messages: [line("m1", "user"), line("m2", "bot", "text", { parentId: "m1" }), line("m2b", "bot", "text", { parentId: "m1" })],
    });
    breakdown = counted;
    await render({ bot });
    await press(trigger());
    expect(words()).toContain("136k of 200k tokens");

    fetched.mockImplementation(() => new Promise<Response>(() => {}));
    const otherModel = { ...bot, modelSelection: { ...selection, model: "claude-opus-5-5" } };
    await render({ bot: otherModel });
    await render({ bot: { ...otherModel, activeLeafId: "m2b" } });
    await render({ bot: { ...bot, activeLeafId: "m2b" } });

    expect(fetched).toHaveBeenCalledTimes(4);
    expect(words()).toContain("No reading yet");
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
    expect(requests().map(([, body]) => body)).toEqual([
      { threadId: "t1", modelKey: "claude:claude-sonnet-5-5" },
      { threadId: "t1", modelKey: "claude:claude-opus-5-5" },
      { threadId: "t1", modelKey: "claude:claude-opus-5-5" },
      { threadId: "t1", modelKey: "claude:claude-sonnet-5-5" },
    ]);
  });

  it("keeps the newest count when an older request answers last, also for a panel mounted afterwards", async () => {
    advancedMode();
    const bot = chat({ tokens: 12, window: 200_000 }, { id: "b5" });
    const waiting: Array<(response: Response) => void> = [];
    fetched.mockImplementation(() => new Promise<Response>((resolve) => waiting.push(resolve)));
    const answer = (tokens: number) => new Response(JSON.stringify({ threadId: "t1", breakdown: { tokens, window: 200_000, categories: [{ id: "messages", kind: "used", tokens }] } }), { status: 200, headers: { "content-type": "application/json" } });
    await render({ bot });
    await press(trigger());
    await render({ bot: { ...bot, busy: true } as Bot });
    expect(waiting).toHaveLength(2);
    await act(async () => { waiting[1](answer(18_000)); });
    expect(words()).toContain("18k of 200k tokens");
    await act(async () => { waiting[0](answer(6_000)); });
    expect(words()).toContain("18k of 200k tokens");

    act(() => root.unmount());
    root = createRoot(host);
    await render({ bot: { ...bot, busy: true } as Bot });
    await press(trigger());
    expect(waiting).toHaveLength(3);
    expect(words()).toContain("9% used");
    expect(words()).toContain("18k of 200k tokens");
  });

  it("shows each measured bot of a room with its own compact, and no start fresh", async () => {
    const members = [{ id: "s", name: "Scout" }, { id: "p", name: "Pixel" }, { id: "q", name: "Quill" }] as Bot[];
    const group = { id: "g1", memberContext: { s: { tokens: 170_000, window: 200_000 }, q: { tokens: 60_000, window: 200_000, compactRequested: true } } } as unknown as Group;
    await render({ group, members });
    expect(trigger().getAttribute("aria-label")).toBe("Context 85%");
    await press(trigger());
    expect([...panel()!.querySelectorAll("[data-context-member]")].map((row) => row.getAttribute("data-context-member"))).toEqual(["s", "q"]);
    expect(words()).toContain("Scout85% used");
    expect(words()).toContain("Compacts before its next turn.");
    expect(panel()!.querySelector("[data-context-fresh]")).toBeNull();
    await press(panel()!.querySelector<HTMLButtonElement>("[data-context-compact]")!);
    expect(posted()).toEqual([["/api/groups/g1/members/s/compact", {}]]);
    await render({ group: { id: "g1", memberContext: null } as unknown as Group, members });
    expect(words()).toContain("No reading yet");
    expect(panel()!.className).toContain("overflow-x-hidden");
    expect(panel()!.querySelector("[class*='whitespace-normal']")).toBeTruthy();
  });

  it("in Advanced mode adds each room bot's tokens under its share, and keeps them out of Simple mode", async () => {
    const members = [{ id: "s", name: "Scout" }, { id: "q", name: "Quill" }] as Bot[];
    const group = { id: "g1", memberContext: { s: { tokens: 170_000, window: 200_000 }, q: { tokens: 41_400, window: 200_000 } } } as unknown as Group;
    const meters = () => [...panel()!.querySelectorAll("[data-context-member] [data-context-meter]")].map((meter) => [...meter.children].map((part) => part.textContent));
    await render({ group, members });
    await press(trigger());
    expect(meters()).toEqual([["Scout85% used", ""], ["Quill21% used", ""]]);
    await press(trigger());
    advancedMode();
    await render({ group, members });
    await press(trigger());
    expect(meters()).toEqual([["Scout85% used", "", "170k of 200k tokens"], ["Quill21% used", "", "41.4k of 200k tokens"]]);
    expect(requests()).toEqual([]);
    await press(trigger());
    await render({ bot: chat({ tokens: 136_000, window: 200_000 }) });
    await press(trigger());
    expect([...panel()!.querySelector("[data-context-meter]")!.children].map((part) => part.textContent)).toEqual(["68% used136k of 200k tokens", ""]);
  });

  it("does not keep the previous model's breakdown after the selection changes", async () => {
    advancedMode();
    const waiting: Array<(response: Response) => void> = [];
    fetched.mockImplementation(() => new Promise<Response>((resolve) => waiting.push(resolve)));
    const answer = (tokens: number, window = 200_000) => new Response(JSON.stringify({
      threadId: "t1",
      breakdown: { tokens, window, categories: [{ id: "messages", kind: "used", tokens }] },
    }), { status: 200, headers: { "content-type": "application/json" } });
    const grok = { instanceId: "grokBuild", model: "grok-4.6" };
    const deepseek = { instanceId: "opencodeGo", model: "opencode-go/deepseek-v4.1-flash" };
    const context = { tokens: 390_940, window: 500_000, model: `${grok.instanceId}:${grok.model}` };
    const botFor = (id: string, selection: { instanceId: string; model: string }) => chat(context, {
      id,
      modelSelection: selection,
      tasks: [{ threadId: "t1", title: "Chat", createdAt: 1, modelSelection: selection, usage: { input: 0, output: 0, costUsd: null, turns: 1, context } }],
    });

    await render({ bot: botFor("b6", grok) });
    await press(trigger());
    await act(async () => { waiting[0]!(answer(111_000)); });
    expect(words()).toContain("111k of 200k tokens");
    await press(trigger());

    await render({ bot: botFor("b6", deepseek) });
    await press(trigger());
    expect(words()).toContain("No reading yet");
    expect(words()).not.toContain("111k");
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
    expect(trigger().getAttribute("aria-label")).toBe("Context");
    await act(async () => { waiting[1]!(answer(222_000, 1_000_000)); });
    expect(words()).toContain("222k of 1M tokens");
    expect(words()).not.toContain("111k");
    await press(trigger());

    await render({ bot: botFor("b7", grok) });
    await press(trigger());
    expect(waiting).toHaveLength(3);
    await render({ bot: botFor("b7", deepseek) });
    await act(async () => { waiting[2]!(answer(111_000)); });
    expect(words()).toContain("No reading yet");
    expect(words()).not.toContain("111k");
    expect(panel()!.querySelector("[data-context-breakdown]")).toBeNull();
    await act(async () => { waiting[3]!(answer(444_000, 1_000_000)); });
    expect(words()).toContain("444k of 1M tokens");
  });
});

describe("context readings", () => {
  it("turns tokens and a window into a share with a tone", () => {
    expect(contextReading(0, 200_000)).toBeNull();
    expect(contextReading(90_000, 200_000)).toEqual({ tokens: 90_000, window: 200_000, percent: 45, tone: "quiet" });
    expect(contextReading(136_000, 200_000)?.tone).toBe("warning");
    expect(contextReading(170_000, 200_000)?.tone).toBe("danger");
    expect(contextReading(170_000, undefined)).toEqual({ tokens: 170_000, window: undefined, percent: undefined, tone: "quiet" });
    expect(roomContextReadings({ memberContext: { a: { tokens: 0, window: 200_000 } } }, [{ id: "a" } as Bot])).toEqual([]);
  });

  it("needs a window and something counted as used; the rest of the messages is what tools did not take", () => {
    expect(contextRows(null)).toBeNull();
    expect(contextRows({ tokens: 0, window: 1_000, categories: [{ id: "free_space", kind: "free", tokens: 1_000 }] })).toBeNull();
    expect(contextRows({ tokens: 100, window: 1_000, categories: [{ id: "messages", kind: "used", tokens: 100 }], messages: { toolCalls: 60, toolResults: 40, attachments: 0, assistant: 0, user: 0 } }))
      .toEqual([{ id: "toolCalls", tokens: 100, percent: 10 }]);
    expect(contextRows({ tokens: 100, window: 1_000, categories: [{ id: "messages", kind: "used", tokens: 100 }, { id: "compact_buffer", kind: "buffer", tokens: 50 }] }))
      .toEqual([{ id: "messages", tokens: 100, percent: 10 }, { id: "reserved", tokens: 50, percent: 5 }]);
  });
});
