// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PageViewerContext } from "@/lib/cloud-sign-in";
import { LOCAL_VIEWER, type WelcomeViewer } from "@/lib/onboarding";
import { StoreContext, type Bot, type InstanceInfo, type Message } from "@/state/store";
import { NoAiLine } from "./NoAiLine";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (instanceId = "", id = "maus"): Bot => ({ id, name: "Maus", modelSelection: { instanceId, model: "" } } as Bot);
const claude = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "unavailable" },
  install: { command: { darwin: "x", linux: "x", win32: "x" }, signInCommand: "claude /login", server: { package: "@anthropic-ai/claude-code" } },
  models: { default: "", options: [] },
} as unknown as InstanceInfo;
const intro = (dismissed: boolean): Message => ({ id: "intro", at: 1, role: "bot", kind: "options", card: { onboarding: true, options: [], ...(dismissed ? { dismissed: true } : {}) } } as unknown as Message);

const engine = (instanceId: string, driverKind: string, displayName: string, snapshot: object, extra: object = {}) =>
  ({ ...claude, instanceId, driverKind, displayName, snapshot, models: { default: `${instanceId}-model`, options: [] }, ...extra } as unknown as InstanceInfo);
const signedOut = engine("claude", "claudeAgent", "Claude", { state: "available", authenticated: false });
const codex = engine("codex", "codex", "Codex", { state: "available", authenticated: true });

let host: HTMLDivElement;
let root: Root;
let dispatch: ReturnType<typeof vi.fn>;

function render({ shown = bot(), viewer = LOCAL_VIEWER, messages = [], instances = [claude], newBotsUse }: {
  shown?: Bot; viewer?: WelcomeViewer | null; messages?: Message[]; instances?: InstanceInfo[]; newBotsUse?: string;
} = {}) {
  const value = { state: { bots: [shown], instances, config: { newBots: { instanceId: newBotsUse } } }, dispatch } as never;
  act(() => root.render(createElement(StoreContext.Provider, { value },
    createElement(PageViewerContext, { value: viewer }, createElement(NoAiLine, { bot: shown, messages })))));
}
const line = () => host.querySelector("[data-no-ai-line]");
const actions = () => [...line()!.querySelectorAll("button")].map((button) => button.textContent);
const press = (label: string) => act(() => [...line()!.querySelectorAll("button")].find((button) => button.textContent === label)!.click());

beforeEach(() => {
  dispatch = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ instances: [claude] }))));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("the line above the message box while a bot has no AI", () => {
  it("says what is missing and opens Connect an AI in place", () => {
    render();
    expect(line()?.getAttribute("role")).toBe("status");
    expect(line()?.textContent).toContain("Maus needs an AI to answer. Connect one you already use, or install OpenCode to use its free models.");
    act(() => line()!.querySelector("button")!.click());
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Connect an AI");
    expect(host.querySelector('[role="dialog"]')?.closest(".ui-scrim")?.classList.contains("pointer-events-auto")).toBe(true);
  });

  it("goes once the bot has an AI, and leaves an open dialog to finish", () => {
    render();
    act(() => line()!.querySelector("button")!.click());
    render({ shown: bot("claude") });
    expect(line()).toBeNull();
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("waits for MausBot's intro, which offers the same, until the person has written", () => {
    render({ messages: [intro(false)] });
    expect(line()).toBeNull();
    render({ messages: [intro(true)] });
    expect(line()).not.toBeNull();
  });

  it.each([
    ["the AIs are not known yet", { instances: [] }],
    ["the page's viewer is not known yet", { viewer: null }],
    ["the viewer can't connect one", { viewer: { hosted: false, canSave: false } }],
    ["a hosted workspace", { viewer: { hosted: true, canSave: true } }],
    ["a My Cloud, whose own page asks", { viewer: { hosted: false, canSave: true, cloudHome: true } }],
    ["a bot that lives in another place", { shown: bot("", "cloud:maus") }],
  ])("stays away while %s", (_label, options) => {
    render(options);
    expect(line()).toBeNull();
  });
});

describe("the line while the AI saved for new bots can't run", () => {
  const OUT = "Maus has no AI yet. New bots use Claude, and it isn't signed in. Sign in to Claude, or choose another AI for Maus.";
  const NOT_READY = "Maus has no AI yet. New bots use Claude, and it isn't ready. Set up Claude, or choose another AI for Maus.";

  it("names the signed-out AI, and moves the bot to the ready one only when the person says so", () => {
    render({ instances: [signedOut, codex], newBotsUse: "claude" });
    expect(line()?.textContent).toContain(OUT);
    expect(actions()).toEqual(["Sign in to Claude", "Use Codex for Maus"]);
    expect(dispatch).not.toHaveBeenCalled();
    press("Use Codex for Maus");
    expect(dispatch.mock.calls).toEqual([
      [{ type: "setModel", botId: "maus", selection: { instanceId: "codex", model: "codex-model" } }],
      [{ type: "notice", notice: null }],
    ]);
  });

  it("opens the signed-out AI's own settings", () => {
    render({ instances: [signedOut, codex], newBotsUse: "claude" });
    press("Sign in to Claude");
    expect(dispatch.mock.calls).toEqual([[{ type: "toggleAppSettings", open: true, section: "engines" }]]);
  });

  it("offers to connect one while no other is ready", () => {
    render({ instances: [signedOut], newBotsUse: "claude" });
    expect(actions()).toEqual(["Sign in to Claude", "Connect an AI"]);
  });

  it.each([
    ["not installed", { state: "unavailable" }, {}],
    ["short of its API key", { state: "available", authenticated: false, version: "2.1.0" }, { access: "api" }],
    ["signed in to an account that can't run it", { state: "available", authenticated: false, authenticationUnavailableReason: "No plan." }, {}],
    ["its organization's to sign in", { state: "available", authenticated: false }, { managed: { organizationId: "acme", organizationName: "Acme" } }],
  ])("never says signed out of one that is %s", (_label, snapshot, extra) => {
    render({ instances: [engine("claude", "claudeAgent", "Claude", snapshot, extra), codex], newBotsUse: "claude" });
    expect(line()?.textContent).toContain(NOT_READY);
    expect(actions()).toEqual(["Set up Claude", "Use Codex for Maus"]);
  });

  it.each([
    ["its status check did not finish", engine("claude", "claudeAgent", "Claude", { state: "unavailable", busy: true })],
    ["it is ready", engine("claude", "claudeAgent", "Claude", { state: "available", authenticated: true })],
  ])("says nothing about it while %s", (_label, saved) => {
    render({ instances: [saved, codex], newBotsUse: "claude" });
    expect(actions()).toEqual(["Connect an AI"]);
  });

  it.each([
    ["didn't answer its test", { aiTest: "failed" }],
    ["is not allowed by the organization", { policy: { organizationName: "Acme", reason: "No." } }],
    ["offers no model", { models: { default: "", options: [] } }],
  ])("doesn't offer another AI that %s", (_label, extra) => {
    render({ instances: [signedOut, { ...codex, ...extra } as InstanceInfo], newBotsUse: "claude" });
    expect(actions()).toEqual(["Sign in to Claude", "Connect an AI"]);
  });

  it("shows beside MausBot's intro when another AI is ready, which the intro never offers", () => {
    render({ instances: [signedOut, codex], newBotsUse: "claude", messages: [intro(false)] });
    expect(actions()).toContain("Use Codex for Maus");
    render({ instances: [signedOut], newBotsUse: "claude", messages: [intro(false)] });
    expect(line()).toBeNull();
  });
});
