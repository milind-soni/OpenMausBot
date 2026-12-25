// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  state: { pluginsSurface: "apps", bots: [], instances: [], config: null } as Record<string, unknown>,
}));

vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string) => {
    if (path === "/api/connectors/catalog") return { cards: [], source: "api", configured: true, mode: "managed", setup: "ready" };
    if (path.startsWith("/api/connectors/suggestions")) return { cards: [], pick: "available" };
    throw new Error(`unexpected ${path}`);
  }),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
}));
vi.mock("./ServiceIcon", () => ({ ServiceIcon: () => null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/connected-apps", () => ({
  preloadConnectedApps: vi.fn(async () => ({ services: {}, authoritative: true })),
  connectorStatusMemory: () => null,
  rememberConnectorStatus: () => {},
}));
vi.mock("@/lib/connected-apps-cache", () => ({ readCachedInventory: () => null, writeCachedInventory: () => {} }));
vi.mock("@/lib/product-events", () => ({ connectorConnect: vi.fn() }));
vi.mock("./McpServersPanel", () => ({ McpServersPanel: () => null }));
vi.mock("./github/GithubAppCard", () => ({ GITHUB_CARD_SEARCH: "github git", GITHUB_CARD_CATEGORIES: ["Developer tools"], GithubAppCard: () => null }));
vi.mock("@/lib/github-sign-in", () => ({ useGithubConnected: () => null, useGithubShown: () => true }));
vi.mock("./XCard", () => ({ X_CARD_SEARCH: "x", XCard: () => null }));
vi.mock("./PostizCard", () => ({ PostizCard: () => null }));
vi.mock("./GoogleCard", () => ({ GOOGLE_CARD_SEARCH: "google gmail calendar drive", GoogleCard: () => null }));
vi.mock("./EmailCard", () => ({ EmailCard: () => null }));
vi.mock("./ICloudCalendarCard", () => ({ ICloudCalendarCard: () => null }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

const { PluginsPanel } = await import("./PluginsPanel");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function composingEscape(opts: { isComposing?: boolean; keyCode?: number }): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
    isComposing: opts.isComposing ?? false,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, "keyCode", { value: opts.keyCode });
  }
  return ev;
}

beforeEach(() => {
  fixture.dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe("PluginsPanel IME Escape guard", () => {
  it("ignores IME Escape from the search input without closing or bubbling, and closes on normal Escape", async () => {
    const outerKeydown = vi.fn();
    document.addEventListener("keydown", outerKeydown);
    try {
      await act(async () => {
        root.render(createElement(PluginsPanel));
        await Promise.resolve();
      });

      const input = host.querySelector<HTMLInputElement>("input")!;
      expect(input).not.toBeNull();

      for (const ev of [
        composingEscape({ isComposing: true }),
        composingEscape({ keyCode: 229 }),
      ]) {
        await act(async () => {
          input.dispatchEvent(ev);
        });
        expect(ev.defaultPrevented).toBe(false);
      }

      expect(fixture.dispatch).not.toHaveBeenCalledWith({ type: "togglePlugins", open: false });
      expect(outerKeydown).not.toHaveBeenCalled();

      const plainEscape = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        input.dispatchEvent(plainEscape);
      });
      expect(plainEscape.defaultPrevented).toBe(true);
      expect(fixture.dispatch).toHaveBeenCalledWith({ type: "togglePlugins", open: false });
    } finally {
      document.removeEventListener("keydown", outerKeydown);
    }
  });
});
