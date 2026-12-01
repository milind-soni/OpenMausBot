import { createElement, type MemoExoticComponent, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, type AppState, type Bot, type InstanceInfo } from "@/state/store";
import type { SidebarDensity } from "@/lib/sidebar-preferences";

const fixture = vi.hoisted(() => ({ state: {} as Partial<AppState>, advanced: true }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => false, useThreadsChosenOn: () => false }));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => fixture.advanced,
}));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("react-dom", () => ({ createPortal: (node: ReactNode) => node }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, ...fixture.state }, dispatch: vi.fn() }) };
});

import { BotEngineMark, BotModelBadge, botModel, botTooltip } from "./BotModelBadge";
import { BotListItem, botRowProps, type BotRowProps } from "./Sidebar";

const claude = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" },
  models: { default: "sonnet", options: [{ id: "sonnet", label: "Sonnet 4.5" }, { id: "opus", label: "Opus 4.1" }] },
} as InstanceInfo;
const bot = (instanceId: string, model: string): Bot => ({
  id: "atlas", threadId: "t", name: "Atlas", title: "", description: "", color: "green",
  notifications: true, unread: false, messages: [], modelSelection: { instanceId, model },
});

describe("botModel", () => {
  it("names the bot's chosen model by its picker label", () => {
    expect(botModel(bot("claude", "opus"), [claude])).toEqual({ instance: claude, label: "Opus 4.1" });
  });

  it("names the engine's default model when the bot has not chosen one", () => {
    expect(botModel(bot("claude", ""), [claude])?.label).toBe("Sonnet 4.5");
  });

  it("falls back to the raw id of a model the engine does not list", () => {
    expect(botModel(bot("claude", "claude-custom-7"), [claude])?.label).toBe("claude-custom-7");
  });

  it("carries the catalog's provider for the chosen model", () => {
    expect(botModel(bot("gateway", "google/gemini-3"), [gateway])).toEqual({ instance: gateway, label: "Gemini 3", provider: "google" });
    expect(botModel(bot("gateway", "plain"), [gateway])).not.toHaveProperty("provider");
  });

  it("finds nothing for an engine that is not installed", () => {
    expect(botModel(bot("gone", "opus"), [claude])).toBeNull();
  });
});

const gateway = {
  instanceId: "gateway", driverKind: "codex", displayName: "Work gateway", snapshot: { state: "available" },
  models: { default: "openai/gpt-5.6", options: [
    { id: "openai/gpt-5.6", label: "GPT-5.6", custom: true, provider: "openai" },
    { id: "google/gemini-3", label: "Gemini 3", custom: true, provider: "google" },
    { id: "zai/glm-5", label: "GLM 5", custom: true, provider: "zai" },
    { id: "plain", label: "Plain" },
  ] },
} as InstanceInfo;
const GEMINI_PATH = 'fill="#8E75B2"';
const markOf = (markup: string) => /data-provider-mark="(\w+)"/.exec(markup)?.[1];
const badge = (model: string) => renderToStaticMarkup(createElement(BotModelBadge, { bot: bot("gateway", model), instances: [gateway], avatarSize: 44 }));

