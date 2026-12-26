// @vitest-environment happy-dom
import { createElement, useReducer } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group, Message } from "@/state/store";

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
const { default: GroupCall } = await import("./GroupCallBody");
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
/** What a bot's call has said, block by block. */
let spoken: string[] = [];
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
  spoken = [];
  vi.spyOn(speaker, "prepareText").mockImplementation(async (text) => [text]);
  vi.spyOn(speaker, "begin").mockImplementation(() => ({
    push: (block) => { spoken.push(block); }, end: async () => {}, prepare: async (text) => [text], identify: () => {}, cancel: () => {}, fail: () => {},
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  startCall("ada");
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  endCall();
  vi.restoreAllMocks();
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

  it("reads a new reply aloud, never older history loaded above the chat", async () => {
    show(ada([said("m1", "Earlier"), said("m2", "Hello", "user")]));
    show(ada([said("old0", "From last week"), said("m1", "Earlier"), said("m2", "Hello", "user")]));
    expect(speaker.prepareText).not.toHaveBeenCalled();
    show(ada([said("old0", "From last week"), said("m1", "Earlier"), said("m2", "Hello", "user"), said("m3", "Here's today.")]));
    await vi.waitFor(() => expect(spoken).toEqual(["Here's today."]));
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

const ENDED = "The call ended by itself. Call again to keep talking.";

describe.each(["bot", "room"])("Take turns with a pending card in a %s", (target) => {
  const dispatch = vi.fn();
  const original = window.ogb;
  function render(messages: Message[], threadId = "original", memberIds = ["ada"], callPauseMs = 1200, switchingTo?: string) {
    const bot = { ...ada(messages), threadId, switchingTo };
    const group: Group = {
      id: "ada", threadId, name: "Team", memberIds,
      defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, messages,
    };
    const value = {
      state: { ...initialState, bots: [bot], config: { tts: { callPauseMs } } as NonNullable<typeof initialState.config> }, dispatch, flushBotPatches: async () => null,
      refreshInstances: async () => {}, refreshModels: async () => {},
    };
    const children = target === "bot" ? createElement(CallOverlay, { bot }) : createElement(GroupCall, { group, members: [bot] });
    flushSync(() => root.render(createElement(BotEditorStore, { value, children })));
  }

  afterEach(() => {
    window.ogb = original;
    dispatch.mockClear();
  });

  const card = (tool?: string): Message => ({
    id: "request", role: "bot", kind: "options", at: 1,
    card: { title: "Proceed?", subtitle: "Choose", options: ["Yes", "No"], requestId: "other-thread-request", tool },
  });

  it.each(["Bash", undefined])("stops remote speech before answering %s and ignores late finals", (tool) => {
    window.ogb = { ...original, app: { ownPage: false } } as typeof window.ogb;
    render([]);
    expect(speechStart).toHaveBeenCalledOnce();
    const [late] = transcripts;
    speechStop.mockClear();
    render([card(tool)]);
    expect(speechStop).toHaveBeenCalled();
    expect(container.textContent).toContain("Answer on screen");
    expect(speak).not.toHaveBeenCalled();
    expect(speaker.prepareText).not.toHaveBeenCalled();
    flushSync(() => late!({ text: "yes", partial: false }));
    render([]);
    expect(speechStart).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    expect(button("Hang up")).not.toBeNull();
  });

  it("does not start capture on a paired Mac with a pending question", () => {
    window.ogb = { ...original, remoteClient: { active: true } } as typeof window.ogb;
    render([card()]);
    expect(speechStart).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
    expect(speaker.prepareText).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Answer on screen");
  });

  it("does not reopen the mic on a different remote thread", () => {
    window.ogb = { ...original, app: { ownPage: false } } as typeof window.ogb;
    render([card()]);
    render([], "different");
    expect(currentCall()).toBeNull();
    expect(speechStart).not.toHaveBeenCalled();
  });

  it.each([
    [true, "success", "ok"], [false, "success", "ok"],
    [true, "beforeResume", "reject"], [true, "beforeResume", "false"],
    [true, "muted", "reject"], [true, "muted", "false"],
    [true, "listen", "reject"], [true, "pause", "reject"], [true, "resume", "reject"],
    [true, "listen", "false"], [true, "pause", "false"], [true, "resume", "false"],
  ] as const)("handles native mic requests across mute and unmute (activation %s, %s, %s)", async (active, action, result) => {
      const { promise: pending, resolve, reject } = Promise.withResolvers<boolean>();
      const roomSpeech = {
        begin: vi.fn(async (_key: string, _room: string, _thread: string) => true),
        listen: vi.fn(async () => true), pause: vi.fn(async () => true),
        stop: vi.fn(async () => true), subscribe: vi.fn((_key: string, _report: (status: "ended") => void) => vi.fn()),
      };
      if (action === "beforeResume") roomSpeech.listen.mockReturnValueOnce(pending);
      if (action === "resume") roomSpeech.listen.mockResolvedValueOnce(true).mockReturnValueOnce(pending);
      if (action === "listen" || action === "pause") roomSpeech[action].mockReturnValueOnce(pending);
      if (action === "muted") roomSpeech.pause.mockReturnValueOnce(pending);
      window.ogb = { ...original, app: { ownPage: false, version: "test" }, roomSpeech } as typeof window.ogb;
      const prior = Object.getOwnPropertyDescriptor(navigator, "userActivation");
      const activation = { isActive: active };
      Object.defineProperty(navigator, "userActivation", { configurable: true, value: activation });
      try {
        render([]);
        if (!active) {
          await Promise.resolve();
          expect(roomSpeech.begin).not.toHaveBeenCalled();
          const start = Array.from(container.querySelectorAll("button")).find(b => b.textContent === (target === "room" ? "Call Team" : "Call Ada"));
          activation.isActive = true;
          flushSync(() => start!.click());
        }
      } finally {
        if (prior) Object.defineProperty(navigator, "userActivation", prior);
        else Reflect.deleteProperty(navigator, "userActivation");
      }
      await vi.waitFor(() => expect(roomSpeech.listen).toHaveBeenCalledOnce());
      const key = roomSpeech.begin.mock.calls[0]![0];
      expect(roomSpeech.begin).toHaveBeenCalledWith(key, "ada", "original", target === "bot", undefined);
      expect(speechStart).not.toHaveBeenCalled();
      flushSync(() => button("Mute")!.click());
      expect(roomSpeech.pause).toHaveBeenCalledWith(key);
      render([], "original", ["ada"], 1700);
      await Promise.resolve();
      expect(roomSpeech.stop).not.toHaveBeenCalled();
      expect(roomSpeech.begin).toHaveBeenCalledOnce();
      if (action !== "muted" && action !== "beforeResume") {
        flushSync(() => button("Unmute")!.click());
        expect(roomSpeech.listen).toHaveBeenCalledTimes(2);
        expect(roomSpeech.listen).toHaveBeenLastCalledWith(key, 1700);
      }
      if (result === "false") {
        resolve(false);
        await expect(pending).resolves.toBe(false);
      } else if (result === "reject") {
        reject(new Error("microphone request failed"));
        await expect(pending).rejects.toThrow("microphone request failed");
      }
      if (action === "resume" || action === "muted") {
        expect(currentCall()).toBeNull();
        expect(dispatch.mock.calls).toEqual([[{ type: "error", message: ENDED }]]);
        return;
      }
      expect(currentCall()).toBe("ada");
      expect(roomSpeech.stop).not.toHaveBeenCalled();
      if (action === "beforeResume") {
        expect(roomSpeech.listen).toHaveBeenCalledOnce();
        flushSync(() => button("Unmute")!.click());
        expect(roomSpeech.listen).toHaveBeenCalledTimes(2);
        expect(roomSpeech.listen).toHaveBeenLastCalledWith(key, 1700);
      }
      if (result === "reject") {
        const [subscribedKey, report] = roomSpeech.subscribe.mock.calls[0]!;
        expect(subscribedKey).toBe(key);
        flushSync(() => report("ended"));
        expect(currentCall()).toBeNull();
        expect(dispatch.mock.calls).toEqual([[{ type: "error", message: ENDED }]]);
        return;
      }
      render([card()]);
      expect(roomSpeech.stop).toHaveBeenCalledWith(key);
      expect(container.textContent).toContain("Answer on screen");
      expect(dispatch).not.toHaveBeenCalled();
    });

  it.each([
    ["refused", undefined, "The call didn't start. Try again."],
    ["refused", "approval", "This Mac wasn't approved to speak here, so the call didn't start."],
    ["refused", "connection", "The connection to My Cloud failed, so the call didn't start. Try again."],
    ["refused", "speech-not-authorized", "Allow Speech Recognition in System Settings → Privacy & Security, then try again."],
    ["refused", "person", null], ["refused", "told", null],
    ["open", "person", null], ["open", undefined, ENDED], ["open", "signed-out", ENDED],
    ["open", "microphone", "Dictation stopped unexpectedly. Check Microphone and Speech Recognition access."],
  ] as const)("says why a call the Mac app closed ended (%s, %s)", async (state, reason, message) => {
    const reports: Array<(status: "ended", reason?: string) => void> = [];
    const roomSpeech = {
      ownCloud: true, listen: vi.fn(async () => true), pause: vi.fn(async () => true), stop: vi.fn(async () => true),
      begin: vi.fn(async () => { if (state === "refused") reports[0]!("ended", reason); return state === "open"; }),
      subscribe: (_key: string, report: (status: "ended", reason?: string) => void) => { reports.push(report); return () => {}; },
    };
    window.ogb = { ...original, app: { ownPage: false, version: "test" }, roomSpeech } as typeof window.ogb;
    render([]);
    if (state === "open") {
      await vi.waitFor(() => expect(roomSpeech.listen).toHaveBeenCalledOnce());
      flushSync(() => reports[0]!("ended", reason));
    }
    await vi.waitFor(() => expect(currentCall()).toBeNull());
    expect(dispatch.mock.calls).toEqual(message ? [[{ type: "error", message }]] : []);
  });

  if (target === "bot") {
    it("holds the native microphone while a conversation switch is pending and resumes it when the switch fails", async () => {
      const roomSpeech = {
        begin: vi.fn(async (_key: string, _room: string, _thread: string) => true),
        listen: vi.fn(async () => true), pause: vi.fn(async () => true),
        stop: vi.fn(async () => true), subscribe: vi.fn((_key: string, _report: (status: "ended") => void) => vi.fn()),
      };
      window.ogb = { ...original, app: { ownPage: false, version: "test" }, roomSpeech } as typeof window.ogb;
      const prior = Object.getOwnPropertyDescriptor(navigator, "userActivation");
      Object.defineProperty(navigator, "userActivation", { configurable: true, value: { isActive: true } });
      try {
        render([]);
      } finally {
        if (prior) Object.defineProperty(navigator, "userActivation", prior);
        else Reflect.deleteProperty(navigator, "userActivation");
      }
      await vi.waitFor(() => expect(roomSpeech.listen).toHaveBeenCalledOnce());
      const key = roomSpeech.begin.mock.calls[0]![0];
      render([], "original", ["ada"], 1200, "other");
      expect(roomSpeech.pause).toHaveBeenCalledWith(key);
      expect(roomSpeech.listen).toHaveBeenCalledOnce();
      render([]);
      expect(roomSpeech.listen).toHaveBeenCalledTimes(2);
      expect(roomSpeech.stop).not.toHaveBeenCalled();
      expect(currentCall()).toBe("ada");
    });
  }

  if (target === "room") {
    it("invalidates the call even if membership changes back before a final", () => {
      window.ogb = { ...original, app: { ownPage: false } } as typeof window.ogb;
      render([]);
      const [late] = transcripts;
      render([], "original", ["ada", "bee"]);
      expect(currentCall()).toBeNull();
      render([]);
      flushSync(() => late!({ text: "private", partial: false }));
      expect(dispatch.mock.calls).toEqual([[{ type: "error", message: "The call ended because the conversation changed. Call again to keep talking." }]]);
      expect(speechStart).toHaveBeenCalledOnce();
    });
  }

  it("keeps local spoken approvals", async () => {
    render([card("Bash")]);
    await vi.waitFor(() => expect(target === "bot" ? spoken : speak.mock.calls).toHaveLength(1));
    await vi.waitFor(() => expect(bar()?.dataset.turnsCallBar).toBe("listening"));
    flushSync(() => transcripts.forEach((cb) => cb({ text: "yes", partial: false })));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", behavior: "allow" }));
  });
});
