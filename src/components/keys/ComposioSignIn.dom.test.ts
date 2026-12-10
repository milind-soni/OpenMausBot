// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fx = vi.hoisted(() => ({
  config: { composio: { configured: false, mode: "unavailable" } } as Record<string, unknown>,
  api: vi.fn(),
  dispatch: vi.fn(),
  saveKey: vi.fn(),
  opened: [] as string[],
}));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: (...args: unknown[]) => fx.api(...args) }));
vi.mock("@/state/store-select", async (original) => ({
  ...await original<typeof import("@/state/store-select")>(),
  useStoreSelector: <T,>(select: (state: { config: unknown }) => T) => select({ config: fx.config }),
  useStoreDispatch: () => fx.dispatch,
}));
vi.mock("@/lib/connector-oauth", () => ({ reserveConnectionPage: () => ({ open: async (url: string) => { fx.opened.push(url); return true; }, cancel: () => undefined }) }));
vi.mock("./key-save", () => ({ saveKey: (...args: unknown[]) => fx.saveKey(...args) }));

const { ComposioSignIn } = await import("./ComposioSignIn");

let host: HTMLDivElement;
let root: Root;
const text = () => host.textContent ?? "";
const settle = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); flushSync(() => {}); };
const press = (selector: string) => flushSync(() => host.querySelector<HTMLButtonElement>(selector)!.click());

beforeEach(() => {
  vi.useFakeTimers();
  setLocale("en");
  fx.api.mockReset();
  fx.dispatch.mockReset();
  fx.saveKey.mockReset();
  fx.opened.length = 0;
  fx.config = { composio: { configured: false, mode: "unavailable" } };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(ComposioSignIn)));
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const answers = (...polls: unknown[]) => fx.api.mockImplementation(async (_path: string, init?: { method?: string }) =>
  init?.method === "POST" ? { state: "waiting", url: "https://dashboard.composio.dev/?cliKey=s1" } : init?.method === "DELETE" ? { state: "none" } : polls.shift() ?? { state: "waiting" });

describe("Sign in with Composio", () => {
  it("opens Composio's page, waits, then saves the key exactly as a pasted one and says who is signed in", async () => {
    answers({ state: "waiting" }, { state: "linked", key: "uak_from_browser" });
    fx.saveKey.mockResolvedValue({ composio: { configured: true, personal: { orgName: "Acme" } } });
    press("[data-composio-sign-in-start]");
    await settle();
    expect(fx.opened).toEqual(["https://dashboard.composio.dev/?cliKey=s1"]);
    expect(text()).toContain("Waiting for you in the browser: approve OpenMausBot on composio.dev.");
    await settle(3_000);
    await settle(3_000);
    expect(fx.saveKey).toHaveBeenCalledWith(expect.objectContaining({ slot: "composioApiKey" }), "uak_from_browser", true);
    expect(fx.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { composio: { configured: true, personal: { orgName: "Acme" } } } });
    fx.config = { composio: { configured: true, mode: "self-hosted", personal: { orgName: "Acme" } } };
    flushSync(() => root.render(createElement(ComposioSignIn)));
    expect(text()).toContain("Signed in with Composio: Acme");
    expect(host.innerHTML).not.toContain("uak_from_browser");
  });

  it("says when ten minutes passed, or Composio refused, and offers the button again", async () => {
    answers({ state: "timedOut" });
    press("[data-composio-sign-in-start]");
    await settle();
    await settle(3_000);
    await settle();
    expect(text()).toContain("The sign-in wasn't finished within 10 minutes");
    answers({ state: "refused", reason: "Session not found or expired" });
    press("[data-composio-sign-in-start]");
    await settle();
    await settle(3_000);
    await settle();
    expect(text()).toContain("Composio didn't approve the sign-in (Session not found or expired). Try again.");
    expect(host.querySelector("[data-composio-sign-in-start]")).not.toBeNull();
    expect(fx.saveKey).not.toHaveBeenCalled();
  });

  it("stops waiting on Cancel and tells the server to forget the session", async () => {
    answers({ state: "linked", key: "uak_too_late" });
    press("[data-composio-sign-in-start]");
    await settle();
    press("[data-composio-sign-in-cancel]");
    await settle(6_000);
    expect(fx.api).toHaveBeenCalledWith("/api/connectors/composio-sign-in", { method: "DELETE" });
    expect(fx.saveKey).not.toHaveBeenCalled();
    expect(host.querySelector("[data-composio-sign-in-start]")).not.toBeNull();
  });

  it("is not offered where a personal key isn't, nor while one is in use", () => {
    for (const composio of [{ configured: false, personalKeysOff: true }, { configured: true, mode: "self-hosted", personal: { orgName: "Acme" } }]) {
      fx.config = { composio };
      flushSync(() => root.render(createElement(ComposioSignIn)));
      expect(host.querySelector("[data-composio-sign-in]")).toBeNull();
    }
  });
});
