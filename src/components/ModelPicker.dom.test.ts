// @vitest-environment happy-dom
// The Simple model menu in a real DOM, where effects run, focus moves and the menu floats in a portal.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { forgetFavoriteModelsForTest, toggleFavoriteModel } from "@/lib/favorite-models";

const fixture = vi.hoisted(() => ({
  advanced: false,
  ownerOrAdmin: true as boolean | null,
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
vi.mock("@/lib/limit-resets", async (original) => ({
  ...await original<typeof import("@/lib/limit-resets")>(),
  useEngineLimits: () => [],
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.ownerOrAdmin }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

const { ModelPicker } = await import("./ModelPicker");

type Option = InstanceInfo["models"]["options"][number];
const claude = (options: Option[], authenticated = true): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
  snapshot: { state: "available", version: "2.1.300", authenticated },
  models: { default: options[0]!.id, options },
  capabilities: { effortLevels: ["low", "medium", "high"] },
});
const three: Option[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
];
const scout = (model = "claude-opus-5-5"): Bot => ({
  id: "scout", threadId: "thread-scout", name: "Scout", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "claude", model },
});
const numbered = (count: number): Option[] => Array.from({ length: count }, (_, index) => ({ id: `model-${index}`, label: `Model ${index}` }));
/** The thread runs `threadModel` on its own; the bot's own model is `botModel`; `others` threads keep their own models too. */
function ownModelThread(threadModel: string, botModel: string, others: Array<[string, string]> = []): Bot {
  const own = (threadId: string, model: string) => ({ threadId, title: threadId, createdAt: 1, modelSelection: { instanceId: "claude", model }, followsBotModel: false });
  fixture.bots = [{ ...scout(botModel), tasks: [own("thread-scout", threadModel), ...others.map(([threadId, model]) => own(threadId, model))] }];
  return scout(threadModel);
}

let host: HTMLDivElement;
let root: Root;
const parentKey = vi.fn();
const render = (bot = scout()) => flushSync(() => root.render(createElement("div", { onKeyDown: (event: { key: string }) => parentKey(event.key) },
  createElement(ModelPicker, { bot, threadId: bot.threadId }))));
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const chip = () => host.querySelector<HTMLButtonElement>('[data-tour="model"]')!;
const menu = () => document.querySelector<HTMLElement>("[data-model-picker-content]");
const focused = () => document.activeElement as HTMLElement | null;
const press = (key: string, target: Element | null = focused(), init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  flushSync(() => target!.dispatchEvent(event));
  return event;
};
const type = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
};
const openMain = async (key: "ArrowDown" | "click") => {
  chip().focus();
  if (key === "click") flushSync(() => chip().click());
  else press(key, chip());
  await settle();
};
/** Opens the picker and, in Simple mode, goes on from its first page to the page of models. */
const openWith = async (key: "ArrowDown" | "click") => {
  await openMain(key);
  const models = menu()?.querySelector<HTMLButtonElement>('[data-simple-go="model"]');
  if (!models) return;
  if (key === "click") flushSync(() => models.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
  else press("Enter", models);
  await settle();
};

beforeEach(() => {
  localStorage.clear();
  forgetFavoriteModelsForTest();
  fixture.advanced = false;
  fixture.ownerOrAdmin = true;
  fixture.bots = [];
  fixture.instances = [claude(three)];
  fixture.dispatch.mockReset();
  parentKey.mockReset();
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
});

it("requests Claude gateway discovery on Refresh, never on opening the picker", async () => {
  fixture.advanced = true;
  fixture.refreshModels.mockClear();
  fixture.instances = [{
    ...claude(three), access: "custom",
    claudeEndpoint: {
      baseUrl: "https://gateway.example", models: three.map(option => option.id), tokenSaved: true,
      cacheKeepWarm: false, opusModel: "", sonnetModel: "", haikuModel: "", smallFastModel: "",
    },
  }];
  render();
  await openWith("click");
  expect(fixture.refreshModels).not.toHaveBeenCalledWith("claude", true);
  fixture.refreshModels.mockRejectedValueOnce(new Error("Gateway busy"));
  menu()!.querySelector<HTMLButtonElement>("[data-model-refresh]")!.click();
  await settle();
  expect(fixture.refreshModels).toHaveBeenLastCalledWith("claude", true);
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "error", message: "Gateway busy" });
});

