// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { BotEditorStore, type InstanceInfo, type useStore } from "@/state/store";
import { EngineSetup } from "./EngineSetup";

const NPM = "npm install -g @minimax-ai/code";
// Installed but signed out: the card that asked for `mcode login` in a terminal.
const signedOut: InstanceInfo = {
  instanceId: "minimaxCode", driverKind: "minimaxCodeAgent", displayName: "MiniMax Code",
  models: { default: "agent-default", options: [] }, snapshot: { state: "available", authenticated: false, version: "0.8.8" },
  authentication: { method: "device-code", signOut: false },
  install: { command: { darwin: NPM, linux: NPM }, signInCommand: "mcode login", platform: "linux", server: { package: "@minimax-ai/code" } },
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

describe("MiniMax Code sign-in", () => {
  it("signs in through MiniMax's page and code on My Cloud, with no terminal command", () => {
    const html = render(signedOut, desktop, true);
    expect(html).toContain('data-device-sign-in="minimax"');
    expect(html).toContain("Sign in with your MiniMax account so your bots can use MiniMax Code");
    expect(html).toContain("Sign in to MiniMax");
    expect(html).not.toContain("mcode login");
  });

  it("offers the same in-app sign-in on the desktop, with `mcode login` only behind Prefer a terminal?", () => {
    const html = render(signedOut, desktop);
    expect(html).toContain('data-device-sign-in="minimax"');
    expect(html).toContain("Sign in to MiniMax");
    expect(html).toContain("Prefer a terminal?");
  });
});
