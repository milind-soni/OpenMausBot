// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { forgetFavoriteModelsForTest } from "@/lib/favorite-models";
import { forgetHiddenModelsForTest } from "@/lib/hidden-models";

const fixture = vi.hoisted(() => ({
  advanced: false,
  instances: [] as InstanceInfo[],
  bots: [] as Bot[],
  dispatch: vi.fn(),
  refreshModels: vi.fn(() => Promise.resolve()),
  refreshInstances: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({
    state: { instances: fixture.instances, bots: fixture.bots, modelVariantSessions: {}, config: {} },
    dispatch: fixture.dispatch,
    refreshInstances: fixture.refreshInstances,
    refreshModels: fixture.refreshModels,
  }),
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: () => {} }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

const { ModelPicker } = await import("./ModelPicker");

type Option = InstanceInfo["models"]["options"][number];
const options: Option[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
];
const claude: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
  snapshot: { state: "available", version: "2.1.300", authenticated: true },
  models: { default: options[0]!.id, options },
  capabilities: { effortLevels: ["low", "medium", "high"] },
};
const scout: Bot = {
  id: "scout", threadId: "thread-scout", name: "Scout", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
};

let host: HTMLDivElement;
let root: Root;
const menu = () => document.querySelector<HTMLElement>("[data-model-picker-content]");
const focused = () => document.activeElement as HTMLElement | null;
const press = (key: string, target: Element | null = focused()) => {
  flushSync(() => target!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
};
const render = (bot: Bot = scout) => flushSync(() => root.render(createElement(ModelPicker, { bot, threadId: bot.threadId })));
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const open = async () => {
  const chip = host.querySelector<HTMLButtonElement>('[data-tour="model"]')!;
  chip.focus();
  press("ArrowDown", chip);
  await settle();
  const models = menu()?.querySelector<HTMLButtonElement>('[data-simple-go="model"]');
  if (models) {
    press("Enter", models);
    await settle();
  }
};
const modelRow = (name: string) => [...document.querySelectorAll<HTMLElement>("[data-menu-row]")]
  .find((row) => row.textContent?.includes(name));
const hide = (instanceId: string, model: string) => [...document.querySelectorAll<HTMLButtonElement>("[data-model-hide]")]
  .find((button) => button.dataset.hiddenKey === `${instanceId}\n${model}`);
const typeInto = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
};

beforeEach(() => {
  localStorage.clear();
  forgetFavoriteModelsForTest();
  forgetHiddenModelsForTest();
  fixture.advanced = false;
  fixture.instances = [claude];
  fixture.bots = [];
  fixture.dispatch.mockReset();
  document.documentElement.dataset.reducedMotion = "true";
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  render();
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  forgetHiddenModelsForTest();
});

describe("hiding models from the picker", () => {
  it("hides a model from the Simple picker and restores it from Hidden models", async () => {
    await open();
    expect(modelRow("Sonnet 5.5")).toBeDefined();
    expect(modelRow("Opus 5.5")?.querySelector("[data-model-hide]")).toBeNull();
    const sonnetHide = hide("claude", "claude-sonnet-5-5")!;
    sonnetHide.focus();
    flushSync(() => sonnetHide.click());
    await settle();
    expect(modelRow("Sonnet 5.5")).toBeUndefined();
    expect(menu()!.contains(focused())).toBe(true);
    expect(JSON.parse(localStorage.getItem("omb-hidden-models") ?? "[]")).toEqual(["claude\nclaude-sonnet-5-5"]);
    const toggle = document.querySelector<HTMLButtonElement>("[data-simple-hidden-toggle]")!;
    expect(toggle.textContent).toContain("Hidden models (1)");
    flushSync(() => toggle.click());
    expect(modelRow("Sonnet 5.5")).toBeDefined();
    const sonnetShow = hide("claude", "claude-sonnet-5-5")!;
    sonnetShow.focus();
    flushSync(() => sonnetShow.click());
    await settle();
    expect(modelRow("Sonnet 5.5")).toBeDefined();
    expect(menu()!.contains(focused())).toBe(true);
    expect(document.querySelector("[data-simple-hidden-toggle]")).toBeNull();
  });

  it("does the same in the Advanced picker and moves across the row's star and hide buttons with the arrows", async () => {
    fixture.advanced = true;
    render();
    await open();
    const row = modelRow("Sonnet 5.5")!;
    row.focus();
    press("ArrowRight");
    expect(focused()?.matches("[data-model-favorite]")).toBe(true);
    press("ArrowRight");
    expect(focused()?.matches("[data-model-hide]")).toBe(true);
    press("ArrowLeft");
    expect(focused()?.matches("[data-model-favorite]")).toBe(true);
    press("ArrowLeft");
    expect(focused()).toBe(row);
    const sonnetHide = hide("claude", "claude-sonnet-5-5")!;
    sonnetHide.focus();
    flushSync(() => sonnetHide.click());
    await settle();
    expect(modelRow("Sonnet 5.5")).toBeUndefined();
    expect(menu()!.contains(focused())).toBe(true);
    const toggle = document.querySelector<HTMLButtonElement>("[data-hidden-toggle]")!;
    expect(toggle.textContent).toContain("Hidden models (1)");
    flushSync(() => toggle.click());
    expect(modelRow("Sonnet 5.5")).toBeDefined();
    const sonnetShow = hide("claude", "claude-sonnet-5-5")!;
    sonnetShow.focus();
    flushSync(() => sonnetShow.click());
    await settle();
    expect(modelRow("Sonnet 5.5")).toBeDefined();
    expect(menu()!.contains(focused())).toBe(true);
    expect(document.querySelector("[data-hidden-toggle]")).toBeNull();
  });

  it("keeps the search box while a query filters and models are hidden", async () => {
    const many: Option[] = Array.from({ length: 7 }, (_, index) => ({ id: `model-${index}`, label: `Model ${index}` }));
    fixture.advanced = true;
    fixture.instances = [{ ...claude, models: { default: "model-0", options: many } }];
    render({ ...scout, modelSelection: { instanceId: "claude", model: "model-0" } });
    await open();
    const search = menu()!.querySelector<HTMLInputElement>("[data-menu-search]")!;
    typeInto(search, "model");
    for (const id of ["model-1", "model-2", "model-3"]) {
      flushSync(() => hide("claude", id)!.click());
      await settle();
    }
    expect(menu()!.querySelector<HTMLInputElement>("[data-menu-search]")?.value).toBe("model");
    expect(modelRow("Model 4")).toBeDefined();
  });

  it("still offers the local-models pane when every custom model is hidden, without claiming there are none", async () => {
    fixture.advanced = true;
    const codex: InstanceInfo = {
      instanceId: "codex", driverKind: "codex", displayName: "Codex", access: "subscription",
      snapshot: { state: "available", version: "1.0.0", authenticated: true },
      models: {
        default: "gpt-5.6",
        options: [
          { id: "gpt-5.6", label: "GPT-5.6" },
          { id: "local-1", label: "Local One", custom: true },
          { id: "local-2", label: "Local Two", custom: true },
        ],
      },
    };
    fixture.instances = [codex];
    localStorage.setItem("omb-hidden-models", JSON.stringify(["codex\nlocal-1", "codex\nlocal-2"]));
    forgetHiddenModelsForTest();
    render({ ...scout, modelSelection: { instanceId: "codex", model: "gpt-5.6" } });
    await open();
    const entry = menu()!.querySelector<HTMLButtonElement>("[data-model-local-entry]")!;
    expect(entry).not.toBeNull();
    flushSync(() => entry.click());
    await settle();
    expect(menu()!.textContent).not.toContain("No local models found");
    expect(document.querySelector("[data-hidden-toggle]")?.textContent).toContain("Hidden models (2)");
  });

  it("filters the hidden-models section by the search query", async () => {
    const many: Option[] = Array.from({ length: 7 }, (_, index) => ({ id: `model-${index}`, label: `Model ${index}` }));
    fixture.advanced = true;
    fixture.instances = [{ ...claude, models: { default: "model-0", options: many } }];
    render({ ...scout, modelSelection: { instanceId: "claude", model: "model-0" } });
    await open();
    flushSync(() => hide("claude", "model-1")!.click());
    await settle();
    typeInto(menu()!.querySelector<HTMLInputElement>("[data-menu-search]")!, "model-2");
    expect(document.querySelector("[data-hidden-toggle]")).toBeNull();
    typeInto(menu()!.querySelector<HTMLInputElement>("[data-menu-search]")!, "model-1");
    const toggle = document.querySelector<HTMLButtonElement>("[data-hidden-toggle]")!;
    expect(toggle.textContent).toContain("Hidden models (1)");
    flushSync(() => toggle.click());
    expect(modelRow("Model 1")).toBeDefined();
  });

  it("shows the no-match state instead of a blank list for a hidden-only custom catalog under a query", async () => {
    fixture.advanced = true;
    const custom = Array.from({ length: 7 }, (_, index) => ({ id: `local-${index}`, label: `Local ${index}`, custom: true }));
    const codex: InstanceInfo = {
      instanceId: "codex", driverKind: "codex", displayName: "Codex", access: "subscription",
      snapshot: { state: "available", version: "1.0.0", authenticated: true },
      models: { default: "gpt-5.6", options: [{ id: "gpt-5.6", label: "GPT-5.6" }, ...custom] },
    };
    fixture.instances = [codex];
    const bot = { ...scout, modelSelection: { instanceId: "codex", model: "gpt-5.6" } };
    render(bot);
    await open();
    flushSync(() => menu()!.querySelector<HTMLButtonElement>("[data-model-local-entry]")!.click());
    await settle();
    typeInto(menu()!.querySelector<HTMLInputElement>("[data-menu-search]")!, "zzzz");
    localStorage.setItem("omb-hidden-models", JSON.stringify(custom.map((option) => `codex\n${option.id}`)));
    forgetHiddenModelsForTest();
    render(bot);
    await settle();
    expect(menu()!.textContent).toContain("Nothing matches");
    expect(menu()!.textContent).not.toContain("No local models found");
    typeInto(menu()!.querySelector<HTMLInputElement>("[data-menu-search]")!, "");
    expect(document.querySelector("[data-hidden-toggle]")?.textContent).toContain("Hidden models (7)");
  });

  it("keeps a disabled row's hide button reachable and moves down from it", async () => {
    fixture.advanced = true;
    fixture.instances = [claudeWith([options[0]!, { ...options[1]!, orgBlocked: true }, options[2]!])];
    render();
    await open();
    press("ArrowDown");
    expect(focused()?.matches("[data-model-favorite]")).toBe(true);
    press("ArrowRight");
    expect(focused()?.matches("[data-model-hide]")).toBe(true);
    press("ArrowDown");
    expect(focused()?.matches("[data-menu-row]")).toBe(true);
    expect(focused()?.textContent).toContain("Haiku 5.5");
  });
});

function claudeWith(list: Option[]): InstanceInfo {
  return { ...claude, models: { default: list[0]!.id, options: list } };
}
