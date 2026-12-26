// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { BotEditorStore, type InstanceInfo, type useStore } from "@/state/store";
import { EngineSetup } from "./EngineSetup";

const NPM = "npm install -g @github/copilot";
// Installed but signed out: the card that asked for `copilot login` in a terminal.
const signedOut: InstanceInfo = {
  instanceId: "githubCopilot", driverKind: "copilotAgent", displayName: "GitHub Copilot",
  models: { default: "auto", options: [] }, snapshot: { state: "available", authenticated: false, version: "1.0.106" },
  authentication: { method: "device-code", signOut: false },
  install: { command: { darwin: NPM, linux: NPM }, signInCommand: "copilot login", platform: "linux", server: { package: "@github/copilot" } },
};
const desktop = { platform: "darwin", openInstallTerminal: vi.fn(async () => true), remoteClient: { active: false } };

let host: HTMLDivElement;
let root: Root;
function render(engine: InstanceInfo, ogb: object | undefined, cloudHome = false): string {
  vi.stubGlobal("ogb", ogb);
  const store = { state: { config: cloudHome ? { cloudHome: true } : {} }, dispatch: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as unknown as ReturnType<typeof useStore>;
  flushSync(() => root.render(createElement(BotEditorStore, { value: store, children: createElement(EngineSetup, { instance: engine }) })));
  return host.innerHTML;
}

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("GitHub Copilot sign-in", () => {
  it("signs in through GitHub's page and code on My Cloud, with no terminal command", () => {
    const html = render(signedOut, desktop, true);
    expect(html).toContain('data-device-sign-in="copilot"');
    expect(html).toContain("Sign in with your GitHub account so your bots can use GitHub Copilot");
    expect(html).toContain("Sign in to GitHub");
    expect(html).not.toContain("copilot login");
  });

  it("offers the same sign-in in the app of a person's own Linux server, with `copilot login` only behind Prefer a terminal?", () => {
    const html = render(signedOut, desktop);
    expect(html).toContain('data-device-sign-in="copilot"');
    expect(html).toContain("Sign in to GitHub");
    expect(html).toContain("Prefer a terminal?");
  });

  it.each([
    ["an account GitHub signed in", "login", "or sign in with a different account.", true],
    // A token leaves nothing to sign in to here.
    ["a token's account", "api-key", "or use a token from a different account.", false],
  ] as const)("says %s has no Copilot plan, links the plans, and offers another account only where that can help", (_whose, method, ending, switches) => {
    const html = render({
      ...signedOut, ...(method === "login" ? {} : { authentication: undefined }),
      snapshot: { ...signedOut.snapshot, paidPlanRequired: method, account: { email: "octo" }, authenticationUnavailableReason: "This GitHub account cannot use GitHub Copilot." },
    }, desktop);
    expect(html).toContain(`This GitHub account has no GitHub Copilot plan. Sign up for one, ask your company for access, ${ending}`);
    expect(html).toContain('href="https://github.com/features/copilot"');
    expect(html).not.toContain("Grok Build");
    expect(html.includes("Switch account")).toBe(switches);
  });
});
