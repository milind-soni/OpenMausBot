// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { isMacPlatform } from "@/lib/keyboard-shortcuts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [bot], instances: [{
      instanceId: "fake", driverKind: "claude", displayName: "Fake", capabilities: {},
    }] },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
// The model picker in Advanced mode's footer reads a store this file does not build.
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("@/lib/use-slash-skills", () => ({ useSlashSkills: () => [] }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: () => null }));
const scheduled = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("./RoomMessageSchedule", () => ({ RoomMessageSchedule: (props: unknown) => { scheduled.current = props; return createElement("div", { role: "dialog", "data-schedule-fixture": true }); } }));
// A whole capabilities object: Advanced mode (on whenever a saved draft exists) renders the place chip, which reads
// host.platform.
vi.mock("./DesktopCapabilities", async () => {
  const { initialDesktopCapabilities } = await import("@/lib/desktop");
  const capabilities = { ...initialDesktopCapabilities(), dictation: { available: true, engine: "apple-speech", onDevice: true } };
  return { useDesktopCapabilities: () => ({ capabilities, ready: true }) };
});

import { Composer } from "./Composer";

const bot: Bot = {
  id: "dictation-bot", threadId: "dictation-thread", name: "Fixture", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "fake", model: "fake" },
};
const draftId = `bot:${bot.id}:${bot.threadId}`;
type Transcript = { partial?: boolean; text?: string; error?: string; session?: number };

