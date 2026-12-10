// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { BotEditorStore, type useStore } from "@/state/store";
import { ClaudeSignIn } from "./ClaudeSignIn";
import { DeviceSignIn } from "./DeviceSignIn";

let host: HTMLDivElement;
let root: Root;

const store = {
  state: { config: {} },
  dispatch: vi.fn(),
  refreshInstances: vi.fn(async () => {}),
  refreshModels: vi.fn(async () => {}),
} as unknown as ReturnType<typeof useStore>;

function authResponse(body: object) {
  return new Response(JSON.stringify({ auth: body }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal("ClipboardItem", undefined);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("CopyLoginLinkButton preserves feedback across auth state transitions", () => {
  it.each([
    { outcome: "succeeds", shouldCopy: true, expectedText: "Sign-in link copied" },
    { outcome: "fails", shouldCopy: false, expectedText: "Could not copy" },
  ])("DeviceSignIn (browserPkce): shows '$expectedText' in waiting panel when initial async copy $outcome", async ({ shouldCopy, expectedText }) => {
    const openExternal = vi.fn(async () => {});
    const copyText = vi.fn(async (_text: string) => shouldCopy);
    vi.stubGlobal("ogb", { platform: "linux", openExternal, copyText });
    vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async () => {
      if (!shouldCopy) throw new Error("clipboard denied");
    });

    const waitingUrl = "https://auth.openai.com/api/accounts/authorize?state=pkce-1";
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/auth/status")
        ? authResponse({ phase: "waiting", flowId: "flow-1", authorizationUrl: waitingUrl, expiresAt })
        : authResponse({ phase: "waiting", flowId: "flow-1", authorizationUrl: waitingUrl, expiresAt }),
    ));

    flushSync(() => root.render(createElement(BotEditorStore, {
      value: store,
      children: createElement(DeviceSignIn, { instanceId: "chatgpt", browserPkce: true }),
    })));

    const initialCopyButton = host.querySelector<HTMLButtonElement>("[data-copy-login-link]")!;
    expect(initialCopyButton).not.toBeNull();
    expect(initialCopyButton.classList.contains("ui-button")).toBe(true);
    expect(initialCopyButton.classList.contains("ui-button-md")).toBe(true);
    initialCopyButton.click();

    await vi.waitFor(() => {
      expect(host.querySelector("a[href]")?.getAttribute("href")).toBe(waitingUrl);
      expect(host.querySelector<HTMLButtonElement>("[data-copy-login-link]")?.textContent).toContain(expectedText);
    });
    expect(openExternal).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: "succeeds", shouldCopy: true, expectedText: "Sign-in link copied" },
    { outcome: "fails", shouldCopy: false, expectedText: "Could not copy" },
  ])("ClaudeSignIn: shows '$expectedText' in waiting panel when initial async copy $outcome", async ({ shouldCopy, expectedText }) => {
    const openExternal = vi.fn(async () => {});
    const copyText = vi.fn(async (_text: string) => shouldCopy);
    vi.stubGlobal("ogb", { platform: "linux", openExternal, copyText });
    vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async () => {
      if (!shouldCopy) throw new Error("clipboard denied");
    });

    const waitingUrl = "https://claude.ai/oauth/authorize?code=true&state=s1";
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    vi.stubGlobal("fetch", vi.fn(async () =>
      authResponse({ phase: "waiting", flowId: "flow-c1", authorizationUrl: waitingUrl, expiresAt }),
    ));

    flushSync(() => root.render(createElement(BotEditorStore, {
      value: store,
      children: createElement(ClaudeSignIn, {
        instance: {
          instanceId: "claude",
          driverKind: "claudeAgent",
          displayName: "Claude",
          access: "subscription",
          snapshot: { state: "available", authenticated: false },
          models: { default: "", options: [] },
        } as never,
      }),
    })));

    const initialCopyButton = host.querySelector<HTMLButtonElement>("[data-copy-login-link]")!;
    expect(initialCopyButton).not.toBeNull();
    expect(initialCopyButton.classList.contains("ui-button")).toBe(true);
    expect(initialCopyButton.classList.contains("ui-button-md")).toBe(true);
    initialCopyButton.click();

    await vi.waitFor(() => {
      expect(host.querySelector("a[href]")?.getAttribute("href")).toBe(waitingUrl);
      expect(host.querySelector<HTMLButtonElement>("[data-copy-login-link]")?.textContent).toContain(expectedText);
    });
    expect(openExternal).not.toHaveBeenCalled();
  });
});
