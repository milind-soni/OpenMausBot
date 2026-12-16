// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PageViewerContext } from "@/lib/cloud-sign-in";
import { useEngineFocus } from "@/lib/engine-focus";
import type { WelcomeViewer } from "@/lib/onboarding";
import { StoreContext, type Bot, type InstanceInfo } from "@/state/store";
import { CloudSignInLine } from "./CloudSignInLine";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OWNER: WelcomeViewer = { hosted: true, canSave: true, cloudHome: true };
const bot = (id = "kai"): Bot => ({ id, name: "Kai", modelSelection: { instanceId: "claude", model: "sonnet" } } as Bot);
const claude = (snapshot: Partial<InstanceInfo["snapshot"]>): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state: "available", ...snapshot } as InstanceInfo["snapshot"],
  install: { command: { darwin: "x", linux: "x", win32: "x" }, signInCommand: "claude /login", server: { package: "@anthropic-ai/claude-code" } },
  models: { default: "sonnet", options: [] },
} as InstanceInfo);

let host: HTMLDivElement;
let root: Root;
let dispatch: ReturnType<typeof vi.fn>;
let focused: ReturnType<typeof useEngineFocus> = null;

function Focus() {
  focused = useEngineFocus();
  return null;
}
function render(engine: InstanceInfo, viewer: WelcomeViewer | null = OWNER, shown: Bot = bot()) {
  const value = { state: { bots: [shown], instances: [engine] }, dispatch } as never;
  act(() => root.render(createElement(StoreContext.Provider, { value },
    createElement(PageViewerContext, { value: viewer }, createElement(CloudSignInLine, { bot: shown }), createElement(Focus)))));
}
const line = () => host.querySelector("[data-cloud-sign-in-line]");

beforeEach(() => {
  dispatch = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

describe("the line above the message box on a Cloud", () => {
  it("says the open bot's AI isn't signed in here, and opens Settings → AI on that AI", () => {
    render(claude({ authenticated: false }));
    expect(line()?.getAttribute("role")).toBe("status");
    expect(line()?.textContent).toContain("Claude isn't signed in on My Cloud yet, so Kai can't answer here. Your computer's sign-in doesn't carry over.");
    const button = line()!.querySelector("button")!;
    expect(button.textContent).toBe("Sign in to Claude");
    expect(line()!.querySelectorAll("button")).toHaveLength(1);
    act(() => button.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "engines" });
    expect(focused?.instanceId).toBe("claude");
  });

  it("goes as soon as the AI's status says it is signed in, and stays away while that is not known", () => {
    render(claude({ authenticated: false }));
    expect(line()).not.toBeNull();
    render(claude({ authenticated: true }));
    expect(line()).toBeNull();
    render(claude({ unverified: true }));
    expect(line()).toBeNull();
  });

  it("is for a Cloud's owner and admins, never a team member nor the computer's own page", () => {
    const out = claude({ authenticated: false });
    render(out, { ...OWNER, teamRole: "admin" });
    expect(line()).not.toBeNull();
    render(out, { ...OWNER, teamRole: "member" });
    expect(line()).toBeNull();
    render(out, { hosted: false, canSave: true });
    expect(line()).toBeNull();
    render(out, null);
    expect(line()).toBeNull();
  });

  it("names a Team Cloud by its own name", () => {
    render(claude({ authenticated: false }), { ...OWNER, teamRole: "admin", teamName: "Northwind" });
    expect(line()?.textContent).toContain("Claude isn't signed in on Northwind yet, so Kai can't answer here. Your computer's sign-in doesn't carry over.");
    expect(line()?.textContent).not.toContain("My Cloud");
  });

  it("is never shown for a My Cloud bot opened in place on the computer's page", () => {
    render(claude({ authenticated: false }), OWNER, bot("cloud:kai"));
    expect(line()).toBeNull();
  });

  it("is no sign-in prompt for an account out of credits, which its AI's status still reads as signed in", () => {
    const credits = { id: "f", at: 2, role: "bot", kind: "activity", tool: { name: "error: Your Anthropic account is out of credits. Add credits with Anthropic, then run it again.", ok: false, setup: true } };
    render(claude({ authenticated: true }), OWNER, { ...bot(), messages: [credits] } as unknown as Bot);
    expect(line()).toBeNull();
  });
});