describe("native dictation in the real composer", () => {
  let root: Root;
  let container: HTMLDivElement;
  let transcript: (line: Transcript) => void;
  let end: (info: { code: number; reason?: string }) => void;
  let speechStop: ReturnType<typeof vi.fn>;
  let speechStart: ReturnType<typeof vi.fn>;

  const input = () => container.querySelector("textarea")!;
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const click = (label: string) => flushSync(() => button(label)!.click());
  const hear = (text: string) => flushSync(() => transcript({ text, partial: true }));

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    speechStop = vi.fn().mockResolvedValue(undefined);
    speechStart = vi.fn().mockResolvedValue(undefined);
    window.ogb = {
      speechStart, speechStop,
      onSpeechTranscript: (cb: typeof transcript) => { transcript = cb; return vi.fn(); },
      onSpeechEnd: (cb: typeof end) => { end = cb; return vi.fn(); },
    } as unknown as typeof window.ogb;
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot })));
    click(t("composer.dictation.start"));
    expect(speechStart).toHaveBeenCalledOnce();
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    restoreComposerDraft(`bot:${bot.id}:other-thread`, { text: "", attachments: [] });
    delete window.ogb;
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sends only the latest dictation result across growing and repeated partials", () => {
    for (const phrase of ["I.", "I think we.", "I think we got a.", "I think we got a new follower."]) hear(phrase);
    flushSync(() => transcript({ text: "I think we got a new follower.", partial: false }));
    expect(input().value).toBe("I think we got a new follower.");
    click(t("composer.send.message"));
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", text: "I think we got a new follower." }));
  });

  it("does not erase dictated text on empty partial/final callbacks", () => {
    hear("ここまで入力した文章。");
    hear("");
    expect(input().value).toBe("ここまで入力した文章。");
    flushSync(() => transcript({ text: "", partial: false }));
    expect(input().value).toBe("ここまで入力した文章。");
  });

  it("stops synchronously on Send and rejects both late speech and end events", () => {
    hear("送信する文章。");
    click(t("composer.send.message"));
    expect(speechStop).toHaveBeenCalled();
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", text: "送信する文章。" }));
    expect(input().value).toBe("");
    hear("送信する文章。");
    hear("送った後の独り言。");
    flushSync(() => end({ code: 1, reason: "recognition-error" }));
    expect(input().value).toBe("");
    expect(button(t("composer.dictation.start"))).not.toBeNull();
    expect(container.textContent).not.toContain(t("composer.dictation.failed"));
  });

  it("stops before the schedule editor opens, so late words cannot change the scheduled message", () => {
    const room: Group = { id: "room", threadId: "room-thread", name: "Launch", memberIds: [bot.id], defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false, createdAt: 1, messages: [] };
    const roomDraft = `group:${room.id}:${room.threadId}`;
    restoreComposerDraft(roomDraft, { text: "/schedule Share the plan", attachments: [] });
    flushSync(() => root.unmount());
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { group: room, members: [bot] })));
    click(t("composer.dictation.start"));
    expect(button(t("composer.dictation.stop"))).not.toBeNull();
    speechStop.mockClear();
    flushSync(() => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(speechStop).toHaveBeenCalled();
    expect(scheduled.current).toMatchObject({ description: "Share the plan" });
    restoreComposerDraft(roomDraft, { text: "", attachments: [] });
  });

  it("also stops on keyboard Send", () => {
    hear("Enterで送信。");
    flushSync(() => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(speechStop).toHaveBeenCalled();
    hear("遅れた結果。");
    expect(input().value).toBe("");
  });

  it("stops and starts again with the dictation shortcut in the text field", () => {
    const press = () => {
      const event = new KeyboardEvent("keydown", { key: "d", code: "KeyD", bubbles: true, cancelable: true, ...(isMacPlatform() ? { metaKey: true } : { ctrlKey: true }) });
      flushSync(() => input().dispatchEvent(event));
      return event;
    };
    expect(press().defaultPrevented).toBe(true);
    expect(speechStop).toHaveBeenCalledOnce();
    expect(button(t("composer.dictation.start"))).not.toBeNull();
    press();
    expect(speechStart).toHaveBeenCalledTimes(2);
    expect(button(t("composer.dictation.stop"))).not.toBeNull();
  });

  it("drops a local model's late words from an earlier mic session once the next one has started", async () => {
    const press = () => flushSync(() => input().dispatchEvent(new KeyboardEvent("keydown", { key: "d", code: "KeyD", bubbles: true, cancelable: true, ...(isMacPlatform() ? { metaKey: true } : { ctrlKey: true }) })));
    press();
    speechStart.mockResolvedValueOnce(7);
    press();
    await Promise.resolve();
    await Promise.resolve();
    flushSync(() => transcript({ text: "words from the stopped session", partial: false, session: 6 } as Transcript));
    expect(input().value).toBe("");
    flushSync(() => transcript({ text: "this session's words", partial: true, session: 7 } as Transcript));
    expect(input().value).toBe("this session's words");
  });

  it("ignores the repeats of a held dictation shortcut", () => {
    const press = (repeat: boolean) => {
      const event = new KeyboardEvent("keydown", { key: "d", code: "KeyD", repeat, bubbles: true, cancelable: true, ...(isMacPlatform() ? { metaKey: true } : { ctrlKey: true }) });
      flushSync(() => input().dispatchEvent(event));
      return event;
    };
    press(false);
    expect(speechStop).toHaveBeenCalledOnce();
    expect(press(true).defaultPrevented).toBe(true);
    expect(press(true).defaultPrevented).toBe(true);
    expect(speechStart).toHaveBeenCalledOnce();
    expect(button(t("composer.dictation.start"))).not.toBeNull();
  });

  it("accepts multiple recognition results before React paints", () => {
    flushSync(() => {
      transcript({ text: "一", partial: true });
      transcript({ text: "一度に届いた文章。", partial: true });
    });
    expect(input().value).toBe("一度に届いた文章。");
    expect(speechStop).not.toHaveBeenCalled();
  });

  it("keeps the Stop button available after the first transcript and can resume", () => {
    hear("最初の文章。");
    expect(button(t("composer.dictation.stop"))).not.toBeNull();
    click(t("composer.dictation.stop"));
    const late = transcript;
    click(t("composer.dictation.start"));
    flushSync(() => late({ text: "古いセッション", partial: true }));
    expect(input().value).toBe("最初の文章。");
    hear("追加の文章。");
    expect(input().value).toBe("最初の文章。 追加の文章。");
  });

  it("does not overwrite a manual draft edit", () => {
    hear("音声の文章。");
    flushSync(() => restoreComposerDraft(draftId, { text: "手で訂正した文章。", attachments: [] }));
    hear("音声の文章。古い追記。");
    expect(input().value).toBe("手で訂正した文章。");
    expect(speechStop).toHaveBeenCalled();
  });

  it("does not start recognition or copy old transcripts into another thread", async () => {
    hear("元スレッドの文章。");
    const previous = transcript;
    flushSync(() => root.render(createElement(Composer, { bot: { ...bot, threadId: "other-thread" } })));
    await expect.poll(() => input().value).toBe("");
    flushSync(() => previous({ text: "元スレッドの遅い結果。", partial: true }));
    expect(input().value).toBe("");
    expect(speechStart).toHaveBeenCalledOnce();
    flushSync(() => root.render(createElement(Composer, { bot })));
    await expect.poll(() => input().value).toBe("元スレッドの文章。");
  });

  it("says Windows has no recognizer for the language instead of asking to try again", () => {
    flushSync(() => end({ code: 1, reason: "speech-language-missing" }));
    expect(container.textContent).toContain(t("composer.dictation.languageMissing"));
    expect(container.textContent).not.toContain(t("composer.dictation.failed"));
  });

  it("still asks to try again for other helper failures", () => {
    flushSync(() => end({ code: 1, reason: "helper-start-failed" }));
    expect(container.textContent).toContain(t("composer.dictation.failed"));
  });

  it("retains text when recognition ends in an error", () => {
    hear("失敗しても残す文章。");
    flushSync(() => end({ code: 1, reason: "recognition-error" }));
    hear("");
    expect(input().value).toBe("失敗しても残す文章。");
  });
});
