// @vitest-environment happy-dom
// The model button of a My Cloud bot opened in place on this computer's page: My Cloud's models, never this computer's.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({
  advanced: false,
  instances: [] as InstanceInfo[],
  bots: [] as Bot[],
  limits: [] as unknown[],
  dispatch: vi.fn(),
  api: vi.fn(),
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({ state: { instances: fixture.instances, bots: fixture.bots, modelVariantSessions: {}, config: {}, settingsOpen: false, computerOpen: false }, dispatch: fixture.dispatch }),
}));
vi.mock("@/state/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/state/api")>()), api: fixture.api }));
vi.mock("@/lib/limit-resets", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/limit-resets")>()), useEngineLimits: () => fixture.limits as never, loadLimits: async () => {} }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: () => {} }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

const { PlacedModelPill } = await import("./PlacedBotMenu");
const { resetPlaceModelsForTest } = await import("@/lib/place-models");
const { UsageBars } = await import("./EngineUsage");

type Option = InstanceInfo["models"]["options"][number];
const engine = (instanceId: string, driverKind: string, displayName: string, options: Option[]): InstanceInfo => ({
  instanceId, driverKind, displayName, access: "subscription", snapshot: { state: "available", authenticated: true },
  models: { default: options[0]!.id, options }, capabilities: { effortLevels: ["low", "high"] },
});
/** My Cloud's engines, as this computer's server hands them over: its own ids, which this computer's engines share. */
const cloudEngines = [
  engine("claude", "claudeAgent", "Claude", [{ id: "cloud-opus", label: "Cloud Opus" }, { id: "cloud-sonnet", label: "Cloud Sonnet" }]),
  engine("codex", "codex", "ChatGPT", [{ id: "cloud-gpt", label: "Cloud GPT" }]),
];
const scout = (patch: Partial<Bot> = {}): Bot => ({
  id: "cloud:scout", threadId: "cloud:t1", name: "Scout", title: "", description: "", notifications: false,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "claude", model: "cloud-opus" }, ...patch,
});

