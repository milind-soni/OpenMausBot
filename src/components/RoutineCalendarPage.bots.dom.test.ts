// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import type { Routine } from "../../shared/routines";

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), state: {} as Record<string, unknown> }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: fixture.api, useStore: () => ({ state: { ...original.initialState, ...fixture.state }, dispatch: fixture.dispatch }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
// The model list fetches engines; these tests only need the routine's choice.
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null, EffortRow: () => null }));

const { EventEditor } = await import("./RoutineCalendarPage");

const bot = (id: string, name: string): Bot => ({
  id, threadId: `${id}-thread`, name, title: "", description: "", color: "blue", notifications: false, unread: false, busy: false, messages: [], section: "",
  modelSelection: { instanceId: "claude", model: "fake" },
});
const bots = [bot("atlas", "Atlas"), bot("bea", "Bea"), bot("cyd", "Cyd")];
const routine: Routine = {
  id: "daily", name: "Daily notes", prompt: "Write the notes.", target: "bot", botId: "atlas", botIds: ["atlas", "bea"], runOn: "maus", enabled: true,
  schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 30, nextRunAt: Date.now() + 3_600_000, createdAt: 0, updatedAt: 0,
};

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  fixture.state = {};
  fixture.api.mockReset();
  fixture.api.mockImplementation(async (_path: string, init: { body: string }) => ({ routine: { ...routine, ...JSON.parse(init.body) } }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

function open(seedRoutine?: Routine, lockedBotId?: string) {
  flushSync(() => root.render(createElement(EventEditor, {
    seed: { kind: "routine", at: Date.now() + 3_600_000, durationMinutes: 30, botIds: ["atlas"], ...(seedRoutine ? { routine: seedRoutine } : { name: "Daily notes", description: "Write the notes." }) },
    bots, lockedBotId, onClose: vi.fn(), onSavedCall: vi.fn(),
  })));
}
const botButton = (name: string) => [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === name)!;
const picked = () => bots.filter((one) => botButton(one.name).className.includes("ring-accent")).map((one) => one.id);
const click = (button: HTMLElement) => flushSync(() => button.click());
async function save() {
  click([...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save")!);
  await vi.waitFor(() => expect(fixture.api).toHaveBeenCalled());
  return JSON.parse(fixture.api.mock.calls[0]![1].body);
}

describe("an automation that runs for several bots, in its editor", () => {
  it("shows every bot it runs for, and saving unchanged keeps them", async () => {
    open(routine);
    expect(picked()).toEqual(["atlas", "bea"]);
    const body = await save();
    expect(body.botId).toBe("atlas");
    expect(body).not.toHaveProperty("botIds");
  });

  it("adds a bot to the routine", async () => {
    open(routine);
    click(botButton("Cyd"));
    expect(picked()).toEqual(["atlas", "bea", "cyd"]);
    expect(host.textContent).toContain("Each of these 3 bots runs it on its own.");
    expect((await save()).botIds).toEqual(["atlas", "bea", "cyd"]);
  });

  it("takes the routine back to one bot", async () => {
    open(routine);
    click(botButton("Bea"));
    expect(picked()).toEqual(["atlas"]);
    expect((await save()).botIds).toEqual([]);
  });

  it("offers the model choice as soon as the routine is down to one bot, but not in a locked editor that keeps two", async () => {
    const modelPicker = () => host.querySelector("[data-routine-model]");
    const openAll = () => click([...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "More options")!);
    open(routine, "atlas");
    openAll();
    expect(modelPicker()).toBeNull();
    flushSync(() => root.unmount());
    root = createRoot(host);
    open(routine);
    openAll();
    expect(modelPicker()).toBeNull();
    click(botButton("Bea"));
    const choice = modelPicker()!.querySelector("select")!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(choice, "specific");
      choice.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const body = await save();
    expect(body.botIds).toEqual([]);
    expect(body.modelSelection).toEqual({ instanceId: "claude", model: "fake" });
  });

  it("keeps every bot when saved from one bot's settings, where the picker is locked", async () => {
    open(routine, "atlas");
    const body = await save();
    expect(body.botId).toBe("atlas");
    expect(body).not.toHaveProperty("botIds");
  });

  it("offers no one-bot-only options in a locked editor while the routine keeps other bots", () => {
    const options = () => [...host.querySelectorAll("option")].map((option) => option.textContent);
    const openAll = () => click([...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "More options")!);
    open(routine, "atlas");
    openAll();
    expect(options()).not.toContain("When my AI limit resets");
    expect(host.textContent).not.toContain("Keep one conversation per routine");
    flushSync(() => root.unmount());
    root = createRoot(host);
    open({ ...routine, botIds: undefined }, "atlas");
    openAll();
    expect(options()).toContain("When my AI limit resets");
    expect(host.textContent).toContain("Keep one conversation per routine");
  });

  it("offers the cloud desktop in a locked editor only when every bot the routine keeps can run there", () => {
    const engine = (instanceId: string, computerMcp: boolean) => ({ instanceId, driverKind: "claude", snapshot: { state: "available" }, capabilities: { computerMcp } });
    const cloudButton = () => [...host.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Cloud desktop"))!;
    const openAll = () => click([...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "More options")!);
    fixture.state = { config: { box: { configured: true } }, instances: [engine("claude", true), engine("plain", false)] };
    const withBea = (instanceId: string) => [bots[0]!, { ...bots[1]!, modelSelection: { instanceId, model: "fake" } }, bots[2]!];
    flushSync(() => root.render(createElement(EventEditor, { seed: { kind: "routine", at: Date.now() + 3_600_000, durationMinutes: 30, botIds: ["atlas"], routine }, bots: withBea("plain"), lockedBotId: "atlas", onClose: vi.fn(), onSavedCall: vi.fn() })));
    openAll();
    expect(cloudButton().disabled).toBe(true);
    flushSync(() => root.render(createElement(EventEditor, { seed: { kind: "routine", at: Date.now() + 3_600_000, durationMinutes: 30, botIds: ["atlas"], routine }, bots: withBea("claude"), lockedBotId: "atlas", onClose: vi.fn(), onSavedCall: vi.fn() })));
    expect(cloudButton().disabled).toBe(false);
  });

  it("makes a new routine for two bots", async () => {
    open();
    click(botButton("Bea"));
    const body = await save();
    expect(body.botId).toBe("atlas");
    expect(body.botIds).toEqual(["atlas", "bea"]);
  });
});
