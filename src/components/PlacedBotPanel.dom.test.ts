// @vitest-environment happy-dom
// The whole panel of a My Cloud bot open in place, in a real DOM, opened row by row and section by section: every request
// it makes reaches the bot's place through this computer's server, and none asks this computer's own server about
// anything of its own (its vault, config, engines, routines, apps) on the bot's behalf; no desktop bridge acts for it.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, BotSettingsSection } from "@/state/store";

const mode = vi.hoisted(() => ({ advanced: false }));
vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => mode.advanced, readAdvancedMode: () => mode.advanced,
}));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...await original<typeof import("./DesktopCapabilities")>(),
  useCaptionChrome: () => ({ dragProps: {}, padClass: "" }),
}));
vi.mock("./Avatar", () => ({ BotAvatar: () => null, MausAvatar: () => null }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { PlacedBotPanel } = await import("./PlacedBotPanel");
await (await import("./lazy-screens")).BotSettingsDialog.preload();
const { BotEditorStore, initialState } = await import("@/state/store");
const { BOT_SECTIONS } = await import("./bot-settings/sections");
const { reachesPlace, resetPlacePanelForTest } = await import("@/lib/place-panel");
const { resetPlaceModelsForTest } = await import("@/lib/place-models");
const { placedRequest, placeRoute } = await import("../../server/places/place-routes");
const { placeCatalogOf } = await import("../../server/places/place-catalogs");
const { placeOfModelsPath } = await import("../../shared/place-ids");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What the panel may still ask this computer's own server while a bot of another place is open, and why: none of it
 * is about the bot, and nothing of the place's is read or changed by it. */
const LOCAL = new Map<string, string>([
  ["GET /api/connectors/catalog", "app names and logos, the same for every place"],
  ["GET /api/auth/session", "who is signed in to this window"],
  ["PUT /api/window-prefs", "which section this window's panel keeps open"],
]);

const bot: Bot = {
  id: "cloud:scout", threadId: "cloud:t1", mainThreadId: "cloud:t1", name: "Scout", title: "Finds flats", description: "", soul: "", color: "green", unread: false,
  notifications: true, messages: [], modelSelection: { instanceId: "claude", model: "sonnet" }, tasks: [{ threadId: "cloud:t1", title: "Flats", createdAt: 1 }],
};
const asked: string[] = [];
const bridge = { pickFolder: vi.fn(), pickSkillFolder: vi.fn(), setCredential: vi.fn(), approvals: { setMode: vi.fn() }, revealInFolder: vi.fn(), screenFrame: vi.fn() };

const reply = (path: string): unknown => {
  if (path === "/api/places/cloud/models") return { instances: [{ instanceId: "claude", driverKind: "claudeCode", displayName: "Claude", snapshot: { state: "available", authenticated: true }, models: { default: "sonnet", options: [{ id: "sonnet", label: "Sonnet" }] } }] };
  if (path === "/api/places/cloud/routines") return { routines: [{ id: "r1", botId: "cloud:scout", name: "Flats", prompt: "Look", enabled: true, schedule: { type: "daily", time: "09:00", weekdays: [1] } }], runs: [] };
  if (path === "/api/places/cloud/connected-apps") return { configured: true, credentialStore: "ok", inventoryComplete: true, services: { gmail: { connected: true, accounts: [] } } };
  if (/^\/api\/bots\/cloud%3Ascout$|^\/api\/bots\/cloud:scout$/.test(path)) return { bot };
  if (path.endsWith("/skills")) return { skills: [
    { name: "rough-cut", description: "Cuts", enabled: true, origin: "private", source: "own", warnings: [], canUseOnAllBots: true },
    { name: "client-onboarding", description: "Welcomes", enabled: true, origin: "private", source: "own", warnings: [], allBots: true },
  ], staged: [], library: [], assignedSkills: [] };
  if (path.includes("/memory")) return { botId: "cloud:scout", files: [], topics: [], logs: [], workspacePath: "/data/bots/scout", text: "", hash: "h", path: "MEMORY.md", exists: true, entries: [],
    index: { path: "MEMORY.md", lines: 0, bytes: 0, maxLines: 200, maxBytes: 25_000, loadedLines: 0, loadedBytes: 0, truncated: false } };
  if (path.endsWith("/library")) return { items: [] };
  if (path.endsWith("/system-prompt")) return { totalBytes: 10, approxTokens: 3, sections: [] };
  if (path.endsWith("/overview")) return { who: { name: "Scout" }, does: [], reaches: [], wont: [], recent: [], setup: [] };
  if (path.endsWith("/history")) return { rows: [] };
  if (path.endsWith("/activity")) return { items: [] };
  return {};
};

let host: HTMLDivElement, root: Root;
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const store = (over: { section?: BotSettingsSection; computer?: boolean } = {}) => ({
  state: { ...initialState, connected: true, hydrated: true as const, bots: [bot], selectedId: bot.id, settingsOpen: !over.computer, computerOpen: Boolean(over.computer),
    botSettingsSection: over.section ?? initialState.botSettingsSection, botSettingsExpandAccordion: Boolean(over.section) },
  dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {},
});
async function mount(over: Parameters<typeof store>[0] = {}) {
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(createElement(BotEditorStore, { value: store(over), children: createElement(PlacedBotPanel, { bot }) })));
  await settle();
}
const click = async (element: Element | null | undefined) => {
  if (!element) throw new Error("nothing to click");
  await act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
  await settle();
};
/** What this computer's server would answer itself instead of relaying: a request the page makes that never reaches the
 * place, though it is the bot's. */
const unrelayed = () => asked.filter((line) => {
  const [method, url] = line.split(" ") as [string, string];
  const path = new URL(url, "http://page.invalid").pathname;
  if (!reachesPlace(path, "cloud")) return false;
  const placed = placedRequest(path);
  return !(placed && placeRoute(method, placed.path)) && !placeCatalogOf(path) && !placeOfModelsPath(path);
});
const strays = () => asked.filter((line) => {
  const [method, url] = line.split(" ") as [string, string];
  const path = new URL(url, "http://page.invalid").pathname;
  return !reachesPlace(path, "cloud") && !LOCAL.has(`${method} ${path}`);
});

beforeEach(() => {
  asked.length = 0;
  resetPlacePanelForTest();
  resetPlaceModelsForTest();
  for (const fn of [bridge.pickFolder, bridge.pickSkillFolder, bridge.setCredential, bridge.approvals.setMode, bridge.revealInFolder, bridge.screenFrame]) fn.mockClear();
  window.ogb = bridge as never;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.pathname + input.search : input.url;
    asked.push(`${(init?.method ?? "GET").toUpperCase()} ${url}`);
    return new Response(JSON.stringify(reply(new URL(url, "http://page.invalid").pathname)), { status: 200, headers: { "content-type": "application/json" } });
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  delete (window as { ogb?: unknown }).ogb;
});

describe("the panel of a My Cloud bot open in place", () => {
  it("is the bot's whole panel, not a message pointing elsewhere", async () => {
    await mount();
    expect(host.querySelector("[data-placed-panel]")).toBeNull();
    expect(host.textContent).not.toContain("everything else besides this conversation");
    await click(host.querySelector("[data-panel-gear]"));
    for (const row of ["model", "voice", "where", "access", "check-work", "connect", "archive", "delete"]) expect(host.querySelector(`[data-panel-row="${row}"]`), row).not.toBeNull();
    expect(host.querySelector('[data-panel-edit="soul"]')).not.toBeNull();
    expect(host.querySelector('[data-panel-row="vault"]'), "the vault is the place's account, never relayed").toBeNull();
    expect(host.querySelector('[data-panel-row="open-there"]')?.textContent).toContain("Open on My Cloud's page");
  });

  it("asks only the bot's place for what each row and page of the simple panel shows", async () => {
    await mount();
    await click(host.querySelector("[data-panel-gear]"));
    const rows = [...host.querySelectorAll("[data-panel-row], [data-panel-page], [data-panel-edit]")]
      .map((row) => [...row.attributes].find((attribute) => attribute.name.startsWith("data-panel-"))!)
      .map((attribute) => `[${attribute.name}="${attribute.value}"]`);
    expect(rows.length).toBeGreaterThan(6);
    for (const selector of rows) {
      if (selector.includes("archive") || selector.includes("delete")) continue;
      await mount();
      await click(host.querySelector("[data-panel-gear]"));
      const row = host.querySelector(selector);
      if (row) await click(row);
    }
    for (const tab of host.querySelectorAll("[data-panel-tab]")) await click(tab);
    expect(asked.some((line) => line.startsWith("GET /api/bots/cloud") && line.includes("/soul"))).toBe(true);
    expect(asked.some((line) => line.startsWith("GET /api/places/cloud/routines"))).toBe(true);
    expect(strays()).toEqual([]);
    expect(unrelayed()).toEqual([]);
    expect(bridge.pickFolder).not.toHaveBeenCalled();
    expect(bridge.pickSkillFolder).not.toHaveBeenCalled();
    expect(bridge.approvals.setMode).not.toHaveBeenCalled();
  });

  it("asks only the bot's place for every section of the advanced panel", async () => {
    mode.advanced = true;
    try {
      for (const { id } of BOT_SECTIONS) await mount({ section: id });
    } finally { mode.advanced = false; }
    expect(asked.some((line) => line.includes("/memory"))).toBe(true);
    expect(strays()).toEqual([]);
    expect(unrelayed()).toEqual([]);
    expect(bridge.setCredential).not.toHaveBeenCalled();
  });

  it("offers no way to put a skill on, or take it off, all of the person's bots at the place", async () => {
    const allBotsActions = () => [
      ...host.ownerDocument.querySelectorAll('[data-panel-action^="all-bots-skill:"], [data-panel-action="remove-skill:client-onboarding"]'),
      ...host.ownerDocument.querySelectorAll('[aria-label="Use rough-cut on all your bots"], [aria-label="Remove client-onboarding"]'),
    ];
    await mount();
    await click(host.querySelector("[data-panel-gear]"));
    await click(host.ownerDocument.querySelector('[data-panel-page="skills"]'));
    expect(host.ownerDocument.querySelector('[data-panel-row="skill:client-onboarding"]'), "the simple panel's skills").not.toBeNull();
    expect(host.ownerDocument.querySelector('[data-panel-action="remove-skill:rough-cut"]'), "its own skill still comes off it").not.toBeNull();
    expect(allBotsActions()).toEqual([]);

    mode.advanced = true;
    try { await mount({ section: "skills" }); } finally { mode.advanced = false; }
    expect(host.ownerDocument.body.textContent, "the advanced panel's skills").toContain("client-onboarding");
    expect(host.ownerDocument.querySelector('[aria-label="Remove rough-cut"]')).not.toBeNull();
    expect(allBotsActions()).toEqual([]);
    expect(asked.filter((line) => line.includes("/all-bots"))).toEqual([]);
  });

  it("shows its screen as the place takes it, and its live view on the place's own page", async () => {
    await mount({ computer: true });
    expect(asked).toContain("POST /api/bots/cloud%3Ascout/computer/screenshot?threadId=cloud%3At1");
    expect(host.querySelector("[data-placed-live]")?.textContent).toBe("Watch live on My Cloud's page");
    expect(strays()).toEqual([]);
    expect(bridge.screenFrame).not.toHaveBeenCalled();
  });
});
