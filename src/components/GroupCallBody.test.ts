// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group, Message } from "@/state/store";

const speechStart = vi.fn(async (_options?: unknown) => {});
const speechStop = vi.fn(async () => {});
const answerBlocker = vi.fn(async (..._args: unknown[]): Promise<Message[]> => []);
const hearing = vi.fn();
type TranscriptEvent = { text?: string; partial?: boolean; error?: string; voice?: boolean; sustained?: boolean };
let transcripts: Array<(line: TranscriptEvent) => void> = [];
let speechEnds: Array<(line: { code: number; reason?: string; message?: string }) => void> = [];
window.ogb = {
  platform: "darwin",
  speechStart,
  speechStop,
  speechFinish: async () => {},
  onSpeechTranscript: (cb: (line: TranscriptEvent) => void) => { transcripts.push(cb); return () => { transcripts = transcripts.filter((one) => one !== cb); }; },
  onSpeechEnd: (cb: (line: { code: number }) => void) => { speechEnds.push(cb); return () => { speechEnds = speechEnds.filter(one => one !== cb); }; },
} as unknown as typeof window.ogb;

vi.mock("@/lib/meeting", async (original) => ({
  ...await original<typeof import("@/lib/meeting")>(),
  openMeeting: () => ({ id: "meeting", groupId: "room", threadId: "meeting-thread" }),
  meetingOpenItems: async () => [],
  meetingHearing: (...args: unknown[]) => hearing(...args),
  answerMeetingBlocker: (...args: unknown[]) => answerBlocker(...args),
}));

const { default: GroupCall } = await import("./GroupCallBody");
const { BotEditorStore, initialState } = await import("@/state/store");
const { currentCall, callThread, endCall, startCall } = await import("@/lib/call");
const { speaker } = await import("@/lib/tts");

const members: Bot[] = ["Maya", "Theo", "Ravi", "Drew"].map(name => ({
  id: name, threadId: name + "-thread", name, title: "", description: "", color: "green",
  notifications: true, unread: false, messages: [], voice: name + "-voice",
  modelSelection: { instanceId: "claude", model: "m" },
}));
const room: Group = {
  id: "room", threadId: "meeting-thread", name: "Team", memberIds: members.map(m => m.id),
  defaultResponder: { kind: "member", botId: "Maya" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
};
const dispatch = vi.fn();
const value = { state: { ...initialState, bots: members, groups: [room] }, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
let root: Root;
let container: HTMLDivElement;
let speak: ReturnType<typeof vi.spyOn>;
const show = (messages: Message[], working = false, pauseMs?: number) => flushSync(() => root.render(createElement(BotEditorStore, {
  value: pauseMs === undefined ? value : { ...value, state: { ...value.state, config: { tts: { callPauseMs: pauseMs } } as NonNullable<typeof value.state.config> } },
  children: createElement(GroupCall, { group: { ...room, working, messages }, members }),
})));

beforeEach(() => {
  dispatch.mockClear();
  hearing.mockClear();
  answerBlocker.mockReset();
  speechStart.mockClear();
  speak = vi.spyOn(speaker, "speak").mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  startCall(room.id, room.threadId);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  endCall();
  speak.mockRestore();
});

const blocker: Message = {
  id: "blocker-1", at: 2, role: "bot", kind: "text", turnTerminal: true, from: { botId: "Maya", name: "Maya", color: "green" },
  text: "Which repo? Most stars, fastest growing",
  meetingBlockers: { token: "round-1", total: 3, current: { number: 1, botId: "Maya", question: "Which repo?", choices: ["Most stars", "Fastest growing"], nextBotId: "Theo" }, results: [] },
};
const screen = document.body;
const buttons = () => Array.from(screen.querySelectorAll("button"));
const button = (text: string) => buttons().find(el => el.textContent?.includes(text))!;
const control = (name: string) => buttons().find(el => el.getAttribute("aria-label") === name || el.textContent?.trim() === name)!;
const say = (text: string, partial = false) => flushSync(() => transcripts.forEach(send => send({ text, partial })));
const press = (name: string) => flushSync(() => control(name).click());
const key = (code: string) => flushSync(() => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { code, key: code === "Space" ? " " : code, bubbles: true, cancelable: true })));
const stage = () => screen.querySelector<HTMLElement>("[data-meeting-stage]");
const listening = () => screen.querySelector('[data-turns-call-bar="listening"], [data-meeting-stage="listening"]');

it("asks for faster conversational pauses on the native meeting mic and keeps the final transcript authoritative", () => {
  show([]);
  expect(speechStart).toHaveBeenCalledExactlyOnceWith({ endpointMs: 2200, meetingPause: "conversation", meetingNames: room.memberIds });
  say("Tango and Rocket", true);
  say("Tango and Rocket any brokers", true);
  expect(dispatch).not.toHaveBeenCalled();
  say("Tango and Rocket any blockers");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "Tango and Rocket any blockers" }));
  expect(speechStart).toHaveBeenLastCalledWith(expect.objectContaining({ meetingPause: "conversation" }));
});