describe("choosing a model with the keyboard", () => {
  it("opens from the chip, starts on the current model, moves with the arrows and picks with Enter", async () => {
    fixture.instances = [{ ...claude(three), capabilities: {} }];
    render();
    await openWith("ArrowDown");
    expect(menu()).not.toBeNull();
    expect(host.contains(menu())).toBe(false);
    expect(focused()?.hasAttribute("data-current-model")).toBe(true);
    expect(chip().getAttribute("aria-expanded")).toBe("true");

    press("ArrowDown");
    expect(focused()?.textContent).toBe("Sonnet 5.5");
    press("ArrowDown");
    expect(focused()?.textContent).toBe("Haiku 5.5");
    press("ArrowUp");
    press("Enter");
    await settle();

    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", selection: expect.objectContaining({ model: "claude-sonnet-5-5" }),
    }));
    expect(menu()).toBeNull();
    expect(focused()).toBe(chip());
  });

  it("closes on Enter right after opening, from the checked row it starts on, changing nothing", async () => {
    render(ownModelThread("claude-sonnet-5-5", "claude-opus-5-5", [["kept", "claude-haiku-5-5"]]));
    await openWith("ArrowDown");
    expect(focused()?.hasAttribute("data-current-model")).toBe(true);
    press("Enter");
    await settle();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(menu()).toBeNull();
    expect(focused()).toBe(chip());
    expect(document.querySelector("[data-thread-models-notice]")).toBeNull();
  });

  it("keeps a Space inside a name being typed, instead of pressing the row it has reached", async () => {
    render(scout("claude-sonnet-5-5"));
    await openWith("click");
    press("o");
    expect(focused()?.textContent).toBe("Opus 5.5");
    press("p");
    expect(press(" ").defaultPrevented).toBe(true);
    expect(focused()?.textContent).toBe("Opus 5.5");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });

  it("wraps around the rows, and jumps to a row by the letters typed", async () => {
    await openWith("click");
    press("ArrowUp");
    expect(focused()?.hasAttribute("data-simple-back")).toBe(true);
    press("ArrowUp");
    expect(focused()?.textContent).toBe("Haiku 5.5");
    press("ArrowDown");
    press("ArrowDown");
    expect(focused()?.hasAttribute("data-current-model")).toBe(true);
    press("h");
    expect(focused()?.textContent).toBe("Haiku 5.5");
    press("Home");
    expect(focused()?.hasAttribute("data-simple-back")).toBe(true);
    press("End");
    expect(focused()?.textContent).toBe("Haiku 5.5");
  });

  it("opens on the AI row, opens a page with the right arrow, and Escape steps back to the row it came from before closing", async () => {
    await openMain("ArrowDown");
    expect(focused()?.getAttribute("data-simple-go")).toBe("ai");
    expect(focused()?.textContent).toBe("AIClaude");
    expect(menu()!.querySelector("[data-menu-search], [data-current-model], [data-simple-manage], [data-simple-provider]")).toBeNull();
    press("ArrowDown");
    expect(focused()?.getAttribute("data-simple-go")).toBe("model");
    expect(focused()?.textContent).toBe("ModelOpus 5.5");
    press("ArrowRight");
    await settle();
    expect(menu()!.querySelector("[data-simple-page-title]")?.textContent).toBe("Claude models");
    expect(focused()?.hasAttribute("data-current-model")).toBe(true);
    expect(press("Escape").defaultPrevented).toBe(true);
    await settle();
    expect(focused()?.getAttribute("data-simple-go")).toBe("model");
    press("Escape");
    await settle();
    expect(menu()).toBeNull();
    expect(focused()).toBe(chip());
    expect(parentKey).not.toHaveBeenCalledWith("Escape");
  });

  it("switches to another AI on its default model from the AI page, back on the first page, and leaves the model alone for the AI it is on", async () => {
    const options = [{ id: "gpt-5.6-mini", label: "GPT-5.6 mini" }, { id: "gpt-5.6", label: "GPT-5.6" }];
    const codex: InstanceInfo = { instanceId: "codex", driverKind: "codex", displayName: "Codex", access: "subscription",
      snapshot: { state: "available", authenticated: true }, models: { default: "gpt-5.6", options } };
    const missing: InstanceInfo = { ...codex, instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", snapshot: { state: "available", authenticated: false } };
    fixture.instances = [claude(three), codex, missing];
    render(scout("claude-haiku-5-5"));
    await openMain("ArrowDown");
    press("Enter");
    await settle();
    expect(focused()?.getAttribute("data-simple-ai")).toBe("claude");
    expect([...menu()!.querySelectorAll("[data-simple-ai]")].map((row) => [row.textContent, row.getAttribute("aria-pressed"), row.hasAttribute("data-simple-set-up")]))
      .toEqual([["Claude", "true", false], ["OpenAI", "false", false]]);
    expect(menu()!.querySelector("[data-simple-manage]")).not.toBeNull();
    press("Enter");
    await settle();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(focused()?.getAttribute("data-simple-go")).toBe("ai");
    press("Enter");
    await settle();
    press("ArrowDown");
    press("Enter");
    await settle();
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "setModel", selection: { instanceId: "codex", model: "gpt-5.6" } }));
  });

  it("moves through the Thinking steps with the arrow keys and applies one only on Enter, staying open", async () => {
    await openMain("click");
    // The steps show at once: no row folds them away.
    expect(document.querySelector("[data-simple-thinking-toggle]")).toBeNull();
    expect(document.querySelector("[data-simple-effort]")!.closest("[hidden]")).toBeNull();
    const low = document.querySelector<HTMLElement>("[data-effort-pill]:not([data-effort-auto])")!;
    low.focus();
    press("ArrowRight");
    expect(focused()?.textContent).toBe("Medium");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    flushSync(() => focused()!.click());
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: expect.objectContaining({ effort: "medium" }) }));
    expect(menu()).not.toBeNull();
  });

  it("clears a search with Escape before closing, keeps every Escape from the panel around it, and returns focus to the chip", async () => {
    fixture.instances = [{ ...claude(numbered(14)), capabilities: {} }];
    render(scout("model-0"));
    await openWith("click");
    const search = document.querySelector<HTMLInputElement>("[data-menu-search]")!;
    expect(focused()).toBe(search);
    expect(press("Enter", search).defaultPrevented).toBe(true);
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
    type(search, "model 1");
    expect(document.querySelectorAll('[data-simple-provider] [data-menu-row]')).toHaveLength(5);
    press("Enter", search);
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: expect.objectContaining({ model: "model-1" }) }));
    await openWith("click");
    type(document.querySelector<HTMLInputElement>("[data-menu-search]")!, "model 1");
    expect(press("Escape").defaultPrevented).toBe(true);
    expect(document.querySelector<HTMLInputElement>("[data-menu-search]")!.value).toBe("");
    expect(menu()).not.toBeNull();
    press("Escape");
    await settle();
    expect(document.querySelector("[data-menu-search]")).toBeNull();
    expect(focused()?.getAttribute("data-simple-go")).toBe("model");
    press("Escape");
    await settle();
    expect(menu()).toBeNull();
    expect(focused()).toBe(chip());
    expect(parentKey).not.toHaveBeenCalledWith("Escape");
  });

  it("Enter in a search skips a blocked model's star and picks only an enabled row", async () => {
    const options = numbered(13).map((option) => option.id === "model-0"
      ? { ...option, label: "Blocked Zebra", orgBlocked: true as const }
      : option.id === "model-1" ? { ...option, label: "Enabled Zebra" } : option);
    toggleFavoriteModel("claude", "model-0");
    fixture.instances = [claude(options)];
    render(scout("model-2"));
    await openWith("click");
    const search = document.querySelector<HTMLInputElement>("[data-menu-search]")!;
    const star = () => [...document.querySelectorAll<HTMLButtonElement>("[data-model-favorite]")]
      .find((button) => button.dataset.favoriteKey === "claude\nmodel-0")!;
    type(search, "Blocked Zebra");
    expect(star().getAttribute("aria-pressed")).toBe("true");
    press("Enter", search);
    await Promise.resolve();
    expect(star().getAttribute("aria-pressed")).toBe("true");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
    type(search, "Zebra");
    press("Enter", search);
    await settle();
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: expect.objectContaining({ model: "model-1" }) }));
  });

  it("closes when Tab leaves its last stop, and hands focus back to the chip", async () => {
    await openMain("click");
    flushSync(() => document.querySelector<HTMLElement>('[data-simple-go="ai"]')!.click());
    document.querySelector<HTMLElement>("[data-simple-manage]")!.focus();
    expect(press("Tab").defaultPrevented).toBe(true);
    await settle();
    expect(menu()).toBeNull();
    expect(focused()).toBe(chip());
  });

  it("opens the full picker from a provider that needs signing in, and Escape brings the list back on that row", async () => {
    fixture.instances = [claude(three, false)];
    render();
    await openWith("click");
    const signIn = document.querySelector<HTMLElement>("[data-simple-set-up]")!;
    signIn.focus();
    press("ArrowRight");
    await settle();
    expect(document.querySelector("[data-simple-model-menu]")).toBeNull();
    expect(focused()?.hasAttribute("data-model-back")).toBe(true);
    press("Escape");
    await settle();
    expect(document.querySelector("[data-simple-model-menu]")).not.toBeNull();
    expect(focused()?.hasAttribute("data-simple-set-up")).toBe(true);

    flushSync(() => focused()!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    await settle();
    expect(document.querySelector("[data-model-back]")).not.toBeNull();
    expect(focused()).toBe(menu());
  });
});

