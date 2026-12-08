// @vitest-environment happy-dom
import { createElement, useReducer } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";

const speechStart = vi.fn(async (_options?: unknown) => {});
const speechStop = vi.fn(async () => {});
let transcripts: Array<(line: { text?: string; partial?: boolean }) => void> = [];
window.ogb = {
  platform: "darwin",
  speechStart,
  speechStop,
  speechFinish: async () => {},
  onSpeechTranscript: (cb: (line: { text?: string; partial?: boolean }) => void) => { transcripts.push(cb); return () => { transcripts = transcripts.filter((one) => one !== cb); }; },
  onSpeechEnd: () => () => {},
} as unknown as typeof window.ogb;

const { CallOverlay } = await import("./CallView");
const { BotEditorStore, initialState, reducer } = await import("@/state/store");
const { currentCall, endCall, startCall } = await import("@/lib/call");
const { speaker } = await import("@/lib/tts");

const said = (id: string, text: string, role: "bot" | "user" = "bot"): Message => ({ id, role, kind: "text", text, at: 1 });
const ada = (messages: Message[]): Bot => ({
  id: "ada", threadId: "thread-ada", name: "Ada", title: "", description: "", color: "green",
  notifications: true, unread: false, messages, voice: "voice-1",
  modelSelection: { instanceId: "claude", model: "m" },
});

let root: Root;
let container: HTMLElement;
let speak: ReturnType<typeof vi.spyOn>;
function Page({ bot }: { bot: Bot }) {
  const [state, dispatch] = useReducer(reducer, { ...initialState, bots: [bot] });
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return createElement(BotEditorStore, { value, children: createElement(CallOverlay, { bot }) });
}
const show = (bot: Bot) => flushSync(() => root.render(createElement(Page, { bot })));
const bar = () => container.querySelector<HTMLElement>("[data-turns-call-bar]");
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

beforeEach(() => {
  speechStart.mockClear();
  speechStop.mockClear();
  speak = vi.spyOn(speaker, "speak").mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  startCall("ada");
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  endCall();
  speak.mockRestore();
});

describe("a Take turns call as a bar over the composer", () => {
  it("shows who, that it listens, and the words heard, with Mute and Hang up, and no full-screen cover", () => {
    show(ada([said("m1", "Hi")]));
    expect(bar()?.dataset.turnsCallBar).toBe("listening");
    expect(bar()?.getAttribute("aria-label")).toBe("Call with Ada");
    expect(bar()?.textContent).toContain("Listening");
    expect(bar()?.textContent).toContain("Say something…");
    expect(container.querySelector(".backdrop-blur-sm")).toBeNull();
    expect(speechStart).toHaveBeenCalledTimes(1);
    flushSync(() => transcripts.forEach((cb) => cb({ text: "what's on today", partial: true })));
    expect(container.querySelector("[data-call-words]")?.textContent).toBe("what's on today");
    expect(button("Mute")).not.toBeNull();
    expect(button("Hang up")).not.toBeNull();
  });

  it("mutes: the microphone stops and stays off until unmuted", () => {
    show(ada([]));
    flushSync(() => button("Mute")!.click());
    expect(speechStop).toHaveBeenCalled();
    expect(bar()?.textContent).toContain("Muted");
    expect(button("Unmute")?.getAttribute("aria-pressed")).toBe("true");
    speechStart.mockClear();
    flushSync(() => button("Unmute")!.click());
    expect(speechStart).toHaveBeenCalledTimes(1);
    expect(bar()?.textContent).toContain("Listening");
  });

  it("reads a new reply aloud, never older history loaded above the chat", () => {
    show(ada([said("m1", "Earlier"), said("m2", "Hello", "user")]));
    show(ada([said("old0", "From last week"), said("m1", "Earlier"), said("m2", "Hello", "user")]));
    expect(speak).not.toHaveBeenCalled();
    show(ada([said("old0", "From last week"), said("m1", "Earlier"), said("m2", "Hello", "user"), said("m3", "Here's today.")]));
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak.mock.calls[0]![0]).toBe("Here's today.");
  });

  it("hangs up on Escape, but not when Escape closes a menu", () => {
    show(ada([]));
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    const item = document.createElement("button");
    menu.append(item);
    document.body.append(menu);
    flushSync(() => item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(currentCall()).toBe("ada");
    flushSync(() => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(currentCall()).toBeNull();
    menu.remove();
  });
});
