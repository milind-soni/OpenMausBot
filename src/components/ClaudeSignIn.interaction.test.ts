// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, InstanceInfo } from "@/state/store";
import type { StoreSource } from "@/state/store-context";

const fixture = vi.hoisted(() => ({ api: vi.fn(), openExternal: vi.fn(), track: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: fixture.api }));
vi.mock("@/lib/analytics", () => ({ track: fixture.track }));
vi.mock("@/lib/app-links", () => ({ openExternalLink: fixture.openExternal }));
const { ApiError } = await import("@/state/store");
const { StoreSourceContext } = await import("@/state/store-context");
const { ClaudeSignIn } = await import("./ClaudeSignIn");

const CODE = "alice-12345678#state";
const waiting = { phase: "waiting", flowId: "flow-one", authorizationUrl: "https://claude.ai/oauth/authorize?code=true", expiresAt: "2030-01-01T00:15:00.000Z" };
const claude = (snapshot: Partial<InstanceInfo["snapshot"]> = {}, extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
  snapshot: { state: "available", authenticated: false, ...snapshot }, models: { default: "", options: [] }, ...extra,
} as InstanceInfo);

let root: Root;
let container: HTMLDivElement;
let state: Partial<AppState>;
const refreshInstances = vi.fn(async () => {});
const refreshModels = vi.fn(async () => {});
const dispatch = vi.fn();
const source: StoreSource = {
  getState: () => state as AppState, subscribe: () => () => {}, dispatch, refreshInstances, refreshModels, flushBotPatches: async () => null,
};

function render(instance: InstanceInfo, props: { own?: boolean; onDone?: (signedIn: boolean) => void } = {}) {
  flushSync(() => root.render(createElement(StoreSourceContext.Provider, { value: source }, createElement(ClaudeSignIn, { instance, ...props }))));
}
const settle = async () => { for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0); };
const text = () => container.textContent ?? "";
const button = (label: string) => [...container.querySelectorAll<HTMLElement>("button, a")].find((node) => node.textContent?.trim() === label);
const paths = () => fixture.api.mock.calls.map(([path]) => path as string);

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function openStepOne(instance = claude()) {
  fixture.api.mockResolvedValueOnce({ auth: waiting });
  render(instance);
  flushSync(() => button("Open Claude sign-in")!.click());
  await settle();
}

