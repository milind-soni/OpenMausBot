// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { BotBrowserRow, BrowserIdleTimeoutRow, BrowserProxyRow, BuiltInBrowserRow, NewBrowserSettings, ServerSitesRow } from "./BrowserSettingsRows";

const fixture = vi.hoisted(() => ({
  config: undefined as Record<string, unknown> | undefined,
  api: vi.fn(),
  dispatch: vi.fn(),
}));
const owner = vi.hoisted(() => ({ value: true as boolean | null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => owner.value }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: fixture.dispatch }),
}));

let host: HTMLDivElement;
let root: Root;
const render = () => flushSync(() => root.render(createElement(NewBrowserSettings)));
const toggle = () => host.querySelector<HTMLButtonElement>('button[aria-label="Use the new browser"]')!;

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("en");
  fixture.config = { browserEngine: { kind: "engine", engine: "agent-browser" } };
  fixture.dispatch.mockImplementation((action: { type: string; config?: Record<string, unknown> }) => {
    if (action.type === "configStatus") fixture.config = action.config;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("New browser setting", () => {
  it("is off while agent-browser runs the bots' browsers", () => {
    render();
    expect(toggle().getAttribute("aria-checked")).toBe("false");
  });

  it("turns the new browser on as browserEngine.engine and shows the server's answer", async () => {
    const saved = { browserEngine: { kind: "engine", engine: "chrome" } };
    fixture.api.mockResolvedValue(saved);
    render();
    flushSync(() => toggle().click());
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved }));
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/config", {
      method: "PATCH",
      body: JSON.stringify({ browserEngine: { engine: "chrome" } }),
    });
    render();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });

  it("turns it off as agent-browser, and shows a refusal from the server", async () => {
    fixture.config = { browserEngine: { kind: "engine", engine: "chrome" } };
    fixture.api.mockRejectedValue(new Error("stop Scout's turn before switching the browser"));
    render();
    flushSync(() => toggle().click());
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe("stop Scout's turn before switching the browser"));
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/config", {
      method: "PATCH",
      body: JSON.stringify({ browserEngine: { engine: "agent-browser" } }),
    });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });
});

describe("Open sites on this server", () => {
  const sites = () => host.querySelector<HTMLButtonElement>('button[aria-label="Open sites on this server"]');
  const show = () => flushSync(() => root.render(createElement(ServerSitesRow)));
  afterEach(() => { owner.value = true; });

  it("shows only on a self-hosted server with the built-in browser on, and only to its owner", () => {
    show();
    expect(sites()).toBeNull();
    fixture.config = { features: { browser: false }, browserEngine: { kind: "engine", serverSites: false } };
    show();
    expect(sites()).toBeNull();
    fixture.config = { features: { browser: true }, browserEngine: { kind: "engine", serverSites: false } };
    owner.value = false;
    show();
    expect(sites()).toBeNull();
    owner.value = true;
    show();
    expect(sites()?.getAttribute("aria-checked")).toBe("false");
  });

  it("turns it on as browserEngine.egress.localNetwork and shows the server's answer", async () => {
    fixture.config = { features: { browser: true }, browserEngine: { kind: "engine", serverSites: false } };
    const saved = { features: { browser: true }, browserEngine: { kind: "engine", serverSites: true } };
    fixture.api.mockResolvedValue(saved);
    show();
    flushSync(() => sites()!.click());
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved }));
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/config", {
      method: "PATCH",
      body: JSON.stringify({ browserEngine: { egress: { localNetwork: true } } }),
    });
    show();
    expect(sites()?.getAttribute("aria-checked")).toBe("true");
  });
});

