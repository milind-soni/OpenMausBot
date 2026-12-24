// @vitest-environment happy-dom
// The sign-in a Cloud's failed turn shows inside its chat row, beside the dialogs that keep the keyboard to themselves
// (the command palette, a small Settings dialog): they hold Tab and Escape only while open, and give focus back to the row.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { InstanceInfo, Message } from "@/state/store";
import { failedTurnTool } from "../../shared/failed-turn";
import { CLOUD_NOT_SIGNED_IN } from "../../shared/sign-in-notice";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: vi.fn(async () => ({ hits: [] })), useStore: () => ({
    state: { ...original.initialState, config: {}, instances: [] as InstanceInfo[], bots: [], groups: [] },
    dispatch: fixture.dispatch, refreshInstances: vi.fn(), refreshModels: vi.fn(),
  }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "darwin" }, localComputer: { available: true } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { FailedTurnRow } = await import("./FailedTurnRow");
const { CommandPalette, openCommandPalette } = await import("./CommandPalette");
const { SettingsDialog } = await import("./settings/SettingsDialog");

const signedOut = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state: "available", authenticated: false },
  install: { command: { darwin: "x", linux: "x", win32: "x" }, signInCommand: "claude /login", server: { package: "@anthropic-ai/claude-code" } },
  authentication: { method: "paste-code" },
  models: { default: "sonnet", options: [] },
} as unknown as InstanceInfo;
const refused: NonNullable<Message["tool"]> = failedTurnTool("Claude isn't signed in on My Cloud yet.",
  { setup: true, text: { key: CLOUD_NOT_SIGNED_IN.plain, params: { name: "Claude" } } });

let host: HTMLDivElement;
let root: Root;
const onDialogClose = vi.fn();

function show(dialogOpen = false) {
  flushSync(() => root.render(createElement("div", null,
    createElement("div", { "data-chat": "" }, createElement(FailedTurnRow, { tool: refused, engine: signedOut, botId: "scout", threadId: "thread-scout" })),
    createElement(CommandPalette),
    dialogOpen ? createElement(SettingsDialog, { title: "Rename", onClose: onDialogClose, children: createElement("input", { "aria-label": "Name" }) }) : null)));
}
const signIn = () => [...host.querySelectorAll<HTMLButtonElement>("[data-chat] button")].find((button) => button.textContent?.includes("Open Claude sign-in"))!;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
function press(target: Element, key: string) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  flushSync(() => { target.dispatchEvent(event); });
  return event;
}

beforeEach(() => {
  setLocale("en");
  fixture.dispatch.mockReset();
  onDialogClose.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("the sign-in inside a failed turn's row, with dialogs that hold the keyboard", () => {
  it("keeps its own Tab and Escape while no dialog is open", () => {
    show();
    signIn().focus();
    expect(press(signIn(), "Tab").defaultPrevented).toBe(false);
    expect(press(signIn(), "Escape").defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(signIn());
    expect(dialog()).toBeNull();
  });

  it("gets focus back when the command palette opened over it closes", () => {
    show();
    signIn().focus();
    flushSync(() => openCommandPalette());
    expect(dialog()!.contains(document.activeElement)).toBe(true);
    press(document.activeElement!, "Escape");
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(signIn());
    expect(press(signIn(), "Tab").defaultPrevented).toBe(false);
  });

  it("gets focus back when a small Settings dialog opened over it closes", () => {
    show();
    signIn().focus();
    show(true);
    expect(dialog()!.contains(document.activeElement)).toBe(true);
    press(document.activeElement!, "Escape");
    expect(onDialogClose).toHaveBeenCalledTimes(1);
    show(false);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(signIn());
  });

  it("is not reached by Tab while the palette is open, and opens Settings at no AI by itself", () => {
    show();
    signIn().focus();
    flushSync(() => openCommandPalette());
    const input = dialog()!.querySelector("input")!;
    const close = dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    close.focus();
    expect(press(close, "Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
});
