// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ platform: "win32", api: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({ state: { config: { tts: { configured: true, provider: "system", voice: "" } } }, dispatch: vi.fn() }),
}));
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { host: { platform: fixture.platform }, dictation: { available: true, engine: "windows-speech", onDevice: true } }, ready: true }),
}));

const { VoiceSettings } = await import("./VoiceSettings");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot: Bot = {
  id: "pepper", threadId: "t", name: "pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, messages: [], modelSelection: { instanceId: "codex", model: "m" },
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  fixture.api.mockResolvedValue({ voices: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const builtIn = () => [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')].find((radio) => radio.textContent?.startsWith("Built-in"));

it("offers this PC's own voices on Windows, with no key", async () => {
  fixture.platform = "win32";
  await act(async () => root.render(createElement(VoiceSettings, { bot, onPatch: vi.fn() })));
  expect(builtIn()?.textContent).toBe("Built-in Windows voices");
  expect(builtIn()?.disabled).toBe(false);
  expect(host.textContent).toContain("the voices are the ones already installed on this PC.");
});

it("keeps them off on Linux, saying where they exist", async () => {
  fixture.platform = "linux";
  await act(async () => root.render(createElement(VoiceSettings, { bot, onPatch: vi.fn() })));
  expect(builtIn()?.textContent).toBe("Built-in Mac voices");
  expect(builtIn()?.disabled).toBe(true);
  expect(builtIn()?.title).toBe("Built-in voices are available only on macOS and Windows");
});