describe("Built-in browser proxy setting", () => {
  const show = () => flushSync(() => root.render(createElement(BrowserProxyRow)));

  it("is owner-only and saves the endpoint without echoing it in the status", async () => {
    fixture.config = { features: { browser: true }, browserEngine: { kind: "engine", proxyConfigured: false } };
    show();
    expect(host.querySelector('input[aria-label="SOCKS5 proxy"]')).not.toBeNull();
    owner.value = false;
    show();
    expect(host.querySelector('input[aria-label="SOCKS5 proxy"]')).toBeNull();
    owner.value = true;
    fixture.config = { features: { browser: false }, browserEngine: { kind: "engine", proxySaved: true, proxyConfigured: false } };
    show();
    expect(host.querySelector('input[aria-label="SOCKS5 proxy"]')).not.toBeNull();
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Remove")).toBe(true);
    fixture.api.mockResolvedValue({ features: { browser: true }, browserEngine: { kind: "engine", proxyConfigured: true } });
    show();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="SOCKS5 proxy"]')!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "socks5://127.0.0.1:1080");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    flushSync(() => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save")?.click());
    await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledWith("/api/config", expect.objectContaining({
      body: JSON.stringify({ browserEngine: { egress: { proxy: "socks5://127.0.0.1:1080" } } }),
    })));
    const body = JSON.parse(fixture.api.mock.calls[0]![1].body);
    expect(body.browserEngine.egress.proxy).toBe("socks5://127.0.0.1:1080");
    expect(fixture.dispatch.mock.calls[0]![0].config.browserEngine.proxyConfigured).toBe(true);
  });

  it("keeps a reopened saved proxy empty and says it is saved", async () => {
    const saved = { features: { browser: true }, browserEngine: { kind: "engine", proxySaved: true, proxyConfigured: true } };
    fixture.config = { features: { browser: true }, browserEngine: { kind: "engine", proxyConfigured: false } };
    fixture.api.mockResolvedValue(saved);
    show();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="SOCKS5 proxy"]')!;
    expect(input.placeholder).toBe("socks5://127.0.0.1:1080");
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "socks5://127.0.0.1:1080");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    flushSync(() => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Save")?.click());
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved }));
    flushSync(() => root.unmount());
    root = createRoot(host);
    show();
    const again = host.querySelector<HTMLInputElement>('input[aria-label="SOCKS5 proxy"]')!;
    expect(again.value).toBe("");
    expect(again.placeholder).toBe("Proxy saved. Enter a new address to replace it.");
    expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Remove")).toBe(true);
  });

  it("hides the shared proxy control from Team Cloud admins who are not the owner", () => {
    owner.value = true;
    fixture.config = { team: { id: "team", name: "Team" }, features: { browser: true }, browserEngine: { kind: "engine", proxyEditable: false } };
    show();
    expect(host.querySelector('input[aria-label="SOCKS5 proxy"]')).toBeNull();

    fixture.config = { team: { id: "team", name: "Team" }, features: { browser: true }, browserEngine: { kind: "engine", proxyEditable: true } };
    show();
    expect(host.querySelector('input[aria-label="SOCKS5 proxy"]')).not.toBeNull();
  });
});

describe("Built-in browser without Google Chrome", () => {
  const show = () => flushSync(() => root.render(createElement(BuiltInBrowserRow)));
  const row = () => host.textContent ?? "";

  it("says the bots use a basic browser, and how to fix it, while Google Chrome is not installed", () => {
    fixture.config = { features: { browser: true }, browserEngine: { kind: "engine", noChrome: true, myChrome: true } };
    show();
    expect(row()).toContain("Ready. Bots use a basic browser because Google Chrome isn't installed.");
    expect(row()).toContain("Many sites block it. Install Google Chrome and restart MausBot.");
    expect(row()).toContain("If a site still blocks bots, give the bot a My Chrome profile in Browser profiles.");
  });

  it("leaves out My Chrome where there is none to use", () => {
    fixture.config = { features: { browser: true }, browserEngine: { kind: "engine", noChrome: true, myChrome: false } };
    show();
    expect(row()).toContain("Install Google Chrome and restart MausBot.");
    expect(row()).not.toContain("My Chrome");
  });

  it("says only Ready when the bots' browser is Chrome, and nothing of Chrome while the browser is off", () => {
    fixture.config = { features: { browser: true }, browserEngine: { kind: "engine", myChrome: true } };
    show();
    expect(row()).toContain("Ready");
    expect(row()).not.toContain("Google Chrome");
    fixture.config = { features: { browser: false }, browserEngine: { kind: "engine", noChrome: true, myChrome: true } };
    show();
    expect(row()).not.toContain("Google Chrome");
  });
});

