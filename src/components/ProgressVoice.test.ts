// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { speaker } from "@/lib/tts";
import type { Bot } from "@/state/store";
import { ProgressVoice } from "./ProgressVoice";
import { TurnPresence } from "./TurnPresence";

afterEach(() => vi.restoreAllMocks());

it("reads the current snapshot only on request and releases its own audio when the turn ends", () => {
  const speak = vi.spyOn(speaker, "speak").mockResolvedValue();
  const stop = vi.spyOn(speaker, "stop").mockImplementation(() => {});
  const host = document.createElement("div");
  const root = createRoot(host);
  const bot = { id: "bot", threadId: "thread", voice: "voice", voicePlaybackRate: 1.25 } as Bot;
  const render = (localVoice: boolean, text: string) => flushSync(() => root.render(createElement(TurnPresence, {
    visible: true, avatar: null, simple: true, milestones: "1 step done", phrases: ["Reading a page"],
    card: createElement("p", null, "Recent steps"),
    voice: createElement(ProgressVoice, { localVoice, text, bot, tts: undefined }),
  })));
  const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="Read progress aloud"]');
  try {
    render(false, "Working");
    expect(button()).toBeNull();
    render(true, "Working");
    render(true, "1 step done. Reading a page");
    expect(host.querySelector("[data-turn-milestones]")?.textContent).toBe("1 step done");
    expect(speak).not.toHaveBeenCalled();
    button()!.click();
    expect(speak).toHaveBeenCalledWith("1 step done. Reading a page", expect.objectContaining({ messageId: "progress:thread", botId: "bot", voiceId: "voice", playbackRate: 1.25 }));
    expect(host.querySelector(".turn-now-toggle")?.getAttribute("aria-expanded")).toBe("false");
    vi.spyOn(speaker, "isSpeaking").mockImplementation((id) => id === "progress:thread");
  } finally {
    root.unmount();
  }
  expect(stop).toHaveBeenCalledOnce();
});