it("keeps the whole thinking pause for decisions even after the first speaker finishes", async () => {
  show([]);
  show([blocker]);
  await vi.waitFor(() => expect(speechStart).toHaveBeenCalledTimes(2));
  expect(speechStart).toHaveBeenLastCalledWith({ endpointMs: 2200, meetingPause: "decision", meetingNames: room.memberIds });
  say("leave this open", true);
  say("leave this open and Theo any questions");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ replyToId: blocker.id, text: "leave this open and Theo any questions" }));
});

it("signals the first partial of a correction immediately and never races the final send with a hearing ping", () => {
  show([]);
  say("Theo", true);
  say("Theo draft", true);
  say("Theo draft a memo");
  say("Actually", true);
  say("Actually make it an email");
  expect(hearing.mock.calls.map(([, start]) => start)).toEqual([true, false, true]);
  expect(dispatch.mock.calls.map(([action]) => action.text)).toEqual(["Theo draft a memo", "Actually make it an email"]);
});

it.each([1200, 2200, 3500])("respects an explicit %i ms pause throughout the call", pause => {
  show([], false, pause);
  say("Hello");
  expect(speechStart).toHaveBeenCalledTimes(2);
  for (const [options] of speechStart.mock.calls) expect(options).toEqual({ endpointMs: pause, meetingNames: room.memberIds });
});

it.each([undefined, "Bash"])("leaves pending cards and approvals on the original timing (%s)", async tool => {
  show([{ id: "ask", at: 3, kind: "options", role: "bot", card: {
    requestId: "request", tool, title: "Confirm", subtitle: "Are you sure?", options: ["Yes", "No"],
  } } as Message]);
  await vi.waitFor(() => expect(speechStart).toHaveBeenCalledTimes(2));
  for (const [options] of speechStart.mock.calls) expect(options).toEqual({ endpointMs: 2200, meetingNames: room.memberIds });
  say("yes", true);
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps the Windows recognizer on its own timing", () => {
  const platform = window.ogb!.platform;
  try {
    window.ogb!.platform = "win32";
    show([]);
    expect(speechStart).toHaveBeenCalledExactlyOnceWith({ endpointMs: 2200, meetingNames: room.memberIds });
  } finally { window.ogb!.platform = platform; }
});

it("drops a late speech result and microphone errors after muting, and resumes on unmute", () => {
  show([]);
  say("halfway through", true);
  press("Mute");
  const starts = speechStart.mock.calls.length;
  say("private aside");
  flushSync(() => speechEnds.forEach(cb => cb({ code: 1, message: "Old microphone error" })));
  expect(dispatch).not.toHaveBeenCalled();
  expect(screen.textContent).not.toContain("private aside");
  expect(screen.textContent).not.toContain("Old microphone error");
  expect(speechStart.mock.calls).toHaveLength(starts);
  press("Unmute");
  expect(stage()?.querySelector('[data-meeting-participant="self"]')?.getAttribute("data-seat")).toBe("present");
  say("back now");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "back now" }));
});

it("goes back to listening after 'give me a minute' gets no reply or busy indicator", async () => {
  show([blocker]);
  say("give me a minute");
  const starts = speechStart.mock.calls.length;
  await vi.waitFor(() => expect(listening()).toBeTruthy(), { timeout: 1500 });
  expect(speak).not.toHaveBeenCalled();
  expect(speechStart.mock.calls).toHaveLength(starts);
  expect(button("Most stars")).toBeTruthy();
  say("I think the second one");
  expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ replyToId: blocker.id, text: "I think the second one" }));
});

it("can unmute to add context while the team is still thinking without losing the correction", () => {
  show([]);
  say("prepare a draft");
  show([], true);
  press("Mute");
  say("off mic");
  press("Unmute");
  say("before Friday", true);
  expect(stage()?.querySelector("[data-meeting-caption]")?.textContent).toContain("before Friday");
  say("before Friday");
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ text: "before Friday" }));
});

it("clears the active speaker and their captions while a second bot is working", async () => {
  show([]);
  show([blocker], true);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(stage()?.dataset.meetingStage).toBe("working"));
  expect(stage()?.querySelector("[data-meeting-caption]")).toBeNull();
  expect(stage()?.querySelector('[data-seat="speaking"]')).toBeNull();
  expect(control("Interrupt")).toBeUndefined();
});

