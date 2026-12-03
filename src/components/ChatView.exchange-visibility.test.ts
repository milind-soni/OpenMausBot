// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Bot, InstanceInfo, Message } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user" }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { ChatView } = await import("./ChatView");
const { OpenExchangeContext } = await import("./HandoffExchange");
const { BotExchangesContext } = await import("@/lib/use-bot-exchanges");
const { BotEditorStore, initialState } = await import("@/state/store");

it("hides working exchanges in transcript history and restores them at the latest message", async ({ onTestFinished }) => {
  const messages = Array.from({ length: 12 }, (_, index): Message => ({
    id: `m${index}`, parentId: index > 0 ? `m${index - 1}` : undefined, role: index % 2 === 0 ? "bot" : "user",
    kind: "text", text: `Message ${index}`, at: 1_000 + index,
  }));
  const bot: Bot = {
    id: "pepper", threadId: "pepper-thread", name: "Pepper", title: "", description: "", color: "green",
    notifications: true, unread: false, busy: true, messages, activeLeafId: messages.at(-1)?.id,
    modelSelection: { instanceId: "test", model: "m" },
  };
  const value = {
    state: {
      ...initialState, connected: true, selectedId: bot.id, bots: [bot],
      instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
    },
    dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {},
  };
  const exchanges = {
    exchanges: [{ id: "handoff", asker: { botId: bot.id, name: bot.name }, helper: { botId: "engineer", name: "Engineer" },
      threadId: "work-thread", state: "working" as const, createdAt: 2_000 }],
    stop: async () => {},
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const openExchange = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });
  const children = createElement(BotExchangesContext, { value: exchanges },
    createElement(OpenExchangeContext, { value: openExchange }, createElement(ChatView, { bot })));
  await act(async () => root.render(createElement(BotEditorStore, { value, children })));

  const transcript = host.querySelector<HTMLElement>('[role="log"]')!;
  const scroller = transcript.parentElement!;
  Object.defineProperties(scroller, {
    scrollHeight: { value: 100 * transcript.querySelectorAll("[data-mid]").length },
    clientHeight: { value: 400 },
  });
  const bottom = scroller.scrollHeight - scroller.clientHeight;
  expect(bottom).toBeGreaterThan(300);
  expect(transcript.querySelector('[data-mid="m11"]')).not.toBeNull();
  const scrollTo = (top: number) => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event("scroll"));
  };
  const workingExchange = () => host.querySelector<HTMLButtonElement>('[data-bot-exchange-slot]:not(.invisible) button[data-bot-exchange="handoff"][data-state="working"]');
  await act(async () => scrollTo(bottom));
  expect(workingExchange()).not.toBeNull();

  // A nudge up that stays within the follow threshold is still the latest message.
  await act(async () => {
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -2, bubbles: true }));
    scrollTo(bottom - 2);
  });
  expect(workingExchange()).not.toBeNull();

  await act(async () => {
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true }));
    scrollTo(300);
  });
  // Hidden but still laid out, so the dock (and the transcript end padding) keeps its height.
  const slot = host.querySelector<HTMLElement>("[data-bot-exchange-slot]")!;
  expect(slot.querySelector("[data-bot-exchange-line]")).not.toBeNull();
  expect(slot.classList.contains("invisible")).toBe(true);
  expect(slot.getAttribute("aria-hidden")).toBe("true");
  expect(slot.inert).toBe(true);

  await act(async () => scrollTo(bottom));
  expect(workingExchange()).not.toBeNull();
  expect(slot.classList.contains("invisible")).toBe(false);
  expect(slot.hasAttribute("aria-hidden")).toBe(false);
  expect(slot.inert).toBe(false);
  workingExchange()!.click();
  expect(openExchange).toHaveBeenCalledWith(expect.objectContaining({ id: "handoff", threadId: "work-thread" }));
});