describe("the full picker's search and the rows around it", () => {
  it.each([false, null])("limits the reset hint to this thread without confirmed admin access (%s)", async (allowed) => {
    fixture.advanced = true;
    fixture.ownerOrAdmin = allowed;
    fixture.instances = [claude(numbered(14))];
    render(ownModelThread("model-1", "model-0"));
    await openWith("click");
    expect(document.querySelector("[data-follow-bot-model]")?.textContent).toContain("Reset the model and effort for this thread.");
  });

  it("goes from the search to its first result and back, and up to the row above it, so Enter picks what was searched", async () => {
    fixture.advanced = true;
    fixture.instances = [claude(numbered(14))];
    render(ownModelThread("model-1", "model-0"));
    await openWith("click");
    const search = document.querySelector<HTMLInputElement>("[data-menu-search]")!;
    expect(focused()).toBe(search);
    type(search, "model 5");
    press("ArrowDown", search);
    expect(focused()?.textContent).toContain("Model 5");
    press("ArrowUp");
    expect(focused()).toBe(search);
    press("ArrowUp", search);
    expect(focused()?.hasAttribute("data-follow-bot-model")).toBe(true);
    expect(focused()?.textContent).toContain("Reset the model and effort for this thread and new threads.");
    press("ArrowDown");
    expect(focused()).toBe(search);
    press("ArrowDown", search);
    press("Enter");
    await settle();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({
      type: "setModel", botId: "scout", threadId: "thread-scout", updateBotDefault: false,
      selection: { instanceId: "claude", model: "model-5" },
    });
  });
});