it("silences a failed dictation session and ignores stale finals until the microphone is retried", () => {
  show([blocker]);
  say("unfinished", true);
  flushSync(() => transcripts.forEach(send => send({ error: "lost microphone" })));
  expect(control("Try microphone again")).toBeTruthy();
  say("B");
  expect(dispatch).not.toHaveBeenCalled();
  expect(button("Most stars")).toBeTruthy();
  press("Try microphone again");
  say("A");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ replyToId: blocker.id, text: "A" }));
});

it("does not highlight a bot or flash the entire script while its voice is preparing", async () => {
  const speech = vi.spyOn(speaker, "state", "get").mockReturnValue({ status: "preparing", botId: "Maya" });
  try {
    show([]);
    speak.mockImplementationOnce(() => new Promise(() => {}));
    show([blocker]);
    await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
    expect(stage()?.querySelector('[data-seat="speaking"]')).toBeNull();
    expect(stage()?.querySelector("[data-meeting-caption]")).toBeNull();
    expect(control("Interrupt")).toBeTruthy();
    speech.mockReturnValue({ status: "speaking", botId: "Maya", caption: "Which repo?" });
    show([blocker]);
    expect(stage()?.querySelector('[data-seat="speaking"]')?.textContent).toContain("Maya");
    expect(stage()?.querySelector("[data-meeting-caption]")?.textContent).toContain("Which repo?");
    expect(stage()?.querySelector("[data-meeting-caption]")?.textContent).not.toContain("Most stars");
  } finally { speech.mockRestore(); }
});

it("keeps a new meeting in the same room safe from old audio callbacks and cleanup", async () => {
  show([]);
  startCall(room.id, "second-meeting");
  say("old call");
  expect(dispatch).not.toHaveBeenCalled();
  flushSync(() => root.render(null));
  await Promise.resolve();
  expect(callThread()).toBe("second-meeting");
});

it("waits for a partial correction to finish before reading a reply that arrived in the meantime", async () => {
  show([]);
  say("share it on Friday");
  say("actually", true);
  show([{ ...blocker, meetingBlockers: undefined, text: "I can do that." }]);
  await new Promise(resolve => setTimeout(resolve, 40));
  expect(speak).not.toHaveBeenCalled();
  say("actually make it Monday");
  expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ text: "actually make it Monday" }));
  await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
});

it("lets a click win over an unfinished voice answer and ignores the recognizer's late final", async () => {
  show([blocker]);
  say("the second", true);
  flushSync(() => button("Most stars").click());
  say("the second one");
  expect(answerBlocker).toHaveBeenCalledExactlyOnceWith(expect.anything(), "round-1", { pick: 1 });
  expect(dispatch).not.toHaveBeenCalled();
});

it("opens the stage by default, minimizes without tearing down audio, and restores the active blocker", async () => {
  show([]);
  expect(stage()?.getAttribute("role")).toBe("dialog");
  expect(stage()?.querySelectorAll("[data-meeting-participant]")).toHaveLength(members.length + 1);
  expect(stage()?.contains(document.activeElement)).toBe(true);
  speak.mockImplementationOnce(() => new Promise(() => {}));
  show([blocker]);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
  expect(stage()?.querySelector('[data-seat="speaking"]')?.textContent).toContain("Maya");
  expect(stage()?.querySelector("[data-meeting-caption]")?.textContent).toContain("Which repo?");
  expect(stage()?.querySelector("[data-meeting-caption]")?.textContent?.match(/Maya/g)).toHaveLength(1);
  expect(speak).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ followCaptions: true }));
  const stops = speechStop.mock.calls.length;
  press("Minimize");
  expect(stage()).toBeNull();
  expect(screen.querySelector("[data-turns-call-bar]")).toBeTruthy();
  expect(button("Most stars")).toBeTruthy();
  expect(currentCall()).toBe("room");
  press("Expand meeting");
  expect(stage()).toBeTruthy();
  expect(speechStart).toHaveBeenCalledTimes(1);
  expect(speechStop.mock.calls).toHaveLength(stops);
  expect(speak).toHaveBeenCalledOnce();
  flushSync(() => button("Most stars").click());
  expect(answerBlocker).toHaveBeenCalledExactlyOnceWith(expect.anything(), "round-1", { pick: 1 });
});

it("keeps captions and mute independent and makes Escape minimize instead of ending the stage", () => {
  show([]);
  say("Draft this privately", true);
  expect(stage()?.querySelector("[data-meeting-caption]")?.textContent).toContain("Draft this privately");
  expect(stage()?.querySelector('[data-meeting-participant="self"]')?.getAttribute("data-seat")).toBe("speaking");
  press("Captions");
  expect(control("Captions").getAttribute("aria-pressed")).toBe("false");
  expect(stage()?.querySelector("[data-meeting-caption]")).toBeNull();
  press("Mute");
  key("Escape");
  expect(stage()).toBeNull();
  expect(currentCall()).toBe("room");
  press("Expand meeting");
  expect(control("Unmute").getAttribute("aria-pressed")).toBe("true");
  expect(control("Captions").getAttribute("aria-pressed")).toBe("false");
  press("Hang up");
  expect(currentCall()).toBeNull();
  say("after hanging up");
  expect(dispatch).not.toHaveBeenCalled();
});