async function pasteAndFinish(code = CODE) {
  const input = container.querySelector<HTMLInputElement>("[data-claude-code] input")!;
  type(input, code);
  flushSync(() => container.querySelector<HTMLFormElement>("[data-claude-code]")!.requestSubmit());
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  fixture.api.mockReset();
  fixture.openExternal.mockReset().mockResolvedValue(undefined);
  fixture.track.mockReset();
  refreshInstances.mockClear();
  refreshModels.mockClear();
  state = {};
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("at the computer itself (Terminal)", () => {
  beforeEach(() => { state = { claudeSignIn: "terminal" }; });

  it("offers Terminal, the command for any terminal and an API key, and never a box for a code", () => {
    render(claude());
    expect(button("Sign in with Terminal")).toBeDefined();
    expect(text()).toContain("Or run this in any terminal.");
    expect(container.querySelector("code")?.textContent).toBe("claude auth login");
    expect(button("Use an API key instead")).toBeDefined();
    expect(container.querySelector("input")).toBeNull();
    expect(text()).not.toContain("Paste the code");
  });

  it("gives an added account its own command, which signs in to its own folder", () => {
    render(claude({}, { instanceId: "claude-work", claudeAccount: { configDir: "/x/.claude-work", signInCommand: "(export CLAUDE_CONFIG_DIR='/x/.claude-work'; 'claude' 'auth' 'login')", signInShell: "sh", isDefault: false } }));
    expect(container.querySelector("code")?.textContent).toBe("(export CLAUDE_CONFIG_DIR='/x/.claude-work'; 'claude' 'auth' 'login')");
  });

  it("opens Terminal, waits for the account to show up, and reports the sign-in", async () => {
    const onDone = vi.fn();
    fixture.api.mockResolvedValueOnce({ ok: true });
    render(claude(), { onDone });
    flushSync(() => button("Sign in with Terminal")!.click());
    await settle();
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude/auth/terminal", { method: "POST", body: "{}" });
    expect(text()).toContain("Waiting for you to finish in Terminal…");
    expect(container.querySelector("input")).toBeNull();
    // Only the cheap check runs while it waits; the engines are read again once, when it says signed in.
    fixture.api.mockResolvedValueOnce({ signedIn: false }).mockResolvedValueOnce({ signedIn: true });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fixture.api).toHaveBeenLastCalledWith("/api/instances/claude/auth/terminal");
    expect(refreshInstances).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(refreshInstances).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
    render(claude({ authenticated: true, account: { email: "a@example.test" } }), { onDone });
    await settle();
    expect(onDone).toHaveBeenCalledWith(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(refreshInstances).toHaveBeenCalledTimes(1);
  });

  it("says why when this viewer may not open Terminal", async () => {
    fixture.api.mockRejectedValueOnce(new ApiError("Only someone at this computer can open its Terminal.", 403));
    render(claude());
    flushSync(() => button("Sign in with Terminal")!.click());
    await settle();
    expect(container.querySelector("[role=alert]")?.textContent).toBe("Only someone at this computer can open its Terminal.");
    expect(button("Sign in with Terminal")).toBeDefined();
  });

  it("still uses the two steps for a person's own sign-in on a Team Cloud", () => {
    render(claude(), { own: true });
    expect(button("Open Claude sign-in")).toBeDefined();
    expect(button("Sign in with Terminal")).toBeUndefined();
  });
});

describe("away from the computer (in the app)", () => {
  it("is what a viewer gets when the server does not say", () => {
    render(claude());
    expect(button("Open Claude sign-in")).toBeDefined();
    expect(button("Sign in with Terminal")).toBeUndefined();
    expect(text()).toContain("This runs claude auth login on the computer running");
  });

  it("opens Claude's page first, then takes the code it shows", async () => {
    render(claude());
    expect(container.querySelector("input")).toBeNull();
    await openStepOne();
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude/auth/start", { method: "POST" });
    expect(fixture.openExternal).toHaveBeenCalledWith(waiting.authorizationUrl);
    expect(container.querySelector("label")?.textContent).toBe("Paste the code Claude shows");
    expect(button("Finish sign-in")).toBeDefined();
  });

  it("sends the code once, clears it, and never keeps it anywhere", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const onDone = vi.fn();
    fixture.api.mockResolvedValueOnce({ auth: waiting });
    render(claude(), { onDone });
    flushSync(() => button("Open Claude sign-in")!.click());
    await settle();
    fixture.api.mockResolvedValueOnce({ ok: true });
    await pasteAndFinish(` ${CODE} `);
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude/auth/complete", { method: "POST", body: JSON.stringify({ flowId: "flow-one", code: CODE }) });
    expect(paths().filter((path) => path.endsWith("/auth/complete"))).toHaveLength(1);
    expect(onDone).toHaveBeenCalledWith(true);
    expect(refreshModels).toHaveBeenCalledWith("claude");
    expect(fixture.track.mock.calls).toEqual([["engine_signed_in", { engine: "claude", method: "code" }]]);
    expect(container.innerHTML).not.toContain("alice-12345678");
    expect(setItem.mock.calls.flat().join(" ")).not.toContain("alice-12345678");
    expect(JSON.stringify(fixture.track.mock.calls)).not.toContain("alice-12345678");
  });

  it("keeps the flow open after a code Claude Code never took, with the field empty for the right one", async () => {
    await openStepOne();
    const refused = "That is not the code from Claude's page.";
    fixture.api.mockRejectedValueOnce(new ApiError(refused, 500)).mockResolvedValueOnce({ auth: waiting });
    await pasteAndFinish();
    expect(container.querySelector("[role=alert]")?.textContent).toBe(refused);
    expect(container.querySelector<HTMLInputElement>("[data-claude-code] input")!.value).toBe("");
    expect(container.innerHTML).not.toContain("alice-12345678");
    expect(fixture.track).not.toHaveBeenCalled();
  });

  it("ends the flow with Claude Code's own words when it refuses the code", async () => {
    await openStepOne();
    const refused = "Anthropic did not accept that code. Start sign-in again and paste the whole code it shows.";
    fixture.api.mockRejectedValueOnce(new ApiError(refused, 500)).mockResolvedValueOnce({ auth: { ...waiting, phase: "failed" } });
    await pasteAndFinish();
    expect(text()).toContain(refused);
    expect(container.querySelector("[data-claude-code]")).toBeNull();
    expect(button("Open Claude sign-in")).toBeDefined();
  });

  it("says the sign-in was interrupted when the server lost it", async () => {
    await openStepOne();
    const gone = "This sign-in was interrupted because the server stopped. Start sign-in again.";
    fixture.api.mockRejectedValueOnce(new ApiError(gone, 404, { error: gone, reason: "interrupted" }));
    await pasteAndFinish();
    expect(text()).toContain("This sign-in was interrupted. Start again.");
  });

  it.each(["085764", "08576412", "abc"])("says at once that %s is the emailed login code, and keeps Finish off", async (pasted) => {
    await openStepOne();
    type(container.querySelector<HTMLInputElement>("[data-claude-code] input")!, pasted);
    expect(text()).toContain("That looks like the login code Claude emails you.");
    expect((button("Finish sign-in") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the sign-in command's own words under Details", async () => {
    await openStepOne();
    expect(button("Details")).toBeUndefined();
    fixture.api.mockResolvedValue({ auth: { ...waiting, output: ["Opening browser to sign in…", "Paste code here if prompted >"] } });
    await vi.advanceTimersByTimeAsync(4_000);
    await settle();
    const details = button("Details")!;
    const output = container.querySelector<HTMLElement>("[data-claude-output]")!;
    expect(details.getAttribute("aria-expanded")).toBe("false");
    expect(details.getAttribute("aria-controls")).toBe(output.id);
    expect(output.hidden).toBe(true);
    flushSync(() => details.click());
    expect(output.hidden).toBe(false);
    expect(output.textContent).toBe("Opening browser to sign in…\nPaste code here if prompted >");
    expect(button("Use an API key instead")).toBeDefined();
  });

  it("says the link expired, and starts again from step one", async () => {
    await openStepOne();
    fixture.api.mockResolvedValue({ auth: { ...waiting, phase: "expired" } });
    await vi.advanceTimersByTimeAsync(4_000);
    await settle();
    expect(text()).toContain("This sign-in link expired. Start again.");
    expect(container.querySelector("[data-claude-code]")).toBeNull();
    fixture.api.mockReset().mockResolvedValueOnce({ auth: { ...waiting, flowId: "flow-two" } });
    flushSync(() => button("Open Claude sign-in")!.click());
    await settle();
    expect(fixture.api).toHaveBeenLastCalledWith("/api/instances/claude/auth/start", { method: "POST" });
    expect(container.querySelector("[data-claude-code]")).not.toBeNull();
  });

  it("signs a person's own Team Cloud account in through its own routes, with no API key offered", async () => {
    fixture.api.mockResolvedValueOnce({ auth: waiting });
    render(claude({}, { ownSignIn: true, readOnly: true }), { own: true });
    expect(button("Use an API key instead")).toBeUndefined();
    flushSync(() => button("Open Claude sign-in")!.click());
    await settle();
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude/own-auth/start", { method: "POST" });
  });
  it("starts the flow and returns the raw authorization URL for copying without opening the browser", async () => {
    fixture.api.mockResolvedValueOnce({ auth: waiting });
    const copyText = vi.fn(async () => true);
    vi.stubGlobal("ClipboardItem", undefined);
    vi.stubGlobal("ogb", { platform: "linux", openExternal: fixture.openExternal, copyText });
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    render(claude());
    flushSync(() => container.querySelector<HTMLButtonElement>("[data-copy-login-link]")!.click());
    await settle();
    expect(writeText.mock.calls.length + copyText.mock.calls.length).toBeGreaterThan(0);
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude/auth/start", { method: "POST" });
    expect(fixture.openExternal).not.toHaveBeenCalled();
  });
});