describe("an OpenCode model typed by hand", () => {
  const typed = "venice/deepseek-v4-1-flash-uncensored";
  const opencode: InstanceInfo = {
    instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode", access: "subscription",
    snapshot: { state: "available", version: "1.19.4", authenticated: true },
    models: { default: "opencode/big-pickle", options: [
      { id: "opencode/big-pickle", label: "Zen · Big Pickle" }, { id: "venice/deepseek-v4-flash", label: "Venice · DeepSeek V4 Flash" },
    ] },
  };
  const onOpenCode = (model: string): Bot => ({ ...scout(), modelSelection: { instanceId: "opencode", model } });
  const typedRows = () => [...document.querySelectorAll<HTMLElement>("[data-menu-row]")].filter((candidate) => candidate.textContent?.includes("typed by hand"));

  it.each([false, true])("is picked from the search box (advanced: %s) and then named as typed by hand", async (advanced) => {
    fixture.advanced = advanced;
    fixture.instances = [opencode];
    render(onOpenCode("opencode/big-pickle"));
    await openWith("click");
    type(document.querySelector<HTMLInputElement>("[data-menu-search]")!, typed);
    const row = [...document.querySelectorAll<HTMLElement>("[data-menu-row]")].find((candidate) => candidate.textContent?.includes("typed by hand"))!;
    flushSync(() => row.click());
    await settle();
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "setModel", selection: { instanceId: "opencode", model: `typed::${typed}` } }));
    render(onOpenCode(`typed::${typed}`));
    expect(chip().textContent).toContain(`${typed} · typed by hand`);
  });

  it.each([false, true])("is never offered under a provider OpenCode lists no model of (advanced: %s)", async (advanced) => {
    fixture.advanced = advanced;
    fixture.instances = [opencode];
    render(onOpenCode("opencode/big-pickle"));
    await openWith("click");
    type(document.querySelector<HTMLInputElement>("[data-menu-search]")!, "chutes/deepseek-ai/DeepSeek-V4.1-Flash-1017");
    expect(typedRows()).toEqual([]);
  });
});

describe("picking a model that has reasoning levels", () => {
  for (const advanced of [false, true]) {
    it(`keeps the ${advanced ? "full" : "Simple"} menu open on the new model so its level can be set next, and Escape still closes it`, async () => {
      fixture.advanced = advanced;
      render();
      await openWith("ArrowDown");
      press("ArrowDown");
      expect(focused()?.textContent).toContain("Sonnet 5.5");
      press("Enter");
      await settle();

      expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
        type: "setModel", selection: expect.objectContaining({ model: "claude-sonnet-5-5" }),
      }));
      expect(menu()).not.toBeNull();
      expect(chip().getAttribute("aria-expanded")).toBe("true");
      expect(menu()!.querySelector(advanced ? 'select[aria-label="Reasoning effort"]' : "[data-effort-pill]")).not.toBeNull();

      // The store applies the pick; the picked row may be redrawn elsewhere, but focus stays in the menu.
      render(scout("claude-sonnet-5-5"));
      await settle();
      expect(menu()).not.toBeNull();
      expect(menu()!.contains(focused())).toBe(true);

      press("Escape");
      await settle();
      expect(menu()).toBeNull();
    });
  }
});

describe("DeepSeek thinking choices before a conversation starts", () => {
  it("offers catalog choices, saves the chosen variant, and restores it after remount without session events", async () => {
    const model = "deepseek-official/deepseek-v4-flash";
    const models = { default: model, options: [{ id: model, label: "DeepSeek V4 Flash",
      variants: ["off", "low", "high", "max"].map(id => ({ id, label: id })) }] };
    fixture.instances = [{ instanceId: "deepseek", driverKind: "deepseekAgent", displayName: "DeepSeek Harness",
      snapshot: { state: "available", authenticated: true }, capabilities: { modelVariants: true }, models }];
    const selected = { ...scout(), modelSelection: { instanceId: "deepseek", model } };
    render(selected);
    await openMain("click");
    const pills = [...document.querySelectorAll<HTMLButtonElement>("[data-variant-pill]")];
    expect(pills.map(pill => pill.textContent)).toEqual(["off", "low", "high", "max"]);
    expect(document.querySelector('[data-effort-auto="true"]')?.textContent).toBe("Use session setting");
    flushSync(() => pills.find(pill => pill.dataset.variantPill === "low")!.click());
    const saved = fixture.dispatch.mock.lastCall![0];
    expect(saved).toMatchObject({ type: "setModel", botId: selected.id, threadId: selected.threadId,
      selection: { instanceId: "deepseek", model, variant: "low" } });
    flushSync(() => root.unmount());
    root = createRoot(host);
    render({ ...selected, modelSelection: saved.selection });
    await openMain("click");
    const restored = [...document.querySelectorAll<HTMLButtonElement>("[data-variant-pill]")]
      .find(pill => pill.getAttribute("aria-pressed") === "true")!;
    expect(restored.dataset.variantPill).toBe("low");
  });
});