it("makes Space return the floor, drops queued speech, and keeps the decision available", async () => {
  show([]);
  speak.mockImplementationOnce(() => new Promise(() => {}));
  show([blocker, { ...blocker, id: "more", meetingBlockers: undefined, text: "Queued detail" }]);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
  key("Space");
  expect(listening()).toBeTruthy();
  expect(currentCall()).toBe("room");
  expect(button("Most stars")).toBeTruthy();
  say("the first one");
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ replyToId: "blocker-1" }));
  expect(speak).toHaveBeenCalledOnce();
});

it("only invites a spoken answer while the microphone is listening", async () => {
  show([]);
  speak.mockImplementationOnce(() => new Promise(() => {}));
  show([blocker]);
  await vi.waitFor(() => expect(control("Interrupt")).toBeTruthy());
  const panel = () => stage()?.querySelector("[data-meeting-blockers]")?.textContent;
  expect(panel()).toContain("Interrupt to speak");
  expect(panel()).not.toContain("Say an option");
  press("Interrupt");
  expect(panel()).toContain("Say an option");
  press("Mute");
  expect(panel()).toContain("Unmute to speak");
  expect(panel()).not.toContain("Say an option");
  expect(button("Most stars").disabled).toBe(false);
  flushSync(() => button("Most stars").click());
  expect(panel()).toContain("Saving your answer");
  expect(button("Most stars").disabled).toBe(true);
});

it("shows conversation history without tools, drafts, or the next bot’s private question", () => {
  const initial: Message[] = [
    { id: "one", role: "user", kind: "text", text: "What is blocked?", at: 1 },
    { id: "private", role: "bot", kind: "activity", tool: { name: "internal tool" }, at: 2 },
    { id: "draft", role: "bot", kind: "text", turnId: "work", text: "Working draft", at: 2 },
    blocker,
  ];
  show(initial);
  press("Transcript");
  const log = stage()?.querySelector('[role="log"]');
  expect(log?.textContent).toContain("What is blocked?");
  expect(log?.textContent).toContain("Which repo?");
  expect(log?.textContent).not.toContain("internal tool");
  expect(log?.textContent).not.toContain("Working draft");
  expect(button("Most stars")).toBeTruthy();
  expect(speak).not.toHaveBeenCalled();
  key("Escape");
  expect(stage()).toBeTruthy();
  expect(stage()?.querySelector('[role="log"]')).toBeNull();
});

it("keeps the same choices through a follow-up and identifies which question a spoken answer belongs to", async () => {
  show([]);
  show([blocker]);
  expect(screen.textContent).toContain("Which repo?");
  expect(screen.textContent).toContain("1 of 3");
  expect(screen.textContent).toContain("Theo");
  show([blocker, { ...blocker, meetingBlockers: undefined, id: "reply", text: "Stars measure popularity." }]);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(listening()).not.toBeNull());
  expect(button("Fastest growing")).toBeTruthy();
  flushSync(() => transcripts.forEach(cb => cb({ text: "the second one", partial: false })));
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "sendGroup", meetingId: "meeting", replyToId: "blocker-1", text: "the second one" }));
});

it("lets a tap stop the reading and sends only one choice, then shows the next question and a way back", async () => {
  show([]);
  speak.mockImplementationOnce(() => new Promise(() => {}));
  show([blocker]);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
  expect(speak).toHaveBeenCalledWith("Maya. " + blocker.text, expect.objectContaining({ botId: "Maya" }));
  flushSync(() => { button("Most stars").click(); button("Most stars").click(); });
  expect(answerBlocker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "meeting" }), "round-1", { pick: 1 });
  expect(dispatch).not.toHaveBeenCalled();
  const next: Message = { ...blocker, id: "blocker-2", text: "Which tool?", meetingBlockers: {
    token: "round-2", total: 3, current: { number: 2, botId: "Theo", question: "Which tool?", choices: ["A) Alpha", "B) Beta"] },
    results: [{ number: 1, botId: "Maya", question: "Which repo?", answer: "Most stars" }],
  } };
  show([blocker, next]);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(2));
  expect(screen.textContent).toContain("Which tool?");
  expect(button("Alpha")).toBeTruthy();
  expect(button("Change")).toBeTruthy();
  flushSync(() => button("Leave open").click());
  expect(answerBlocker).toHaveBeenLastCalledWith(expect.anything(), "round-2", { later: true });
});

