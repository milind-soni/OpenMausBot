// @vitest-environment happy-dom
import { createElement, useReducer } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState } from "@/state/store";

const { CallNote } = await import("./CallNote");
const { BotEditorStore, initialState, reducer } = await import("@/state/store");
const { currentCall, endCall, startCall } = await import("@/lib/call");

let root: Root;
let container: HTMLElement;
let pageState: AppState;
function Page({ fix, onRetry }: { fix: "fishAudio" | null; onRetry: () => void }) {
  const [state, dispatch] = useReducer(reducer, initialState);
  pageState = state;
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return createElement(BotEditorStore, { value, children: createElement(CallNote, { callId: "ada", note: "Windows has no speech recognizer.", fix, onRetry, className: "" }) });
}
const render = (fix: "fishAudio" | null, onRetry = vi.fn()) => {
  flushSync(() => root.render(createElement(Page, { fix, onRetry })));
  return onRetry;
};
const button = () => container.querySelector("button:not([aria-label])") as HTMLButtonElement;

beforeEach(() => {
  sessionStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  startCall("ada");
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  endCall();
});

describe("a call's note when it stopped listening", () => {
  it("offers the key's row in Settings, and ends the call, when this computer has no recognizer a call can use", () => {
    const retry = render("fishAudio");
    expect(button().textContent).toBe("Add a key");
    flushSync(() => button().click());
    expect(retry).not.toHaveBeenCalled();
    expect(currentCall()).toBeNull();
    expect(pageState).toMatchObject({ appSettingsOpen: true, appSettingsSection: "connections" });
  });

  it("otherwise tries the microphone again and keeps the call", () => {
    const retry = render(null);
    expect(button().textContent).toBe("Try microphone again");
    flushSync(() => button().click());
    expect(retry).toHaveBeenCalledOnce();
    expect(currentCall()).toBe("ada");
    expect(pageState.appSettingsOpen).toBe(false);
  });

  it("hides its words once dismissed, keeps its button, and stays dismissed when the next try brings the same note back", () => {
    render(null);
    const words = () => container.textContent?.includes("Windows has no speech recognizer.");
    expect(words()).toBe(true);
    flushSync(() => (container.querySelector("button[aria-label]") as HTMLButtonElement).click());
    expect(words()).toBe(false);
    expect(button().textContent).toBe("Try microphone again");
    // The next try clears the note and puts it back, which mounts it afresh.
    flushSync(() => root.unmount());
    root = createRoot(container);
    render(null);
    expect(words()).toBe(false);
    expect(button().textContent).toBe("Try microphone again");
  });
});