describe("clearing a search after a pick that keeps the menu open", () => {
  it("goes back to the first page on the picked model with focus on its row, so the next Escape still closes it", async () => {
    fixture.instances = [claude(numbered(14))];
    render(scout("model-0"));
    await openWith("click");
    const search = document.querySelector<HTMLInputElement>("[data-menu-search]")!;
    type(search, "model 13");
    press("ArrowDown", search);
    expect(focused()?.textContent).toContain("Model 13");
    press("Enter");
    await settle();
    render(scout("model-13"));
    await settle();
    expect(document.querySelector("[data-menu-search]")).toBeNull();
    expect(focused()?.getAttribute("data-simple-go")).toBe("model");
    expect(focused()?.textContent).toBe("ModelModel 13");

    press("Escape");
    await settle();
    expect(menu()).toBeNull();
  });
});

describe("the floating menu and the pointer", () => {
  it("stays open for a click inside its portal and closes for one outside, without taking focus", async () => {
    await openWith("click");
    const row = document.querySelector<HTMLElement>("[data-simple-provider] [data-menu-row]")!;
    flushSync(() => row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(menu()).not.toBeNull();
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    flushSync(() => outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    await settle();
    expect(menu()).toBeNull();
    expect(focused()).toBe(outside);
    outside.remove();
  });

  it("follows its chip to where it settles once the panel around it finishes sliding in", async () => {
    let right = 980;
    vi.spyOn(chip(), "getBoundingClientRect").mockImplementation(() =>
      ({ left: right - 80, right, top: 40, bottom: 72, width: 80, height: 32, x: right - 80, y: 40, toJSON: () => ({}) }) as DOMRect);
    await openWith("click");
    expect(menu()!.style.left).toBe(`${980 - 324}px`);
    right = 952;
    flushSync(() => chip().parentElement!.dispatchEvent(new Event("animationend", { bubbles: true })));
    expect(menu()!.style.left).toBe(`${952 - 324}px`);
    right = 900;
    flushSync(() => menu()!.dispatchEvent(new Event("animationend", { bubbles: true })));
    expect(menu()!.style.left).toBe(`${952 - 324}px`);
  });

  it("moves the keyboard highlight to the row under the mouse once the keyboard is in the list", async () => {
    await openWith("click");
    const rows = [...document.querySelectorAll<HTMLElement>("[data-simple-provider] [data-menu-row]")];
    flushSync(() => rows[1]!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" })));
    expect(focused()).toBe(rows[1]);
  });
});

describe("the full picker's frame", () => {
  it("keeps the same height when the rail switches to a provider with fewer models", async () => {
    fixture.advanced = true;
    const manyOptions = numbered(20);
    const fewOptions = numbered(2);
    const provider = (instanceId: string, displayName: string, options: Option[]): InstanceInfo => ({
      instanceId, driverKind: "openaiChat", displayName, access: "custom",
      snapshot: { state: "available", authenticated: true },
      models: { default: options[0]!.id, options },
    });
    fixture.instances = [provider("many", "Many", manyOptions), provider("few", "Few", fewOptions)];
    render({ ...scout(manyOptions[0]!.id), modelSelection: { instanceId: "many", model: manyOptions[0]!.id } });
    await openWith("click");
    const height = menu()!.style.height;
    expect(height).toMatch(/^\d+(\.\d+)?px$/);
    const few = document.querySelector<HTMLButtonElement>('button[aria-label="Few"]')!;
    flushSync(() => few.click());
    expect(menu()!.textContent).toContain("Few");
    expect(menu()!.style.height).toBe(height);
  });
});

describe("a model the organization turned off", () => {
  const blockedThree: Option[] = three.map((option) => option.id === "claude-sonnet-5-5" ? { ...option, orgBlocked: true } : option);
  const row = () => document.querySelector<HTMLButtonElement>("[data-org-blocked]")!;

  for (const advanced of [false, true]) {
    const name = advanced ? "the full picker" : "the Simple menu";
    it(`${name} keeps it visible, disabled, with the reason, and it cannot be picked`, async () => {
      fixture.advanced = advanced;
      fixture.instances = [claude(blockedThree)];
      render();
      await openWith("click");
      expect(row().disabled).toBe(true);
      expect(row().textContent).toContain("Sonnet 5.5");
      expect(row().textContent).toContain("Turned off by your organization");
      const starred = () => [...document.querySelectorAll<HTMLButtonElement>("[data-model-favorite]")]
        .find((star) => star.dataset.favoriteKey === "claude\nclaude-sonnet-5-5")!;
      expect(starred().getAttribute("aria-pressed")).toBe("false");
      flushSync(() => starred().click());
      expect(starred().getAttribute("aria-pressed")).toBe("true");
      expect(document.querySelector("[data-model-favorites]")).toBeNull();
      flushSync(() => row().click());
      await settle();
      expect(fixture.dispatch).not.toHaveBeenCalled();
      expect(menu()).not.toBeNull();
    });

    it(`${name}: the arrows go past the row and land on its star`, async () => {
      fixture.advanced = advanced;
      fixture.instances = [claude(blockedThree)];
      render();
      await openWith("ArrowDown");
      press("ArrowDown");
      expect(focused()?.hasAttribute("data-org-blocked")).toBe(false);
      expect(focused()?.matches("[data-model-favorite]")).toBe(true);
      expect(focused()?.getAttribute("aria-label")).toContain("Sonnet 5.5");
      press("ArrowDown");
      expect(focused()?.textContent).toContain("Haiku 5.5");
    });
  }

  it("the Simple menu unstars a blocked model from the keyboard without picking it", async () => {
    fixture.instances = [claude(blockedThree)];
    render();
    await openWith("ArrowDown");
    const star = () => [...document.querySelectorAll<HTMLButtonElement>("[data-model-favorite]")]
      .find((button) => button.dataset.favoriteKey === "claude\nclaude-sonnet-5-5")!;
    flushSync(() => star().click());
    await Promise.resolve();
    document.querySelector<HTMLElement>("[data-current-model]")!.focus();
    press("ArrowDown");
    expect(focused()).toBe(star());
    expect(star().getAttribute("aria-pressed")).toBe("true");
    press("Enter");
    await Promise.resolve();
    expect(star().getAttribute("aria-pressed")).toBe("false");
    press(" ");
    await Promise.resolve();
    expect(star().getAttribute("aria-pressed")).toBe("true");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(row().disabled).toBe(true);
    expect(menu()).not.toBeNull();
  });

  it("a selection the organization turned off shows on the chip and the current row", async () => {
    fixture.instances = [claude(blockedThree)];
    render(scout("claude-sonnet-5-5"));
    expect(chip().querySelector("[data-model-attention]")).not.toBeNull();
    expect(chip().title).toContain("Turned off by your organization");
    await openWith("click");
    expect(document.querySelector("[data-current-model]")?.textContent).toContain("Turned off by your organization");
  });

  it("the current row of a blocked model has nothing to set up: tapping it just closes the menu", async () => {
    fixture.instances = [claude(blockedThree)];
    render(scout("claude-sonnet-5-5"));
    await openWith("click");
    flushSync(() => document.querySelector<HTMLButtonElement>("[data-current-model]")!.click());
    await settle();
    expect(menu()).toBeNull();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("the full picker opens on a row it can focus when the selection is the blocked one", async () => {
    fixture.advanced = true;
    fixture.instances = [claude(blockedThree)];
    render(scout("claude-sonnet-5-5"));
    await openWith("ArrowDown");
    expect(focused()?.hasAttribute("data-menu-row")).toBe(true);
    expect((focused() as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("while the bot is working", () => {
  it("opens to the reasoning level only, saves a pick for the next message, and keeps the model locked", async () => {
    const busy = { ...scout(), busy: true };
    fixture.bots = [busy];
    render(busy);
    expect(chip().disabled).toBe(false);
    await openWith("click");
    const panel = menu()!.querySelector<HTMLElement>("[data-model-busy]")!;
    expect(panel.textContent).toContain("Reasoning level applies from the next message");
    expect(panel.textContent).toContain("Stop this thread's turn before changing its model");
    expect(menu()!.querySelector("[data-simple-models]")).toBeNull();
    for (const option of three) expect(menu()!.textContent).not.toContain(option.label);
    const effort = panel.querySelector<HTMLSelectElement>("select")!;
    effort.value = "high";
    flushSync(() => effort.dispatchEvent(new Event("change", { bubbles: true })));
    expect(fixture.dispatch).toHaveBeenLastCalledWith({
      type: "setModel", botId: "scout", threadId: "thread-scout",
      selection: { instanceId: "claude", model: "claude-opus-5-5", effort: "high" },
    });
  });

  it("keeps a reasoning pick on a thread with its own model to that thread, so the bot's model is not overwritten", async () => {
    const busy = { ...ownModelThread("claude-sonnet-5-5", "claude-opus-5-5"), busy: true };
    fixture.bots = fixture.bots.map((bot) => ({ ...bot, busy: true }));
    render(busy);
    await openWith("click");
    const panel = menu()!.querySelector<HTMLElement>("[data-model-busy]")!;
    const effort = panel.querySelector<HTMLSelectElement>("select")!;
    effort.value = "high";
    flushSync(() => effort.dispatchEvent(new Event("change", { bubbles: true })));
    const sent = fixture.dispatch.mock.lastCall![0];
    expect(sent).toMatchObject({ type: "setModel", botId: "scout", threadId: "thread-scout",
      selection: { instanceId: "claude", model: "claude-sonnet-5-5", effort: "high" } });
    expect(sent.updateBotDefault).toBeUndefined();
  });

  it("stays locked when the engine has no reasoning level to change", () => {
    fixture.instances = [{ ...claude(three), capabilities: {} }];
    const busy = { ...scout(), busy: true };
    fixture.bots = [busy];
    render(busy);
    expect(chip().disabled).toBe(true);
  });
});

describe("the header pill beside an open side panel", () => {
  const renderFolded = (folded: boolean) => flushSync(() => root.render(createElement(ModelPicker, { bot: scout(), threadId: "thread-scout", folded })));
  const pill = () => host.querySelector<HTMLButtonElement>("[data-model-pill]")!;

  it("folds to its AI's mark, still names the model and its reasoning, and opens the same menu", async () => {
    renderFolded(true);
    expect(pill().hasAttribute("data-folded")).toBe(true);
    expect(pill().getAttribute("aria-label")).toContain("Claude Opus 5.5");
    expect(pill().getAttribute("aria-label")).toBe(pill().title.split("\n")[0]);
    await openWith("click");
    expect(menu()).not.toBeNull();
    expect(chip().getAttribute("aria-expanded")).toBe("true");
  });

  it("opens back out to the full pill, named by its words again, when the panel closes", () => {
    renderFolded(true);
    renderFolded(false);
    expect(pill().hasAttribute("data-folded")).toBe(false);
    expect(pill().hasAttribute("aria-label")).toBe(false);
    expect(pill().textContent).toContain("Claude Opus 5.5");
  });

  it("never folds the picker that sits inside a row", () => {
    flushSync(() => root.render(createElement(ModelPicker, { bot: scout(), threadId: "thread-scout", contained: true, folded: true })));
    expect(host.querySelector("[data-model-pill]")).toBeNull();
    expect(chip().hasAttribute("aria-label")).toBe(false);
  });
});

describe("starring a model", () => {
  const showAll = () => [...document.querySelectorAll<HTMLElement>("[data-menu-row]")].find((row) => row.textContent?.includes("Show all"));
  const starFor = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("[data-model-favorite]")]
    .find((star) => star.getAttribute("aria-label")?.includes(name));

  it("moves it to the top of the open Advanced list, above the rest, without hiding the rail", async () => {
    fixture.advanced = true;
    fixture.instances = [claude(numbered(8))];
    render(scout("model-0"));
    await openWith("click");
    flushSync(() => showAll()!.click());
    const star = starFor("Model 7")!;
    expect(star.getAttribute("aria-pressed")).toBe("false");
    flushSync(() => star.click());
    const names = [...document.querySelectorAll("[data-model-list] [data-menu-row]")].map((row) => row.textContent ?? "");
    expect(names[0]).toContain("Model 7");
    expect(starFor("Model 7")!.getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector("[data-model-picker-content]")!.textContent).toContain("Cloud");
  });

  it("keeps the keyboard on a custom model's star after the row moves into Favorites", async () => {
    const options: Option[] = [
      { id: "model-0", label: "Model 0" },
      { id: "qwen", label: "Qwen 3", custom: true },
      { id: "mistral", label: "Mistral Small", custom: true },
    ];
    fixture.advanced = true;
    fixture.instances = [claude(options)];
    render(scout("model-0"));
    await openWith("click");
    flushSync(() => document.querySelector<HTMLElement>("[data-model-local-entry]")!.click());
    const star = starFor("Mistral Small")!;
    star.focus();
    flushSync(() => star.click());
    await Promise.resolve();
    const kept = starFor("Mistral Small")!;
    expect(kept.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(kept);
    const names = [...document.querySelectorAll("[data-model-list] [data-menu-row]")].map((row) => row.textContent ?? "");
    expect(names[0]).toContain("Mistral Small");
  });

  it("puts it first among its AI's models on Simple's Model page, with no Favorites group", async () => {
    fixture.instances = [claude(numbered(8))];
    render(scout("model-0"));
    await openWith("click");
    flushSync(() => document.querySelector<HTMLElement>("[data-simple-show-all]")!.click());
    flushSync(() => starFor("Model 7")!.click());
    expect(document.querySelector("[data-model-favorites]")).toBeNull();
    expect(document.querySelector("[data-simple-provider] [data-menu-row]")?.textContent).toBe("Model 7");
  });
});

describe("older models behind Show all", () => {
  const rows = () => [...document.querySelectorAll<HTMLElement>("[data-model-list] [data-menu-row]")];
  const menuRow = (text: string) => rows().find((row) => row.textContent?.includes(text));
  const olderShown = () => rows().some((row) => row.textContent?.startsWith("Claude Opus 5") && !row.textContent.includes("5.5"));

  it("offers the way back to Suggested from the full list, even when it is short", async () => {
    fixture.advanced = true;
    fixture.instances = [claude([...three, { id: "claude-opus-5", label: "Claude Opus 5", older: true }])];
    render(scout());
    await openWith("click");
    expect(olderShown()).toBe(false);
    flushSync(() => menuRow("Show all")!.click());
    expect(olderShown()).toBe(true);
    flushSync(() => menuRow("Show suggested")!.click());
    expect(olderShown()).toBe(false);
    expect(menuRow("Show all")).toBeDefined();
  });

  it("keeps the keyboard focus in the menu when the list opens and folds", async () => {
    fixture.advanced = true;
    fixture.instances = [claude([...three, { id: "claude-opus-5", label: "Claude Opus 5", older: true }])];
    render(scout());
    await openWith("click");
    menuRow("Show all")!.focus();
    flushSync(() => menuRow("Show all")!.click());
    expect(document.activeElement).toBe(menuRow("Show suggested"));
    flushSync(() => menuRow("Show suggested")!.click());
    expect(document.activeElement).toBe(menuRow("Show all"));
  });
});

it("keeps the local label and device hint for an Ollama model", async () => {
  fixture.advanced = true;
  fixture.instances = [claude([...three, { id: "ollama/llama4", label: "llama4 (Ollama)", custom: true }])];
  render(scout("ollama/llama4"));
  await openMain("click");
  expect(menu()!.textContent).toContain("Local models");
  expect(menu()!.textContent).toContain("already on your machine");
});

describe("Prime Agent in Simple and full pickers", () => {
  const prime = (authenticated: boolean | undefined): InstanceInfo => ({
    instanceId: "prime",
    driverKind: "primeAgent",
    displayName: "Prime Agent",
    access: "custom",
    install: { signInCommand: "prime-agent", command: { darwin: "install-prime", linux: "install-prime" } },
    snapshot: authenticated === undefined ? { state: "available", unverified: true } : { state: "available", version: "0.10.10", authenticated },
    modelsUnconfirmed: true,
    models: { default: "agent-default", options: [{ id: "agent-default", label: "Prime Agent default", custom: true }] },
  });

  for (const advanced of [true, false]) {
    for (const authenticated of [undefined, false, true]) {
      const status = authenticated === undefined ? "unverified" : authenticated ? "signed-in" : "signed-out";
      it(`${advanced ? "full" : "Simple"} picker ${authenticated ? "selects" : "blocks"} ${status} Prime Agent`, () => {
        fixture.advanced = advanced;
        fixture.instances = [claude(three), prime(authenticated)];
        render();
        flushSync(() => chip().click());
        if (advanced) {
          const target = menu()!.querySelector<HTMLButtonElement>('button[aria-label="Prime Agent"]')!;
          expect(target).toBeTruthy();
          flushSync(() => target.click());
        } else {
          flushSync(() => menu()!.querySelector<HTMLButtonElement>('[data-simple-go="ai"]')!.click());
        }
        const pick = advanced
          ? [...menu()!.querySelectorAll<HTMLButtonElement>("button[data-menu-row]")].find((row) => row.textContent?.includes("Prime Agent default"))
          : menu()!.querySelector<HTMLButtonElement>('[data-simple-ai="prime"]');
        if (advanced) {
          expect(menu()!.textContent).not.toContain("Local models");
          expect(menu()!.textContent).not.toContain("already on your machine");
          if (authenticated) expect(menu()!.textContent).toContain("Choose a model for this thread.");
          else expect(pick).toBeUndefined();
        }
        if (pick) flushSync(() => pick.click());
        if (authenticated === false) expect(menu()!.textContent).toContain("/login");
        if (authenticated === undefined) {
          const retry = [...menu()!.querySelectorAll("button")].find((button) => button.textContent === "Check again");
          fixture.refreshInstances.mockClear();
          flushSync(() => retry!.click());
          expect(fixture.refreshInstances).toHaveBeenCalledOnce();
        }
        const sent = fixture.dispatch.mock.calls.map((call) => call[0]).filter((action) => action?.type === "setModel").map((action) => action.selection);
        expect(sent.some((selection) => selection?.instanceId === "prime")).toBe(authenticated === true);
      });

      it(`${advanced ? "full" : "Simple"} picker ${authenticated ? "allows" : "blocks"} "Use bot's model" for ${status} Prime Agent`, async () => {
        fixture.advanced = advanced;
        fixture.instances = [claude(three), prime(authenticated)];
        const threadBot: Bot = {
          ...scout("claude-opus-5-5"),
          modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
        };
        fixture.bots = [{
          ...scout("claude-opus-5-5"),
          modelSelection: { instanceId: "prime", model: "agent-default" },
          tasks: [{
            threadId: "thread-scout", title: "thread-scout", createdAt: 1,
            modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
            followsBotModel: false,
          }],
        }];
        render(threadBot);
        await openWith("click");
        const follow = menu()!.querySelector<HTMLButtonElement>("[data-follow-bot-model]")!;
        expect(follow).toBeTruthy();
        expect(follow.disabled).toBe(!authenticated);
        flushSync(() => follow.click());
        const sent = fixture.dispatch.mock.calls.map((call) => call[0]).filter((action) => action?.type === "setModel").map((action) => action.selection);
        expect(sent.some((selection) => selection?.instanceId === "prime")).toBe(authenticated === true);
      });
    }
  }
});