it("folds an acknowledged click into the meeting even if the live event stream is delayed", async () => {
  show([blocker]);
  const next: Message = { ...blocker, id: "next", text: "Which tool?", meetingBlockers: {
    token: "round-2", total: 3, current: { number: 2, botId: "Theo", question: "Which tool?", choices: ["Tools", "Services"] }, results: [],
  } };
  answerBlocker.mockResolvedValueOnce([next]);
  flushSync(() => button("Most stars").click());
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith({ type: "messageAdded", threadId: "meeting-thread", message: next }));
  show([blocker, next]);
  show([blocker, { ...next }]);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
  expect(button("Tools").disabled).toBe(false);
});

it("ignores a delayed click failure after a newer question opens", async () => {
  show([blocker]);
  const pending = Promise.withResolvers<Message[]>();
  answerBlocker.mockReturnValueOnce(pending.promise);
  flushSync(() => button("Most stars").click());
  const next = { ...blocker, id: "second", meetingBlockers: { ...blocker.meetingBlockers!, token: "round-2" } };
  speak.mockImplementationOnce(() => new Promise(() => {}));
  show([blocker, next]);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
  pending.reject(new Error("late"));
  await new Promise(resolve => setTimeout(resolve, 170));
  expect(screen.querySelector('[role="alert"]')).toBeNull();
  expect(listening()).toBeNull();
  expect(control("Interrupt")).toBeTruthy();
});

it("lets the user retry by voice or button after a failed click without losing the question", async () => {
  answerBlocker.mockRejectedValueOnce(new Error("offline"));
  show([blocker]);
  flushSync(() => button("Most stars").click());
  await vi.waitFor(() => expect(screen.querySelector('[role="alert"]')?.textContent).toContain("try again"));
  await vi.waitFor(() => expect(listening()).toBeTruthy());
  expect(button("Most stars").disabled).toBe(false);
  flushSync(() => button("Fastest growing").click());
  expect(answerBlocker).toHaveBeenLastCalledWith(expect.anything(), "round-1", { pick: 2 });
});

it("takes a failed answer again only while its question is still the one open", async () => {
  const ask = (id: string) => ({ id, at: 3, kind: "options", role: "bot", from: { botId: "Maya" }, card: { requestId: id, title: "Q", subtitle: `Which ${id}?`, options: [] } } as unknown as Message);
  const answered = (message: Message) => ({ ...message, card: { ...message.card!, answered: "yes" } } as Message);
  show([]);
  show([ask("q1")]);
  await vi.waitFor(() => expect(listening()).not.toBeNull());
  say("the first");
  const failed = () => flushSync(() => dispatch.mock.calls[0]![0].onError("offline"));
  failed();
  await vi.waitFor(() => expect(speak).toHaveBeenLastCalledWith(expect.stringContaining("I couldn't send that answer"), expect.anything()));

  show([answered(ask("q1")), ask("q2")]);
  await vi.waitFor(() => expect(speak).toHaveBeenLastCalledWith(expect.stringContaining("Which q2?"), expect.anything()));
  speak.mockClear();
  failed();
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(speak).not.toHaveBeenCalled();
  say("the second");
  expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: "q2", message: "the second" }));
});

it("invites a different plan only where the original question accepts one", () => {
  show([blocker]);
  expect(screen.textContent).not.toContain("say what to do instead");
  const flexible = { ...blocker, meetingBlockers: {
    ...blocker.meetingBlockers!, current: { ...blocker.meetingBlockers!.current!, allowsCustom: true as const },
  } };
  show([flexible]);
  expect(screen.textContent).toContain("say what to do instead");
  press("Mute");
  expect(screen.textContent).not.toContain("say what to do instead");
  expect(button("Most stars").disabled).toBe(false);
});

it("shows and reads a withdrawn question as closed, separate from a new plan or a deferral", async () => {
  show([]);
  show([{ ...blocker, id: "summary", text: "We can drop that.", meetingBlockers: {
    token: "done", total: 3, current: null, results: [
      { number: 1, botId: "Maya", question: "Which repo?", answer: "Write about each one." },
      { number: 2, botId: "Theo", question: "Which tool?", answer: "The project ended.", withdrawn: true },
      { number: 3, botId: "Ravi", question: "When?", answer: null },
    ],
  } }]);
  expect(screen.textContent).toContain("1 answered · 1 closed · 1 left open");
  expect(screen.textContent).toContain("Closed · The project ended.");
  await vi.waitFor(() => expect(speak).toHaveBeenCalledWith("We can drop that. 1 answered, 1 closed, 1 left open.", expect.anything()));
});

it("shows a deferred choice in the review and returns to normal seats on the next topic", () => {
  const summary: Message = { ...blocker, id: "summary", text: "Left open.", meetingBlockers: {
    token: "round-done", total: 1, current: null, results: [{ number: 1, botId: "Maya", question: "Which repo?", answer: null }],
  } };
  show([blocker, summary]);
  expect(screen.textContent).toContain("Which repo?");
  flushSync(() => button("Revisit").click());
  expect(answerBlocker).toHaveBeenCalledWith(expect.anything(), "round-done", { review: 1 });
  show([blocker, summary, { role: "user", kind: "text", id: "next", text: "Tell me how work is going", at: 6 }]);
  expect(screen.querySelector("[data-meeting-seats]")).toBeTruthy();
  expect(button("Revisit")).toBeUndefined();
});

