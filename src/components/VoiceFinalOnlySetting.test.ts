// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  config: { tts: {} } as Record<string, unknown>,
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: fixture.dispatch }),
}));

const { VoiceFinalOnlySetting } = await import("./VoiceFinalOnlySetting");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  fixture.config = { tts: {} };
  fixture.api.mockResolvedValue({ tts: { speakOnlyFinal: true } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

describe("VoiceFinalOnlySetting", () => {
  it("is off by default and saves the opt-in", async () => {
    await act(async () => root.render(createElement(VoiceFinalOnlySetting)));
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="Speak only final responses"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.click());
    expect(fixture.api).toHaveBeenCalledWith("/api/config", {
      method: "PUT",
      body: JSON.stringify({ tts: { speakOnlyFinal: true } }),
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { tts: { speakOnlyFinal: true } } });
  });

  it("shows a saved opt-in and can turn it back off", async () => {
    fixture.config = { tts: { speakOnlyFinal: true } };
    fixture.api.mockResolvedValue({ tts: {} });
    await act(async () => root.render(createElement(VoiceFinalOnlySetting)));
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="Speak only final responses"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(fixture.api).toHaveBeenCalledWith("/api/config", {
      method: "PUT",
      body: JSON.stringify({ tts: { speakOnlyFinal: false } }),
    });
  });
});