describe("BotModelBadge", () => {
  it("draws the connection's mark and names the model and its connection apart", () => {
    const markup = renderToStaticMarkup(createElement(BotModelBadge, { bot: bot("claude", "opus"), instances: [claude], avatarSize: 44 }));
    expect(markup).toContain('data-testid="model-badge"');
    expect(markup).toContain('aria-label="Model: Opus 4.1 · Connection: Claude"');
    expect(markup).toContain('title="Model: Opus 4.1 · Connection: Claude"');
    expect(markup).toContain("<svg");
  });

  it("draws the model's own provider for a connection that serves several", () => {
    const markup = badge("google/gemini-3");
    expect(markup).toContain(GEMINI_PATH);
    expect(markOf(markup)).toBe("brand");
    expect(markup).toContain('title="Model: Gemini 3 (Google Gemini) · Connection: Work gateway"');
    expect(markup).toContain('aria-label="Model: Gemini 3 (Google Gemini) · Connection: Work gateway"');
  });

  it("keeps the connection's mark when the provider has no mark of its own, and still names it", () => {
    const known = badge("openai/gpt-5.6"), unknown = badge("zai/glm-5"), connection = badge("plain");
    expect(unknown).not.toContain(GEMINI_PATH);
    expect(unknown.replace(/title="[^"]*"|aria-label="[^"]*"/g, "")).toBe(connection.replace(/title="[^"]*"|aria-label="[^"]*"/g, ""));
    expect(unknown).toContain('title="Model: GLM 5 (zai) · Connection: Work gateway"');
    expect(connection).toContain('title="Model: Plain · Connection: Work gateway"');
    expect(known).toContain('title="Model: GPT-5.6 (OpenAI) · Connection: Work gateway"');
  });

  it("gives the Simple row's mark and the row tooltip the same model and connection", () => {
    const mark = renderToStaticMarkup(createElement(BotEngineMark, { bot: bot("gateway", "google/gemini-3"), instances: [gateway] }));
    expect(mark).toContain(GEMINI_PATH);
    expect(mark).toContain('aria-label="Model: Gemini 3 (Google Gemini) · Connection: Work gateway"');
    expect(botTooltip({ ...bot("gateway", "google/gemini-3"), title: " Research ", chiefOfStaff: true }, [gateway]))
      .toBe("Atlas · Research · Chief of Staff · Model: Gemini 3 (Google Gemini) · Connection: Work gateway");
  });

  it("draws nothing for an engine that is not installed", () => {
    expect(renderToStaticMarkup(createElement(BotModelBadge, { bot: bot("gone", "opus"), instances: [claude], avatarSize: 44 }))).toBe("");
  });
});

describe("sidebar bot row", () => {
  const botRow = (BotListItem as MemoExoticComponent<(props: BotRowProps) => ReactNode>).type;
  const render = (candidate: Bot, density: SidebarDensity) => renderToStaticMarkup(createElement(botRow,
    botRowProps({ ...initialState, ...fixture.state }, vi.fn(), candidate, { density, query: "", onMenu: vi.fn() })));
  const badges = (markup: string) => markup.match(/<span data-testid="model-badge"[^>]*>/g) ?? [];

  beforeEach(() => {
    fixture.state = { bots: [bot("claude", "opus")], instances: [claude], activeView: "chat", selectedId: "other" };
    fixture.advanced = true;
    vi.stubGlobal("window", { innerWidth: 1024, innerHeight: 768 });
    vi.stubGlobal("document", { body: {} });
    vi.stubGlobal("HTMLInputElement", class {});
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  // Every density puts the badge on the avatar's bottom-left: the status dots own the bottom-right, and a mark at the
  // row's end sat under the hover actions (+, new folder, …) without lining up with them.
  it.each<[SidebarDensity, string]>([["comfortable", "absolute -bottom-0.5 -left-0.5"], ["icons", "absolute -bottom-0.5 -left-0.5"]])(
    "shows the model once in a %s row", (density, placement) => {
      const found = badges(render(bot("claude", "opus"), density));
      expect(found).toHaveLength(1);
      expect(found[0]).toContain('aria-label="Model: Opus 4.1 · Connection: Claude"');
      expect(found[0]).toContain(placement);
    });

  // Simple mode shows the mark too (the owner's ask, 2026-10-22): a person sees which provider each bot runs on at a glance.
  it.each<SidebarDensity>(["comfortable", "icons"])("shows the model once in a Simple mode %s row", (density) => {
    fixture.advanced = false;
    const found = badges(render(bot("claude", "opus"), density));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('aria-label="Model: Opus 4.1 · Connection: Claude"');
  });

  it("shows no badge while the bot's engine is missing", () => {
    expect(render(bot("gone", "opus"), "comfortable")).not.toContain('data-testid="model-badge"');
  });
});