it("queues every voice in a combined turn once, keeps Revisit and skips a premature spoken count", async () => {
  show([blocker]);
  const words = "Leave this open for now, Theo and Ravi do you have any blockers?";
  say(words);
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ text: words, replyToId: "blocker-1" }));
  const messages: Message[] = [blocker, { role: "user", kind: "text", id: "words", text: words, at: 3 }];
  const replies = ["I’ll leave that open.", "Nothing pending on my end.", "I don’t see any open questions for you."];
  for (const [i, text] of replies.entries()) {
    const { id, name, color } = members[i]!;
    messages.push({
      id: "reply-" + i, at: 4, kind: "text", role: "bot", turnTerminal: true, from: { botId: id, name, color }, text,
      ...(i === 0 && { meetingBlockers: { token: "open", continuing: true, current: null, total: 1,
        results: [{ number: 1, botId: "Maya", question: "Which repo?", answer: null }] } }),
    });
    show([...messages]);
  }
  show([...messages]);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(3));
  for (const [i, text] of replies.entries()) {
    expect(speak).toHaveBeenNthCalledWith(i + 1, text, expect.objectContaining({ voiceId: members[i]!.voice }));
  }
  await vi.waitFor(() => expect(listening()).toBeTruthy());
  expect(button("Revisit")).toBeTruthy();
  expect(button("Most stars")).toBeUndefined();
  show([...messages, { role: "user", kind: "text", id: "new-topic", text: "Tell me about the launch", at: 7 }]);
  expect(button("Revisit")).toBeUndefined();
});

it("reads the final counts aloud so a hands-free user knows no one else is waiting to speak", async () => {
  show([]);
  show([{ ...blocker, id: "summary", text: "Got it. Most stars.", meetingBlockers: {
    token: "done", total: 3, current: null, results: [
      { number: 1, botId: "Maya", question: "Which repo?", answer: "Most stars" },
      { number: 2, botId: "Theo", question: "Which tool?", answer: null },
    ],
  } }]);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledWith("Got it. Most stars. 1 answered, 2 left open.", expect.objectContaining({ botId: "Maya" })));
  expect(screen.textContent).toContain("1 answered · 2 left open");
});

it("reads just the four terminal answers, even when each tool update arrives on its own", async () => {
  show([]);
  expect(speechStart).toHaveBeenCalledWith(expect.objectContaining({ meetingNames: room.memberIds }));
  flushSync(() => transcripts.forEach(cb => cb({ text: "Hi guys", partial: false })));
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "sendGroup", text: "Hi guys", meetingId: "meeting" }));
  const messages: Message[] = [{ id: "hi", role: "user", kind: "text", text: "Hi guys", at: 1 }];
  for (const name of ["ToolSearch", "mcp__agents__meeting_work"]) {
    messages.push({ id: name, role: "bot", kind: "activity", tool: { name, spoken: "running " + name }, at: 2 });
    show([...messages]);
    await Promise.resolve();
  }
  messages.push({ id: "progress", role: "bot", kind: "text", turnId: "a", text: "Looking up a tool", at: 3 });
  show([...messages]);
  await Promise.resolve();
  expect(speak).not.toHaveBeenCalled();
  for (const { id, name, color } of members) {
    messages.push({ id, role: "bot", kind: "text", turnId: id, turnTerminal: true, from: { botId: id, name, color }, text: name + " saved it.", at: 4 });
    show([...messages]);
  }
  await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(4));
  members.forEach((m, i) => expect(speak).toHaveBeenNthCalledWith(i + 1, m.name + " saved it.", expect.objectContaining({ voiceId: m.voice })));
});

