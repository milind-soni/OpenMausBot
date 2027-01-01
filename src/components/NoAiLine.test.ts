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

let host: HTMLDivElement;
let root: Root;

function render({ shown = bot(), viewer = LOCAL_VIEWER, messages = [], instances = [claude] }: {
  shown?: Bot; viewer?: WelcomeViewer | null; messages?: Message[]; instances?: InstanceInfo[];
} = {}) {
  const value = { state: { bots: [shown], instances }, dispatch: vi.fn() } as never;
  act(() => root.render(createElement(StoreContext.Provider, { value },
    createElement(PageViewerContext, { value: viewer }, createElement(NoAiLine, { bot: shown, messages })))));
}
const line = () => host.querySelector("[data-no-ai-line]");

beforeEach(() => {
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
