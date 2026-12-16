// @vitest-environment happy-dom
// The usage bars inside the model button, in both modes, in the narrow header and in the bot panel, and the same rows
// at the top of the open model menu, under a ring for every connected AI that reports usage.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EngineLimit } from "../../shared/limit-reset";
import type { Bot, InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({
  advanced: false,
  instances: [] as InstanceInfo[],
  api: vi.fn(async (..._args: unknown[]) => ({}) as unknown),
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({
    state: { instances: fixture.instances, bots: [], modelVariantSessions: {}, config: {} },
    dispatch: vi.fn(),
    refreshInstances: () => Promise.resolve(),
    refreshModels: () => Promise.resolve(),
  }),
  api: (...args: unknown[]) => fixture.api(...args),
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: () => {} }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

const claude: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
  snapshot: { state: "available", version: "2.1.300", authenticated: true },
  models: { default: "claude-sonnet-5", options: [{ id: "claude-sonnet-5", label: "Claude Sonnet 5" }] },
};
const student: InstanceInfo = {
  ...claude, instanceId: "student", driverKind: "codex", displayName: "student",
  snapshot: { ...claude.snapshot, authenticated: true, chatgptPlan: true, billing: "subscription" },
  models: { default: "gpt-fixture", options: [{ id: "gpt-fixture", label: "GPT fixture" }] },
};
const scout: Bot = {
  id: "scout", threadId: "thread-scout", name: "Scout", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
};
const NOW = new Date(2026, 9, 19, 10, 0, 0).getTime();
const RESET = new Date(2026, 9, 19, 15, 40, 0).getTime();
const usage = (used: number, blocked = false): EngineLimit => ({
  engine: "claude", name: "Claude", driver: "claude", window: "5-hour", usedPercent: used, resetsAt: RESET, blocked,
  windows: [{ window: "5-hour", usedPercent: used, resetsAt: RESET }, { window: "weekly", usedPercent: 12, resetsAt: RESET + 96 * 3_600_000 }],
});

const { ModelPicker } = await import("./ModelPicker");
const limits = await import("@/lib/limit-resets");

let root: Root;
let host: HTMLDivElement;
const render = (contained = false) => flushSync(() => root.render(createElement(ModelPicker, { bot: scout, threadId: scout.threadId, contained })));
const chip = () => host.querySelector<HTMLButtonElement>('[data-tour="model"]')!;
const remember = (engines: EngineLimit[]) => flushSync(() => {
  fixture.api.mockImplementation(async () => ({ checkedAt: NOW, engines }));
  limits.rememberLimits({ checkedAt: NOW, engines });
});
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  fixture.advanced = false;
  fixture.instances = [claude];
  remember([usage(38)]);
  document.documentElement.dataset.reducedMotion = "true";
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("the model button's usage bars", () => {
  for (const advanced of [false, true]) {
    it(`sit just after the model name and before the chevron, and name the usage for a screen reader (${advanced ? "Advanced" : "Simple"})`, () => {
      fixture.advanced = advanced;
      render();
      const parts = [...chip().querySelectorAll("[data-usage-bars], svg.lucide-chevron-down")];
      expect(parts.map((part) => part.hasAttribute("data-usage-bars") ? "bars" : "chevron")).toEqual(["bars", "chevron"]);
      expect(chip().textContent).toContain("Claude Sonnet 5");
      expect(chip().textContent?.indexOf("Claude Sonnet 5")).toBeLessThan(chip().textContent!.indexOf("Claude: 38% used, resets 3:40 PM"));
    });
  }

  for (const advanced of [false, true]) {
    it(`follow the bot's own engine when two engines report usage (${advanced ? "Advanced" : "Simple"})`, () => {
      fixture.advanced = advanced;
      const codex: EngineLimit = { ...usage(91), engine: "codex", name: "Codex", driver: "codex", windows: [{ window: "weekly", usedPercent: 91, resetsAt: RESET }] };
      remember([usage(38), codex]);
      flushSync(() => root.render(createElement(ModelPicker, { bot: { ...scout, modelSelection: { instanceId: "codex", model: "gpt-5" } }, threadId: scout.threadId })));
      expect(chip().querySelector("[data-usage-bars]")?.getAttribute("data-usage-bars")).toBe("near");
      expect(chip().textContent).toContain("Codex: 91% used");
      expect(chip().textContent).not.toContain("Claude: 38% used");
      render(true);
      expect(chip().querySelector("[data-usage-bars]")?.getAttribute("data-usage-bars")).toBe("fine");
      expect(chip().textContent).toContain("Claude: 38% used");
    });
  }

  it("show in Advanced's composer footer, where the model now sits, outside the narrow header's hiding", () => {
    fixture.advanced = true;
    flushSync(() => root.render(createElement(ModelPicker, { bot: scout, threadId: scout.threadId, quiet: true })));
    const bars = chip().querySelector("[data-usage-bars]");
    expect(bars?.getAttribute("data-usage-bars")).toBe("fine");
    expect(bars?.querySelector("[data-usage-glyph]")?.getAttribute("data-usage-glyph")).toBe("3");
    expect(chip().closest("[class*='@container/chathead']")).toBeNull();
    expect(chip().textContent).toContain("Claude: 38% used, resets 3:40 PM");
  });

  it("draw nothing for an engine that reports no usage", () => {
    remember([{ ...usage(0), usedPercent: null, window: null, resetsAt: null, windows: [] }]);
    render();
    expect(chip().querySelector("[data-usage-bars]")).toBeNull();
    expect(chip().textContent).toBe("Claude Sonnet 5");
  });

  it("hide in the narrow header while there is room, and widen its square to warn", () => {
    fixture.advanced = true;
    render();
    expect(chip().className).toContain("@max-4xl/chathead:has-[[data-usage-warn]]:w-auto");
    expect(chip().querySelector("[data-usage-glyph]")?.getAttribute("class")).toContain("@max-4xl/chathead:hidden");
    remember([usage(95)]);
    expect(chip().querySelector("[data-usage-warn]")).not.toBeNull();
    expect(chip().querySelector("[data-usage-glyph]")?.getAttribute("class")).not.toContain("@max-4xl/chathead:hidden");
  });

  it("keep showing in the bot panel, which has no narrow header", () => {
    fixture.advanced = true;
    render(true);
    expect(chip().className).not.toContain("has-[[data-usage-warn]]");
    expect(chip().querySelector("[data-usage-glyph]")?.getAttribute("class")).not.toContain("@max-4xl/chathead:hidden");
  });

  it("open as rows at the top of Advanced's model menu, for keyboard and touch", async () => {
    fixture.advanced = true;
    render();
    flushSync(() => chip().click());
    await settle();
    const menu = document.querySelector<HTMLElement>("[data-model-picker-content]")!;
    expect(menu.firstElementChild?.hasAttribute("data-usage-menu")).toBe(true);
    expect([...menu.querySelectorAll("[data-usage-row]")].map((row) => row.getAttribute("data-usage-row"))).toEqual(["5-hour", "weekly"]);
    flushSync(() => chip().querySelector("[data-usage-bars]")!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(document.querySelector("[data-usage-card]")).toBeNull();
  });

  it("are two small gauges on the AI row of Simple's menu and on each AI of its AI page, with the rows only at the limit", async () => {
    fixture.instances = [claude, { ...claude, instanceId: "codex", driverKind: "codex", displayName: "Codex" }];
    remember([usage(38), { ...usage(95), engine: "codex", name: "Codex", driver: "codex", window: "weekly", windows: [{ window: "weekly", usedPercent: 95, resetsAt: null }] }]);
    render();
    flushSync(() => chip().click());
    await settle();
    const menu = document.querySelector<HTMLElement>("[data-model-picker-content]")!;
    const gauges = (row: Element) => [...row.querySelectorAll("[data-usage-gauge]")].map((gauge) => [gauge.getAttribute("data-usage-gauge"), gauge.getAttribute("data-left-tone"), gauge.getAttribute("title")]);
    expect(menu.querySelector("[data-usage-menu]")).toBeNull();
    expect(menu.querySelector("[data-usage-at-limit]")).toBeNull();
    const row = menu.querySelector<HTMLButtonElement>('[data-simple-go="ai"]')!;
    expect(gauges(row)).toEqual([
      ["short", "some", "5-hour limit · 62% left\nResets 3:40 PM"],
      ["week", "plenty", "Weekly limit · 88% left\nResets Fri 3:40 PM"],
    ]);
    expect(row.querySelector<HTMLElement>('[data-usage-gauge="short"] [style]')!.style.width).toBe("62%");
    expect(row.querySelector<HTMLElement>('[data-usage-gauge="week"] [style]')!.style.width).toBe("88%");
    expect([...row.querySelectorAll("[data-usage-gauge] [aria-hidden]")].map((node) => node.textContent).filter(Boolean), "each bar says which limit it is").toEqual(["5h", "Week"]);
    expect(row.querySelector('[data-usage-gauge="week"] .sr-only')?.textContent).toBe("Weekly limit · 88% left, Resets Fri 3:40 PM");
    flushSync(() => row.click());
    expect([...menu.querySelectorAll("[data-simple-ai]")].map((ai) => [ai.getAttribute("data-simple-ai"), gauges(ai).map(([kind, tone]) => `${kind} ${tone}`)]))
      .toEqual([["claude", ["short some", "week plenty"]], ["codex", ["week out"]]]);
    expect(menu.querySelector<HTMLElement>('[data-simple-ai="codex"] [data-usage-gauge="week"] [style]')!.style.width).toBe("5%");

    remember([usage(100, true)]);
    flushSync(() => menu.querySelector<HTMLButtonElement>("[data-simple-back]")!.click());
    expect(menu.querySelector("[data-usage-at-limit] [data-usage-check]")).not.toBeNull();
    expect(menu.querySelector('[data-simple-go="ai"] [data-usage-gauge="short"]')?.getAttribute("title")).toBe("5-hour limit · none left\nResets 3:40 PM");
  });

  it("leave the menu without rows for an engine with no usage", async () => {
    remember([]);
    render();
    flushSync(() => chip().click());
    await settle();
    expect(document.querySelector("[data-usage-menu]")).toBeNull();
  });
});

describe("the model menu's usage rings", () => {
  const other = (engine: string, name: string, used: number, blocked = false): EngineLimit =>
    ({ ...usage(used, blocked), engine, name, driver: "codex", window: "weekly", windows: [{ window: "weekly", usedPercent: used, resetsAt: RESET }] });
  const openMenu = async () => {
    render();
    flushSync(() => chip().click());
    await settle();
    return document.querySelector<HTMLElement>("[data-model-picker-content]")!;
  };
  const rings = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLButtonElement>("[data-usage-engine]")];
  const shownRows = (menu: HTMLElement) => [...menu.querySelectorAll("[data-usage-row]")].map((row) => row.getAttribute("data-usage-row"));
  beforeEach(() => { fixture.advanced = true; });

  it("show one ring for every AI that reports usage, coloured by how much is left", async () => {
    remember([usage(38), other("codex", "Codex", 91), other("gemini", "Gemini", 100, true), { ...other("local", "Local", 0), usedPercent: null, windows: [] }]);
    const menu = await openMenu();
    expect(menu.firstElementChild?.hasAttribute("data-usage-menu")).toBe(true);
    expect(rings(menu).map((ring) => [ring.dataset.usageEngine, ring.textContent, ring.querySelector("[data-usage-ring]")?.getAttribute("data-usage-ring")]))
      .toEqual([["claude", "Claude", "fine"], ["codex", "Codex", "near"], ["gemini", "Gemini", "out"]]);
    expect(rings(menu).map((ring) => ring.querySelector("[data-usage-ring]")?.getAttribute("class")?.match(/text-\w+/)?.[0])).toEqual(["text-success", "text-warning", "text-danger"]);
    expect(rings(menu).map((ring) => ring.getAttribute("aria-label"))).toEqual(["Claude: 38% used, resets 3:40 PM", "Codex: 91% used, resets 3:40 PM", "Gemini: at its limit, resets 3:40 PM"]);
  });

  it("start on the bot's own AI, and show another AI's rows when its ring is pressed", async () => {
    remember([usage(38), other("codex", "Codex", 91)]);
    const menu = await openMenu();
    expect(rings(menu).map((ring) => ring.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    expect(shownRows(menu)).toEqual(["5-hour", "weekly"]);
    flushSync(() => rings(menu)[1]!.click());
    expect(rings(menu).map((ring) => ring.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    expect(shownRows(menu)).toEqual(["weekly"]);
    expect(menu.querySelector("[data-usage-rows]")?.textContent).toContain("Codex usage");
    expect(document.querySelector("[data-model-picker-content]")).not.toBeNull();
  });

  it("go back to the bot's own AI when the pressed AI stops reporting usage", async () => {
    remember([usage(38), other("codex", "Codex", 91)]);
    const menu = await openMenu();
    flushSync(() => rings(menu)[1]!.click());
    expect(shownRows(menu)).toEqual(["weekly"]);
    remember([usage(38)]);
    expect(menu.querySelector("[data-usage-rings]")).toBeNull();
    expect(shownRows(menu)).toEqual(["5-hour", "weekly"]);
    remember([usage(38), other("gemini", "Gemini", 50)]);
    expect(rings(menu).map((ring) => ring.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
    expect(shownRows(menu)).toEqual(["5-hour", "weekly"]);
  });

  it("draw less of the ring as the usage runs down, and none at the limit", async () => {
    remember([usage(25), other("codex", "Codex", 75), other("gemini", "Gemini", 100, true)]);
    const menu = await openMenu();
    const arcs = rings(menu).map((ring) => ring.querySelector("circle[stroke-dasharray]")?.getAttribute("stroke-dasharray")?.split(" ").map(Number));
    expect(arcs[0]![0]! / arcs[0]![1]!).toBeCloseTo(0.75);
    expect(arcs[1]![0]! / arcs[1]![1]!).toBeCloseTo(0.25);
    expect(arcs[2]).toBeUndefined();
    expect(rings(menu)[2]!.querySelector("path")).not.toBeNull();
  });

  it("stay away while the bot's own AI is the only one that reports usage", async () => {
    const menu = await openMenu();
    expect(menu.querySelector("[data-usage-rings]")).toBeNull();
    expect(shownRows(menu)).toEqual(["5-hour", "weekly"]);
  });

  it("name Antigravity's windows as Gemini's, and show a full one at its limit with nothing to retry since it holds no turns", async () => {
    remember([usage(38), { ...usage(100), engine: "antigravity", name: "Antigravity", driver: "antigravity", meter: "Gemini",
      windows: [{ window: "5-hour", usedPercent: 100, resetsAt: RESET }, { window: "weekly", usedPercent: 40, resetsAt: RESET }] }]);
    const menu = await openMenu();
    expect(rings(menu).map((ring) => [ring.dataset.usageEngine, ring.querySelector("[data-usage-ring]")?.getAttribute("data-usage-ring")]))
      .toEqual([["claude", "fine"], ["antigravity", "out"]]);
    expect(rings(menu)[1]!.getAttribute("aria-label")).toBe("Antigravity (Gemini): 100% used, resets 3:40 PM");
    flushSync(() => rings(menu)[1]!.click());
    expect(shownRows(menu)).toEqual(["5-hour", "weekly"]);
    expect(menu.querySelector("[data-usage-rows]")?.textContent).toContain("Antigravity usage");
    expect([...menu.querySelectorAll("[data-usage-row] > div > span:first-child")].map((label) => label.textContent)).toEqual(["Gemini 5-hour", "Gemini weekly"]);
    expect(menu.querySelector("[data-usage-row='5-hour'] [data-usage-track]")?.getAttribute("class")).toContain("bg-danger");
    expect(menu.querySelector("[data-usage-check]")).toBeNull();
    expect(menu.querySelector("[data-usage-release]")).toBeNull();
  });

  it("show another AI's ring, with no rows until it is pressed, when the bot's own AI reports no usage", async () => {
    remember([other("codex", "Codex", 91)]);
    const menu = await openMenu();
    expect(rings(menu).map((ring) => ring.getAttribute("aria-pressed"))).toEqual(["false"]);
    expect(shownRows(menu)).toEqual([]);
    flushSync(() => rings(menu)[0]!.click());
    expect(shownRows(menu)).toEqual(["weekly"]);
  });

  it("shows a direct ChatGPT plan as unavailable instead of borrowing another account's quota", async () => {
    fixture.instances = [claude, student];
    remember([usage(38), other("codex", "Codex", 91)]);
    const menu = await openMenu();
    expect(rings(menu).map((ring) => ring.dataset.usageEngine)).toEqual(["claude", "codex", "student"]);
    const unavailable = menu.querySelector<HTMLButtonElement>('[data-usage-engine="student"]')!;
    expect(unavailable.hasAttribute("data-usage-unavailable")).toBe(true);
    expect(unavailable.getAttribute("aria-label")).toBe("student: quota unavailable");
    expect(unavailable.querySelector("[data-usage-ring]")).toBeNull();
    flushSync(() => unavailable.click());
    expect(shownRows(menu)).toEqual([]);
    expect(menu.querySelector("[data-usage-unavailable-reason]")?.textContent).toContain("OpenAI doesn't provide remaining usage");
    expect(menu.querySelector("[data-usage-unavailable-reason]")?.textContent).not.toContain("%");
    expect(menu.querySelector<HTMLAnchorElement>("[data-usage-external]")?.href).toBe("https://chatgpt.com/#settings/Usage");
  });

  it("shows a signed-in Grok Build account as unavailable, with a link to Cursor's dashboard", async () => {
    const grok: InstanceInfo = { ...claude, instanceId: "grokBuild", driverKind: "grokBuild", displayName: "Grok Build" };
    fixture.instances = [claude, grok];
    remember([usage(38)]);
    const menu = await openMenu();
    const unavailable = menu.querySelector<HTMLButtonElement>('[data-usage-engine="grokBuild"]')!;
    expect(unavailable.hasAttribute("data-usage-unavailable")).toBe(true);
    flushSync(() => unavailable.click());
    expect(shownRows(menu)).toEqual([]);
    expect(menu.querySelector("[data-usage-unavailable-reason]")?.textContent).toContain("Grok Build doesn't provide remaining usage");
    expect(menu.querySelector<HTMLAnchorElement>("[data-usage-external]")?.href).toBe("https://cursor.com/dashboard");
  });

  it("shows a signed-in Grok (SuperGrok) account as unavailable, with no page to open", async () => {
    const superGrok: InstanceInfo = { ...claude, instanceId: "grok", driverKind: "grokAgent", displayName: "Grok (SuperGrok)" };
    fixture.instances = [claude, superGrok];
    remember([usage(38)]);
    const menu = await openMenu();
    const unavailable = menu.querySelector<HTMLButtonElement>('[data-usage-engine="grok"]')!;
    expect(unavailable.hasAttribute("data-usage-unavailable")).toBe(true);
    flushSync(() => unavailable.click());
    expect(shownRows(menu)).toEqual([]);
    expect(menu.querySelector("[data-usage-unavailable-reason]")?.textContent).toContain("Grok (SuperGrok) doesn't provide remaining usage");
    expect(menu.querySelector("[data-usage-external]")).toBeNull();
  });

  it("keeps the usage section when the bot's own direct ChatGPT plan is the only account", async () => {
    fixture.instances = [student];
    remember([]);
    flushSync(() => root.render(createElement(ModelPicker, {
      bot: { ...scout, modelSelection: { instanceId: "student", model: "gpt-fixture" } }, threadId: scout.threadId,
    })));
    flushSync(() => chip().click());
    await settle();
    const menu = document.querySelector<HTMLElement>("[data-model-picker-content]")!;
    expect(menu.firstElementChild?.hasAttribute("data-usage-menu")).toBe(true);
    expect(menu.querySelector('[data-usage-engine="student"]')).not.toBeNull();
    expect(menu.querySelector("[data-usage-unavailable-reason]")).not.toBeNull();
    expect(shownRows(menu)).toEqual([]);
  });

  it("does not list a direct ChatGPT plan until it is signed in", async () => {
    fixture.instances = [claude, { ...student, snapshot: { ...student.snapshot, authenticated: false } }];
    remember([usage(38)]);
    const menu = await openMenu();
    expect(menu.querySelector("[data-usage-unavailable]")).toBeNull();
    expect(rings(menu)).toEqual([]);
  });

  it("does not duplicate a direct ChatGPT plan that already has a refusal-based limit row", async () => {
    fixture.instances = [claude, student];
    remember([usage(38), other("student", "student", 100, true)]);
    const menu = await openMenu();
    const studentRings = rings(menu).filter((ring) => ring.dataset.usageEngine === "student");
    expect(studentRings).toHaveLength(1);
    expect(studentRings[0]!.hasAttribute("data-usage-unavailable")).toBe(false);
  });
});
