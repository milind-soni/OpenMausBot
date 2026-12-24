// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  config: { tts: { callPauseMs: 1_700 } } as Record<string, unknown>,
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config }, dispatch: fixture.dispatch }),
}));

const { VoiceCallPauseSetting } = await import("./VoiceCallPauseSetting");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  fixture.config = { tts: { callPauseMs: 1_700 } };
  fixture.api.mockResolvedValue({ tts: { callPauseMs: 2_500 } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

describe("VoiceCallPauseSetting", () => {
  it("shows the saved pause and saves a longer one", async () => {
    await act(async () => root.render(createElement(VoiceCallPauseSetting)));
    const select = host.querySelector("select")!;
    expect(select.value).toBe("1700");
    await act(async () => {
      select.value = "2500";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(fixture.api).toHaveBeenCalledWith("/api/config", {
      method: "PUT",
      body: JSON.stringify({ tts: { callPauseMs: 2_500 } }),
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { tts: { callPauseMs: 2_500 } } });
  });

  it("shows the default when nothing was saved, and keeps a saved value the choices do not offer", async () => {
    fixture.config = { tts: {} };
    await act(async () => root.render(createElement(VoiceCallPauseSetting)));
    expect(host.querySelector("select")!.value).toBe("1700");
    fixture.config = { tts: { callPauseMs: 2_000 } };
    await act(async () => root.render(createElement(VoiceCallPauseSetting)));
    const select = host.querySelector("select")!;
    expect(select.value).toBe("2000");
    expect([...select.options].map((option) => option.value)).toContain("2000");
  });
});