let host: HTMLDivElement, root: Root;
const render = (bot = scout(), quiet = false) => flushSync(() => root.render(createElement(PlacedModelPill, { bot, quiet })));
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const pill = () => host.querySelector<HTMLButtonElement>("[data-placed-model]")!;
const menu = () => document.querySelector<HTMLElement>("[data-model-picker-content]");
const open = async () => { flushSync(() => pill().click()); await settle(); };
/** Advanced mode lists one engine at a time: its button down the side shows that engine's models. */
const engineTab = (name: string) => { const tab = menu()!.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`); if (tab) flushSync(() => tab.click()); };
const row = (text: string) => [...menu()!.querySelectorAll<HTMLButtonElement>("[data-menu-row]")].find((button) => button.textContent?.includes(text))!;

beforeEach(() => {
  localStorage.clear();
  resetPlaceModelsForTest();
  fixture.advanced = false;
  fixture.bots = [];
  // This computer has an engine of the same id, with models and usage of its own.
  fixture.instances = [engine("claude", "claudeAgent", "Claude", [{ id: "local-opus", label: "Local Opus" }])];
  fixture.limits = [{ engine: "claude", usedPercent: 91, blocked: false, resetsAt: null, windows: [] }];
  fixture.dispatch.mockReset();
  fixture.api.mockReset();
  fixture.api.mockImplementation(async (path: string) => {
    if (path === "/api/places/cloud/models") return { instances: structuredClone(cloudEngines) };
    throw new Error(`unexpected ${path}`);
  });
  document.documentElement.dataset.reducedMotion = "true";
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

it("keeps the keyboard focus in the menu when the full list opens and folds", async () => {
  fixture.advanced = true;
  const older = engine("claude", "claudeAgent", "Claude", [{ id: "cloud-opus", label: "Cloud Opus" }, { id: "cloud-old", label: "Cloud Old", older: true }]);
  fixture.api.mockImplementation(async () => ({ instances: [older] }));
  render(scout(), true);
  await settle();
  await open();
  expect(row("Cloud Old")).toBeUndefined();
  row("Show all").focus();
  flushSync(() => row("Show all").click());
  expect(row("Cloud Old")).toBeDefined();
  expect(document.activeElement).toBe(row("Show suggested"));
  flushSync(() => row("Show suggested").click());
  expect(row("Cloud Old")).toBeUndefined();
  expect(document.activeElement).toBe(row("Show all"));
});

describe.each([["Simple", false], ["Advanced", true]])("a My Cloud bot's model button in %s mode", (_mode, advanced) => {
  beforeEach(() => { fixture.advanced = advanced; });

  it("lists My Cloud's models under My Cloud's name and icon, and none of this computer's", async () => {
    render(scout(), advanced);
    await settle();
    expect(fixture.api).toHaveBeenCalledWith("/api/places/cloud/models", { background: true });
    expect(fixture.api.mock.calls.every(([, init]) => init?.background === true)).toBe(true);
    expect(pill().disabled).toBe(false);
    expect(pill().textContent).toContain("Cloud Opus");
    expect(pill().querySelector("svg.lucide-cloud")).not.toBeNull();
    await open();
    const shown = menu()!;
    expect(shown.dataset.placedModels).toBe("cloud");
    const whose = shown.querySelector("[data-placed-models-of]")!;
    expect(whose.textContent).toBe("My Cloud's models, with its own sign-ins");
    expect(whose.querySelector("svg.lucide-cloud")).not.toBeNull();
    expect(shown.textContent).toContain("Cloud Sonnet");
    expect(shown.textContent).not.toContain("Local Opus");
    engineTab("OpenAI");
    expect(shown.textContent).toContain("Cloud GPT");
    expect(shown.textContent).not.toContain("Local Opus");
    expect(shown.querySelector("[data-simple-model-menu]") === null).toBe(advanced);
    // Nothing that manages engines, signs in or shows this computer's usage for an engine of the same id.
    for (const gone of ["[data-simple-manage]", "[data-simple-set-up]", "[data-simple-sign-in]", "[data-usage-menu]", "[data-model-refresh]", "[data-model-add-api-keys]", "[data-rail-add-api-key]", "[data-model-glm-setup]", "[data-model-local-entry]"]) expect(shown.querySelector(gone), gone).toBeNull();
    expect(host.querySelector("[data-usage-glyph], [data-usage-ring]")).toBeNull();
  });

  it("sets the conversation's model on My Cloud, by the engine id My Cloud knows", async () => {
    render(scout(), advanced);
    await settle();
    await open();
    engineTab("OpenAI");
    flushSync(() => row("Cloud GPT").click());
    await settle();
    expect(fixture.dispatch).toHaveBeenCalledTimes(1);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "setModel", botId: "cloud:scout", threadId: "cloud:t1", updateBotDefault: false, selection: { instanceId: "codex", model: "cloud-gpt" } });
    expect(menu()).toBeNull();
    expect(fixture.api.mock.calls.every(([path]) => path === "/api/places/cloud/models")).toBe(true);
  });

  it("is the plain pill, with My Cloud's icon and where the model is changed, while My Cloud has no list to give", async () => {
    for (const answer of [() => Promise.reject(Object.assign(new Error("asleep"), { status: 503, body: { code: "place_asleep" } })),
      () => Promise.reject(Object.assign(new Error("old"), { status: 404, body: { code: "place_unsupported" } })), () => Promise.resolve({ instances: [] }), () => Promise.resolve(null)]) {
      resetPlaceModelsForTest();
      fixture.api.mockImplementation(answer);
      render(scout({ threadId: `cloud:t${Math.random()}` }), advanced);
      await settle();
      expect(pill().disabled).toBe(true);
      expect(pill().textContent).toBe("cloud-opus");
      expect(pill().title).toBe("This bot's model is changed on My Cloud's page.");
      expect(pill().querySelector("svg.lucide-cloud")).not.toBeNull();
      flushSync(() => pill().click());
      expect(menu()).toBeNull();
    }
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
});

describe("a My Cloud bot's model button", () => {
  it("goes back to the plain pill when My Cloud stops answering, and comes back when the conversation's turn ends", async () => {
    render();
    await settle();
    expect(pill().disabled).toBe(false);
    fixture.api.mockImplementation(() => Promise.reject(new Error("offline")));
    render(scout({ threadId: "cloud:t2" }));
    await settle();
    expect(pill().title).toBe("This bot's model is changed on My Cloud's page.");
    // The person's send wakes My Cloud: nothing is read while the turn runs, and the list is read when it ends.
    fixture.api.mockClear();
    fixture.api.mockImplementation(async () => ({ instances: structuredClone(cloudEngines) }));
    render(scout({ threadId: "cloud:t2", busy: true }));
    await settle();
    expect(fixture.api).not.toHaveBeenCalled();
    expect(pill().disabled).toBe(true);
    render(scout({ threadId: "cloud:t2", busy: false }));
    await settle();
    expect(pill().disabled).toBe(false);
    expect(pill().title).toContain("My Cloud's models");
  });

  it("keeps the list it shows when My Cloud fell asleep since: the menu opens, and the pick is what wakes it", async () => {
    render();
    await settle();
    fixture.api.mockImplementation(() => Promise.reject(Object.assign(new Error("asleep"), { status: 503, body: { code: "place_asleep" } })));
    await open();
    await settle();
    expect(menu()).not.toBeNull();
    flushSync(() => row("Cloud Sonnet").click());
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "setModel", selection: { instanceId: "claude", model: "cloud-sonnet" } }));
  });

  it("stays shut while the conversation works", async () => {
    render();
    await settle();
    render(scout({ busy: true }));
    expect(pill().disabled).toBe(true);
    expect(pill().textContent).toContain("Cloud Opus");
    flushSync(() => pill().click());
    expect(menu()).toBeNull();
  });

  it("sets a thinking level on My Cloud's model, and offers the bot's own model to a conversation that left it", async () => {
    fixture.bots = [scout({ modelSelection: { instanceId: "codex", model: "cloud-gpt" }, tasks: [{ threadId: "cloud:t1", title: "Flats", createdAt: 1, modelSelection: { instanceId: "claude", model: "cloud-opus" }, followsBotModel: false }] })];
    render(fixture.bots[0]);
    await settle();
    expect(pill().textContent).toContain("Cloud Opus");
    await open();
    flushSync(() => menu()!.querySelector<HTMLButtonElement>("[data-follow-bot-model]")!.click());
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "setModel", updateBotDefault: false, selection: { instanceId: "codex", model: "cloud-gpt" } }));
    await open();
    flushSync(() => [...menu()!.querySelectorAll<HTMLButtonElement>("[data-effort-pill]")].find((button) => button.textContent === "High")!.click());
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: { instanceId: "claude", model: "cloud-opus", effort: "high" } }));
  });

  it("sets a thinking variant on My Cloud's OpenCode model", async () => {
    const variantEngine = { ...engine("opencodeGo", "opencodeGo", "OpenCode", [{ id: "cloud-deepseek", label: "Cloud DeepSeek",
      variants: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }]), capabilities: { modelVariants: true } };
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/places/cloud/models") return { instances: [structuredClone(variantEngine)] };
      throw new Error(`unexpected ${path}`);
    });
    render(scout({ modelSelection: { instanceId: "opencodeGo", model: "cloud-deepseek" } }));
    await settle();
    await open();
    flushSync(() => [...menu()!.querySelectorAll<HTMLButtonElement>("[data-variant-pill]")]
      .find((button) => button.dataset.variantPill === "high")!.click());
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      selection: { instanceId: "opencodeGo", model: "cloud-deepseek", variant: "high" },
    }));
  });

  it("keeps the reset for a saved variant the place no longer offers", async () => {
    const variantEngine = { ...engine("opencodeGo", "opencodeGo", "OpenCode", [{ id: "cloud-deepseek", label: "Cloud DeepSeek",
      variants: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }]), capabilities: { modelVariants: true } };
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/places/cloud/models") return { instances: [structuredClone(variantEngine)] };
      throw new Error(`unexpected ${path}`);
    });
    render(scout({ modelSelection: { instanceId: "opencodeGo", model: "cloud-deepseek", variant: "gone" } }));
    await settle();
    await open();
    flushSync(() => menu()!.querySelector<HTMLButtonElement>("[data-effort-auto]")!.click());
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      selection: { instanceId: "opencodeGo", model: "cloud-deepseek" },
    }));
  });

  it("shows a saved variant the place no longer offers in the Advanced selector, with the session choice clearable", async () => {
    fixture.advanced = true;
    const variantEngine = { ...engine("opencodeGo", "opencodeGo", "OpenCode", [{ id: "cloud-deepseek", label: "Cloud DeepSeek" }]), capabilities: { modelVariants: true } };
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/places/cloud/models") return { instances: [structuredClone(variantEngine)] };
      throw new Error(`unexpected ${path}`);
    });
    render(scout({ modelSelection: { instanceId: "opencodeGo", model: "cloud-deepseek", variant: "gone" } }));
    await settle();
    await open();
    const select = menu()!.querySelector<HTMLSelectElement>('select[aria-label="Reasoning variant"]')!;
    expect(select).not.toBeNull();
    expect(select.value).toBe("gone");
    expect([...select.options].some((option) => option.value === "gone" && option.disabled)).toBe(true);
    select.value = "";
    flushSync(() => select.dispatchEvent(new Event("change", { bubbles: true })));
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      selection: { instanceId: "opencodeGo", model: "cloud-deepseek" },
    }));
  });

  it("dots a signed-out engine of the place in Advanced only where the bot open here is set to run on it", async () => {
    fixture.advanced = true;
    const out = cloudEngines.map((entry) => ({ ...entry, snapshot: { state: "available" as const, authenticated: false } }));
    fixture.api.mockImplementation(async () => ({ instances: structuredClone(out) }));
    const dotted = () => [...menu()!.querySelectorAll("button[aria-pressed]")].filter((button) => button.querySelector(".bg-warning.ring-menu")).map((button) => button.getAttribute("aria-label"));
    fixture.bots = [scout()];
    render();
    await settle();
    await open();
    expect(dotted()).toEqual(["Claude"]);
    fixture.bots = [scout({ fallback: [{ instanceId: "codex", model: "cloud-gpt" }] })];
    render(scout({ fallback: [{ instanceId: "codex", model: "cloud-gpt" }] }));
    expect(dotted(), "its backup counts too").toEqual(["Claude", "OpenAI"]);
  });

  it("offers only the same kind of engine under Custom approvals, where another kind needs My Cloud's own confirmation", async () => {
    render(scout({ approvalMode: "custom" } as Partial<Bot>));
    await settle();
    await open();
    expect(menu()!.textContent).toContain("Cloud Sonnet");
    expect(menu()!.textContent).not.toContain("Cloud GPT");
  });

  it("shows this computer's usage for this computer's engine, which is what a place's engine must never match", () => {
    flushSync(() => root.render(createElement(UsageBars, { engine: "claude" })));
    expect(host.innerHTML).not.toBe("");
    flushSync(() => root.render(createElement(UsageBars, { engine: "cloud:claude" })));
    expect(host.innerHTML).toBe("");
  });
});
