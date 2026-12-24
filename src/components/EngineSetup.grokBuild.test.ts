// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { BotEditorStore, type InstanceInfo, type useStore } from "@/state/store";
import { EngineSetup } from "./EngineSetup";

const grokBuild = (snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
  instanceId: "grokBuild", driverKind: "grokBuild", displayName: "Grok Build",
  models: { default: "auto", options: [] }, snapshot,
  authentication: { method: "device-code", signOut: true },
  install: { docsUrl: "https://cursor.com/docs/api/sdk/typescript" },
});
const signedOut = grokBuild({ state: "available", authenticated: false, version: "1.5.3" });
const missing = grokBuild({ state: "unavailable", reason: "Grok Build's engine files are missing from this install. Reinstall OpenMausBot." });

const desktop = { platform: "darwin", openInstallTerminal: vi.fn(async () => true), remoteClient: { active: false } };
const pairedDesktop = { ...desktop, remoteClient: { active: true } };

let host: HTMLDivElement;
let root: Root;
const dispatch = vi.fn();
function render(engine: InstanceInfo, ogb: object | undefined, cloudHome = false): string {
  vi.stubGlobal("ogb", ogb);
  const store = { state: { config: cloudHome ? { cloudHome: true } : {} }, dispatch, refreshInstances: vi.fn(), refreshModels: vi.fn() } as unknown as ReturnType<typeof useStore>;
  flushSync(() => root.render(createElement(BotEditorStore, { value: store, children: createElement(EngineSetup, { instance: engine }) })));
  return host.innerHTML;
}

beforeEach(() => {
  setLocale("en");
  dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Grok Build signed out: the in-app link", () => {
  it.each([
    ["a server's page in a browser", undefined, false],
    ["the desktop app", desktop, false],
    ["a desktop paired to another server", pairedDesktop, false],
    ["My Cloud in the desktop app's window", desktop, true],
  ] as const)("signs in with the SDK's own link on %s, with no terminal command", (_where, ogb, cloudHome) => {
    const html = render(signedOut, ogb, cloudHome);
    expect(html).toContain('data-device-sign-in="grokBuild"');
    expect(html).toContain("Sign in with your Grok Build account");
    expect(html).toContain("Sign in to Grok Build");
    expect(html).not.toContain("Prefer a terminal?");
    expect(html).not.toMatch(/grok login|cursor-agent|Connect ChatGPT/);
  });
});

describe("Grok Build cannot run here", () => {
  it("says why in one line, with nothing to install or paste", () => {
    const html = render(missing, desktop);
    expect(html).toContain("Grok Build's engine files are missing from this install");
    expect(html).not.toContain("data-device-sign-in");
    expect(html).not.toContain("curl ");
  });
});

describe("Grok Build on an account without a paid plan", () => {
  const free = (method: "login" | "api-key") => grokBuild({ state: "available", authenticated: false, version: "1.5.3", paidPlanRequired: method,
    account: { method }, authenticationUnavailableReason: "Grok Build needs a paid plan. Upgrade this account or sign in with a different one." });

  it("says it needs a paid plan, links the plans, and offers no sign-in that would only sign the same account in again", () => {
    const html = render(free("login"), desktop);
    expect(html).toContain('data-paid-plan-required="login"');
    expect(html).toContain("Grok Build needs a paid plan. Upgrade this account or sign in with a different one.");
    expect(html).toContain('href="https://grok.com/pricing"');
    expect(html).toContain("See Grok Build plans");
    expect(html).not.toContain("data-device-sign-in");
  });

  it("names the key for an account a key set on the server signs in", () => {
    const html = render(free("api-key"), undefined);
    expect(html).toContain("Upgrade the account that owns CURSOR_API_KEY or use a key from a paid account.");
  });

  it("says it in the person's language", () => {
    setLocale("pt-br");
    try {
      expect(render(free("login"), undefined)).toContain("O Grok Build precisa de um plano pago.");
    } finally {
      setLocale("en");
    }
  });
});
