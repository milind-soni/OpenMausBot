// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { readAdvancedMode, setAdvancedMode } from "@/lib/interface-mode";
import type { AppSettingsSection, AppState } from "@/state/store";

const as = vi.hoisted(() => ({ role: "member" as "admin" | "member" }));
vi.mock("@/lib/shared-session", () => ({
  readSharedSessionState: async () => ({ kind: "session", id: "s", label: "Chrome", scopes: as.role === "admin" ? ["admin", "client"] : ["client"], expiresAt: 0, email: "bob@acme.test", team: { id: "acme", name: "Acme", role: as.role } }),
}));

vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => as.role === "admin" }));

const { BotEditorStore, initialState } = await import("@/state/store");
const { SettingsWindow } = await import("./SettingsWindow");

const dispatch = vi.fn();
let host: HTMLDivElement, root: Root;
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const pages = () => [...document.querySelectorAll<HTMLElement>("nav [data-settings-page]")].map((row) => row.dataset.settingsPage);
const rows = () => [...document.querySelectorAll<HTMLElement>("[data-setting-row]")].map((row) => row.querySelector("[id]")?.textContent);

beforeAll(async () => { const { preloadSettingsPages } = await import("./pages/SettingsPageBody"); await preloadSettingsPages(); });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  setAdvancedMode(false);
  dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setAdvancedMode(false);
  vi.unstubAllGlobals();
});

async function draw(role: "admin" | "member", section: AppSettingsSection = "overview", anchor: string | null = null) {
  as.role = role;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const path = new URL(String(input instanceof Request ? input.url : input), "http://127.0.0.1").pathname;
    if (path === "/api/me/away-emails") return Response.json({ on: true });
    if (path === "/api/team/phones") return Response.json({ phones: [], current: null });
    return Response.json({ error: "no route" }, { status: 404 });
  }));
  const state = { ...initialState, connected: true, hydrated: true, appSettingsOpen: true, appSettingsSection: section, appSettingsAnchor: anchor,
    config: { cloudHome: true, team: { id: "acme", name: "Acme", role }, features: { teamLayout: true, skillBurger: true, threadTabs: false, suggestedReplies: true, promotions: true },
      profile: { name: "Bob Chen", email: "bob@acme.test" }, privacy: {}, everyBotRules: "Be kind" } } as unknown as AppState;
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }, children: createElement(SettingsWindow),
  })));
}

describe("Settings in the simple team layout", () => {
  it("opens a member on General: their own pages, with no search field and no switch under the list", async () => {
    await draw("member");
    expect(pages()).toEqual(["app", "account", "appearance", "devices", "vault", "privacy"]);
    expect($("#settings-page-title")?.textContent).toBe("General");
    expect($("[data-settings-scope]")).toBeNull();
    expect($("[data-settings-search]")).toBeNull();
    expect($("nav [data-settings-advanced-switch]")).toBeNull();
    expect(document.activeElement?.getAttribute("role")).toBe("dialog");
  });

  it("turns Advanced mode on from General", async () => {
    await draw("member");
    await act(async () => { $("[data-settings-advanced-switch]")!.click(); });
    expect(readAdvancedMode()).toBe(true);
  });

  it("lists what the team shares under its name for an admin", async () => {
    await draw("admin");
    await vi.waitFor(() => expect($("[data-settings-group=place]")?.getAttribute("aria-label")).toBe("Acme"));
    expect(pages()).toEqual(["app", "account", "appearance", "devices", "privacy", "ai", "vault", "transfer", "features"]);
  });

  it("holds the person's name, their about me and their emails on Your account, not the rules for everyone's bots", async () => {
    await draw("admin", "account");
    await vi.waitFor(() => expect($("[data-settings-block=away-emails]")?.textContent).toContain("Email me when I'm away"));
    expect($<HTMLInputElement>("#profile-name")?.value).toBe("Bob Chen");
    expect($("#profile-about-me")).not.toBeNull();
    expect($("#profile-every-bot-rules")).toBeNull();
    expect($("[data-settings-block=about-you] input[type=email]")).toBeNull();
  });

  it("shows a member's Devices as their phone and nothing else", async () => {
    await draw("member", "devices");
    await vi.waitFor(() => expect(rows()).toEqual(["Open on your phone"]));
    expect($("[data-settings-header-action]")).toBeNull();
    expect($("[data-devices-toolbar]")).toBeNull();
  });

  it("leaves a member nothing they cannot change on Privacy", async () => {
    await draw("member", "privacy");
    await vi.waitFor(() => expect(rows()).toEqual(["Share usage data"]));
  });

  it("offers an admin the features this layout has", async () => {
    await draw("admin", "features");
    await vi.waitFor(() => expect(rows()).toEqual(["Simple team layout", "Suggested replies", "Promotional messages"]));
  });

  it("lands on the row a link asks for", async () => {
    await draw("member", "account", "about-you");
    await vi.waitFor(() => expect($("[data-settings-block=about-you]")?.hasAttribute("data-settings-highlight")).toBe(true));
  });
});