describe("Built-in browser that is not installed", () => {
  const show = () => flushSync(() => root.render(createElement(BuiltInBrowserRow)));

  it("says where to install it while the browser is on, and never asks a person who switched it off to", () => {
    const browserEngine = { kind: "unavailable", installable: true };
    fixture.config = { features: { browser: true }, browserEngine };
    show();
    expect(host.textContent).toContain("Not installed yet. Open a bot's screen and choose Browser to install it.");
    fixture.config = { features: { browser: false }, browserEngine };
    show();
    expect(host.textContent).not.toMatch(/install/i);
  });
});

describe("BrowserIdleTimeoutRow", () => {
  const show = () => flushSync(() => root.render(createElement(BrowserIdleTimeoutRow)));
  const select = () => host.querySelector<HTMLSelectElement>('select[aria-label="Close unused browsers after"]');

  it("shows when built-in browser is on, defaults to 10 min (3 on Cloud), and saves 0 (never) via PATCH /api/config", async () => {
    fixture.config = { features: { browser: false }, browserEngine: { kind: "engine" } };
    show();
    expect(select()).toBeNull();

    fixture.config = { features: { browser: true }, cloudHome: true, browserEngine: { kind: "engine" } };
    show();
    expect(select()?.value).toBe("3");
    expect([...select()!.options].map((option) => option.value), "a Cloud home offers no Never").not.toContain("0");
    fixture.config = { features: { browser: true }, cloudHome: true, browserEngine: { kind: "engine", idleTimeoutMinutes: 0 } };
    show();
    expect(select()?.value).toBe("3");

    fixture.config = { features: { browser: true }, browserEngine: { kind: "engine" } };
    show();
    expect(select()?.value).toBe("10");
    expect([...select()!.options].map((option) => option.value)).toContain("0");

    const saved = { features: { browser: true }, browserEngine: { kind: "engine", idleTimeoutMinutes: 0 } };
    fixture.api.mockResolvedValue(saved);
    flushSync(() => {
      select()!.value = "0";
      select()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved }));
    expect(fixture.api).toHaveBeenCalledWith("/api/config", {
      method: "PATCH",
      body: JSON.stringify({ browserEngine: { idleTimeoutMinutes: 0 } }),
    });
    show();
    expect(select()?.value).toBe("0");
  });
});

describe("BotBrowserRow", () => {
  const show = () => flushSync(() => root.render(createElement(BotBrowserRow)));
  const select = () => host.querySelector<HTMLSelectElement>('select[aria-label="Bots browse with"]');
  const config = (brave?: { chosen: boolean; installed: boolean }) => ({ features: { browser: true }, browserEngine: { kind: "engine", ...(brave ? { brave } : {}) } });

  it("shows only where Brave can be chosen, and saves the choice", async () => {
    fixture.config = config();
    show();
    expect(select()).toBeNull();
    fixture.config = config({ chosen: false, installed: true });
    show();
    expect(select()?.value).toBe("auto");
    const saved = config({ chosen: true, installed: true });
    fixture.api.mockResolvedValue(saved);
    flushSync(() => {
      select()!.value = "brave";
      select()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: saved }));
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/config", { method: "PATCH", body: JSON.stringify({ browserEngine: { browser: "brave" } }) });
    show();
    expect(select()?.value).toBe("brave");
  });

  it("says when the chosen Brave is not installed", () => {
    fixture.config = config({ chosen: true, installed: false });
    show();
    expect(host.textContent).toContain("Brave isn't installed here");
    expect(select()?.value).toBe("brave");
  });
});