describe("talking over a bot on a Mac that takes its voice out of the microphone", () => {
  const speechTurn = vi.fn(async (_turn: unknown) => true);
  const reply: Message = { ...blocker, id: "more", meetingBlockers: undefined, text: "Queued detail" };
  const hears = (line: TranscriptEvent) => flushSync(() => transcripts.forEach(send => send(line)));
  const ends = (reason: string) => flushSync(() => speechEnds.forEach(send => send({ code: 1, reason })));
  const settle = () => new Promise(resolve => setTimeout(resolve, 200));
  let pause: ReturnType<typeof vi.spyOn>, resume: ReturnType<typeof vi.spyOn>, state: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    window.ogb!.speechTurn = speechTurn as never;
    speechTurn.mockReset().mockResolvedValue(true);
    speechStop.mockClear();
    pause = vi.spyOn(speaker, "pause");
    resume = vi.spyOn(speaker, "resume");
    state = vi.spyOn(speaker, "state", "get").mockReturnValue({ status: "speaking", botId: "Maya", caption: "Which repo?" });
  });
  afterEach(() => {
    delete window.ogb!.speechTurn;
    for (const spy of [pause, resume, state]) spy.mockRestore();
    vi.useRealTimers();
  });

  /** A bot is reading `messages` aloud and has not finished. */
  const reading = async (messages: Message[] = [blocker, reply], working = false) => {
    show([]);
    speak.mockImplementationOnce(() => new Promise(() => {}));
    show(messages, working);
    await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
    speechTurn.mockClear();
    speechStop.mockClear();
  };

  it("listens in one session from the start of the meeting through every bot's turn", async () => {
    show([]);
    expect(speechStart).toHaveBeenCalledExactlyOnceWith({ endpointMs: 2200, meetingPause: "conversation", meetingNames: room.memberIds, talkOver: true, playing: false });
    show([blocker]);
    await vi.waitFor(() => expect(speechTurn).toHaveBeenLastCalledWith({ playing: false, meetingPause: "decision" }));
    expect(speechTurn).toHaveBeenNthCalledWith(1, expect.objectContaining({ playing: true }));
    say("the second one");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ replyToId: blocker.id, text: "the second one" }));
    expect(dispatch.mock.calls[0]![0]).not.toHaveProperty("cutOff");
    expect(speechStart).toHaveBeenCalledOnce();
    expect(speechStop).not.toHaveBeenCalled();
  });

  it("stops listening and says why once another microphone is chosen during the meeting", async () => {
    show([]);
    speechStart.mockClear();
    localStorage.setItem("omb-microphone", "usb-1");
    try {
      show([reply]);
      await vi.waitFor(() => expect(stage()?.textContent).toContain("Set the microphone to System default in Settings"));
      expect(speechStart).not.toHaveBeenCalled();
      expect(speechStop).toHaveBeenCalled();
    } finally { localStorage.removeItem("omb-microphone"); }
  });

  it("holds the bot at the first sound of a voice and gives up the floor once words come", async () => {
    await reading([blocker, reply], true);
    hears({ voice: true });
    expect(pause).toHaveBeenCalledOnce();
    expect(speechTurn).toHaveBeenLastCalledWith({ playing: false, meetingPause: "decision" });
    expect(listening()).toBeNull();
    say("wait a second", true);
    expect(listening()).toBeTruthy();
    expect(stage()?.querySelector("[data-meeting-caption]")?.textContent).toContain("wait a second");
    say("wait a second leave this open");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: "sendGroup", text: "wait a second leave this open", replyToId: blocker.id,
      cutOff: { messageId: blocker.id, heard: "Maya. Which repo?", unheard: ["more"] },
    }));
    await settle();
    expect(resume).not.toHaveBeenCalled();
    expect(speak).toHaveBeenCalledOnce();
    say("and Theo too");
    expect(dispatch.mock.calls[1]![0]).not.toHaveProperty("cutOff");
  });

  it("picks up where it was held after a cough, and after three waits for words before stopping", async () => {
    await reading();
    for (let times = 1; times <= 3; times++) {
      hears({ voice: true });
      hears({ voice: false });
      expect(pause).toHaveBeenCalledTimes(times);
      expect(resume).toHaveBeenCalledTimes(times);
      expect(speechTurn).toHaveBeenLastCalledWith(expect.objectContaining({ playing: true }));
    }
    hears({ voice: true });
    expect(pause).toHaveBeenCalledTimes(3);
    expect(dispatch).not.toHaveBeenCalled();
    say("hang on Maya", true);
    expect(listening()).toBeTruthy();
  });

  it("goes on by itself when a sound never turns into words", async () => {
    await reading();
    vi.useFakeTimers();
    hears({ voice: true });
    hears({ voice: true, sustained: true });
    vi.advanceTimersByTime(3_900);
    expect(resume).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(resume).toHaveBeenCalledOnce();
  });

  it("does not take the phrase being read for the person, unless they go on once it is silent", async () => {
    await reading();
    hears({ voice: true });
    say("which repo", true);
    expect(listening()).toBeNull();
    say("which repo");
    expect(resume).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    hears({ voice: true });
    hears({ voice: true, sustained: true });
    say("which repo");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "which repo" }));
  });

  it("does not read what was written for the line before while the person is saying the next", async () => {
    await reading([blocker]);
    say("no actually", true);
    show([blocker, reply]);
    say("no actually use GitLab");
    await settle();
    expect(speak).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cutOff: expect.objectContaining({ unheard: ["more"] }) }));
  });

  it("asks an approval again when it was talked over, never taking a yes that came before its end", async () => {
    await reading([{ id: "ask", at: 3, kind: "options", role: "bot", card: {
      requestId: "request", tool: "Bash", title: "Confirm", subtitle: "Run it?", options: ["Yes", "No"],
    } } as Message]);
    say("yes");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "sendGroup", text: "yes" }));
    await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(2));
  });

  it("takes no yes for an approval whose voice failed, and asks it again after the next line", async () => {
    show([]);
    speak.mockImplementationOnce(async (_text: string, options: { onError?: (error: string) => void }) => { options.onError?.("no voice"); });
    show([{ id: "ask", at: 3, kind: "options", role: "bot", card: {
      requestId: "request", tool: "Bash", title: "Confirm", subtitle: "Run it?", options: ["Yes", "No"],
    } } as Message]);
    await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
    await settle();
    say("yes");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "sendGroup", text: "yes" }));
    await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(2));
    await settle();
    say("yes");
    expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "decideRequest", behavior: "allow" }));
  });

  it("keeps listening while another bot is still working on its answer", async () => {
    show([]);
    show([{ ...reply }], true);
    await vi.waitFor(() => expect(speechTurn).toHaveBeenLastCalledWith(expect.objectContaining({ playing: false })));
    expect(stage()?.dataset.meetingStage).toBe("working");
    say("also check the logs");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "also check the logs" }));
  });

  it("listens between the bots' turns where this Mac cannot cancel their voice", async () => {
    show([]);
    ends("no-echo-cancel");
    expect(speechStart).toHaveBeenLastCalledWith({ endpointMs: 2200, meetingPause: "conversation", meetingNames: room.memberIds });
    expect(control("Try microphone again")).toBeUndefined();
    speak.mockImplementationOnce(() => new Promise(() => {}));
    show([blocker]);
    await vi.waitFor(() => expect(speak).toHaveBeenCalledOnce());
    expect(speechStop).toHaveBeenCalled();
    expect(speechTurn).not.toHaveBeenCalled();
    expect(stage()?.querySelector("[data-meeting-blockers]")?.textContent).toContain("Interrupt to speak");
  });

  it("follows a new sound device in the middle of a reply, and still reports a missing permission", async () => {
    await reading();
    expect(stage()?.querySelector("[data-meeting-blockers]")?.textContent).toContain("Start talking");
    ends("audio-changed");
    expect(speechStart).toHaveBeenLastCalledWith(expect.objectContaining({ talkOver: true, playing: true }));
    press("Interrupt");
    ends("speech-not-authorized");
    expect(control("Try microphone again")).toBeTruthy();
  });

  it("says at once that the microphone was taken away while a bot speaks, and lets the bot finish", async () => {
    await reading();
    hears({ voice: true });
    ends("speech-not-authorized");
    expect(control("Try microphone again")).toBeTruthy();
    expect(resume).toHaveBeenCalledOnce();
    speechStart.mockClear();
    await settle();
    expect(speechStart).not.toHaveBeenCalled();
  });

  it("opens another session when the one it had is gone", async () => {
    speechTurn.mockResolvedValue(false);
    show([]);
    speak.mockImplementationOnce(() => new Promise(() => {}));
    show([blocker]);
    await vi.waitFor(() => expect(speechStart).toHaveBeenLastCalledWith(expect.objectContaining({ talkOver: true, playing: true })));
  });

  it("closes the microphone on mute without stopping the bot, and hears over it again after", async () => {
    await reading();
    hears({ voice: true });
    press("Mute");
    expect(resume).toHaveBeenCalledOnce();
    expect(speechStop).toHaveBeenCalled();
    say("private aside");
    expect(dispatch).not.toHaveBeenCalled();
    expect(listening()).toBeNull();
    press("Unmute");
    expect(speechStart).toHaveBeenLastCalledWith(expect.objectContaining({ playing: true }));
  });
});

it("binds remote capture to this meeting and stops for an on-screen approval", async () => {
  const original = window.ogb;
  const begin = vi.fn(async () => true);
  const stop = vi.fn(async () => true);
  const roomSpeech = { begin, stop, listen: vi.fn(async () => true), pause: vi.fn(async () => true), subscribe: () => vi.fn() };
  window.ogb = { ...original!, app: { ownPage: false, version: "test" }, roomSpeech };
  try {
    show([]);
    await vi.waitFor(() => expect(begin).toHaveBeenCalledWith(expect.any(String), "room", "meeting-thread", false, "meeting"));
    show([{ id: "request", role: "bot", kind: "options", at: 1,
      card: { title: "Proceed?", subtitle: "Choose", options: ["Yes", "No"], requestId: "approval", tool: "Bash" } }]);
    expect(stop).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Answer on screen");
    expect(speak).not.toHaveBeenCalled();
    expect(speechStart).not.toHaveBeenCalled();
  } finally {
    window.ogb = original;
  }
});
