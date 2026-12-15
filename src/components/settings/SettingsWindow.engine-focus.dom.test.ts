// @vitest-environment happy-dom
// Settings opened at one AI's card (as a failed turn's row and a Cloud's sign-in line open it), through the real
// Settings window with its search, its narrow page and its focus handling, and the real Settings → AI page.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { AppSettingsSection, InstanceInfo } from "@/state/store";

const fx = vi.hoisted(() => ({
  section: "overview" as AppSettingsSection,
  narrow: false,
  instances: [] as unknown[],
  config: {} as Record<string, unknown>,
  listeners: new Set<() => void>(),
  dispatch: vi.fn(),
}));
const { marker } = vi.hoisted(() => ({ marker: (name: string) => () => `MARKER:${name};` }));

vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => { fx.listeners.add(listener); return () => { fx.listeners.delete(listener); }; };
  let snapshot = { section: fx.section, config: fx.config };
  const read = () => snapshot.section === fx.section && snapshot.config === fx.config ? snapshot : (snapshot = { section: fx.section, config: fx.config });
  return {
    ...actual,
    api: async (path: string) => (path === "/api/instances/hidden" ? { instances: [] } : {}),
    useStore: () => {
      const { section, config } = useSyncExternalStore(subscribe, read);
      return {
        state: { ...actual.initialState, appSettingsSection: section, config, instances: fx.instances, bots: [] },
        dispatch: fx.dispatch, refreshInstances: async () => {}, refreshModels: async () => {},
      };
    },
  };
});
vi.mock("@/lib/use-media-query", async (original) => ({ ...await original<typeof import("@/lib/use-media-query")>(), useMediaQuery: () => fx.narrow }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => false, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ analyticsEnabled: () => false, setAnalyticsEnabled: vi.fn(), track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/companion-bridge", async (original) => ({ ...await original<typeof import("@/lib/companion-bridge")>(), pageIsThisComputer: () => true }));
vi.mock("../DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {} }) }));
vi.mock("../DecisionModelSettings", () => ({ DecisionModelSettings: marker("decisionModel") }));
vi.mock("../WindowPlaceTitle", () => ({ useWindowPlace: () => null, windowPlaceName: () => "This computer" }));

const { SettingsModal } = await import("../SettingsModal");
const { preloadSettingsPage } = await import("./pages/SettingsPageBody");
const { openEngineSettings, useEngineFocus } = await import("@/lib/engine-focus");

const claude = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", cliDefault: "claude", snapshot: { state: "available", authenticated: false },
  install: { command: { darwin: "x", linux: "x", win32: "x" }, signInCommand: "claude /login" }, authentication: { method: "paste-code" },
  models: { default: "sonnet", options: [] },
} as unknown as InstanceInfo;

let host: HTMLDivElement;
let root: Root;
let opener: HTMLButtonElement;
let pending: ReturnType<typeof useEngineFocus> = null;
function Pending() {
  pending = useEngineFocus();
  return null;
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const search = () => document.querySelector<HTMLInputElement>("[data-settings-search]");
const card = () => document.querySelector<HTMLElement>('[data-engine-card="claude"]');
const scrolled = () => vi.mocked(Element.prototype.scrollIntoView).mock.contexts as Element[];

function type(value: string) {
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), value);
    search()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function show() {
  flushSync(() => root.render(createElement("div", null, createElement(SettingsModal), createElement(Pending))));
}
async function landed() {
  await vi.waitFor(() => expect(scrolled()).toContain(card()));
  expect(card()).not.toBeNull();
  expect(document.querySelector('[data-provider-fold="claude"]')).not.toBeNull();
  expect(pending).toBeNull();
  expect(fx.section).toBe("engines");
}

beforeAll(() => preloadSettingsPage("ai"));

beforeEach(() => {
  setLocale("en");
  fx.section = "overview";
  fx.narrow = false;
  fx.instances = [claude];
  fx.config = { cloudHome: true, composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" } };
  fx.dispatch.mockReset();
  fx.dispatch.mockImplementation((action: { type: string; section?: AppSettingsSection }) => {
    if (action.type === "toggleAppSettings" && action.section) fx.section = action.section;
    for (const listener of Array.from(fx.listeners)) listener();
  });
  vi.stubGlobal("ogb", undefined);
  Element.prototype.scrollIntoView = vi.fn();
  opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  opener.remove();
  vi.unstubAllGlobals();
});

describe("Settings opened at one AI from a chat row's Sign in", () => {
  it("lands on that AI's card, with the search field focused and empty", async () => {
    fx.dispatch(openEngineSettings("claude"));
    show();
    await landed();
    expect(search()!.value).toBe("");
    expect(document.activeElement).toBe(search());
  });

  it("lands on the card's page on a narrow window, never on the list of pages, with focus inside Settings", async () => {
    fx.narrow = true;
    fx.dispatch(openEngineSettings("claude"));
    show();
    await landed();
    expect(document.querySelector("[data-settings-back]")).not.toBeNull();
    expect(dialog().contains(document.activeElement)).toBe(true);
  });

  it("lands there from another page of Settings already open, with a search typed", async () => {
    show();
    type("theme");
    expect(card()).toBeNull();
    flushSync(() => fx.dispatch(openEngineSettings("claude")));
    await landed();
  });

  it("lands there on a narrow window whose list of pages shows what a search found", async () => {
    fx.narrow = true;
    show();
    type("theme");
    expect(document.querySelector("[data-settings-back]")).toBeNull();
    flushSync(() => fx.dispatch(openEngineSettings("claude")));
    await landed();
    expect(document.querySelector("[data-settings-back]")).not.toBeNull();
  });

  it("gives focus back to the row's button when Settings closes", async () => {
    fx.dispatch(openEngineSettings("claude"));
    show();
    await landed();
    flushSync(() => root.render(createElement("div", null, createElement(Pending))));
    expect(document.activeElement).toBe(opener);
  });
});
