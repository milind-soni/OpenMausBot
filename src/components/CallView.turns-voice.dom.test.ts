// @vitest-environment happy-dom
// A Take turns call with the real voice, the real stream of replies and the server's own splitter. Only the clips and
// the microphone are stand-ins: a clip plays until the test ends it.
import { createElement, Fragment, useMemo, useReducer } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../../shared/runtime-events";
import { PERSON_STOPPED_TURN_NAME } from "../../shared/client-cancel";
import { toUtterances, VOICE_FIRST_BLOCK_MAX_CHARS } from "../../server/tts/speech-text.ts";
import type { Bot, Message } from "@/state/store";

const log: string[] = [];
let asked: string[] = [];
let prepares = 0;
let refused: Set<string>;
let prepareGate: Promise<void> | null;
const sounding = new Set<FakeAudio>();
let run = 0;
let overVoice = 0;
let capturing = false;

class FakeAudio {
  playbackRate = 1;
  preservesPitch = true;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  constructor(public src: string) {}
  async play() { if (capturing) overVoice += 1; sounding.add(this); log.push(this.src); }
  pause() { if (sounding.delete(this)) log.push(`cut ${this.src}`); }
}

let transcripts: Array<(line: { text?: string; partial?: boolean }) => void> = [];
const bridge = {
  platform: "darwin",
  speechStart: async () => { if (sounding.size) overVoice += 1; capturing = true; log.push("mic"); },
  speechStop: async () => { capturing = false; },
  speechFinish: async () => {},
  onSpeechTranscript: (cb: (line: { text?: string; partial?: boolean }) => void) => { transcripts.push(cb); return () => { transcripts = transcripts.filter((one) => one !== cb); }; },
  onSpeechEnd: () => () => {},
};
window.ogb = bridge as unknown as typeof window.ogb;

const { CallOverlay } = await import("./CallView");
const { BotEditorStore, initialState, reducer } = await import("@/state/store");
const { endCall, startCall } = await import("@/lib/call");
const { speaker } = await import("@/lib/tts");
const { speechOwner } = await import("@/lib/spoken-reply-stream");
const { forgetStops, sendStop } = await import("@/lib/stop-turn");
const { forgetLiveReplies, noteLiveReplyEvent, noteLiveReplyMessage, resetLiveReplies, useLiveTranscriptLayout } = await import("@/state/live-reply");

const split = (text: string) => toUtterances(text, { firstBlockMaxChars: VOICE_FIRST_BLOCK_MAX_CHARS });
const THREAD = "thread-ada";
let seq = 0;
let bot: Bot;
let root: Root;
let container: HTMLElement;
let onScreen = true;

function Transcript({ bot }: { bot: Bot }) {
  useLiveTranscriptLayout(bot.threadId, bot.messages, bot.messages);
  return null;
}
function Page({ bot }: { bot: Bot }) {
  const [state, dispatch] = useReducer(reducer, { ...initialState, bots: [bot] });
  const actions = useMemo(() => ({ dispatch: (action: Parameters<typeof dispatch>[0]) => { if (action.type !== "decideRequest") dispatch(action); }, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }), []);
  const value = { state, ...actions };
  return createElement(BotEditorStore, { value, children: createElement(Fragment, null, createElement(Transcript, { bot }), createElement(CallOverlay, { bot })) });
}
const show = (change: Partial<Bot> = {}) => {
  bot = { ...bot, ...change };
  if (onScreen) flushSync(() => root.render(createElement(Page, { bot })));
};
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const event = (more: Partial<RuntimeEvent>) =>
  noteLiveReplyEvent({ eventId: `e${++seq}`, provider: "claudeAgent", threadId: THREAD, createdAt: "2026-12-26T00:00:00.000Z", turnId: "turn-1", ...more } as RuntimeEvent);

const idOf = (item: string) => `${run}-${item}`;

/** The bot writes `text` in message `item`, a few characters at a time. */
const write = async (item: string, text: string, turnId = "turn-1") => {
  for (let at = 0; at < text.length; at += 24) {
    event({ type: "content.delta", streamKind: "assistant_text", itemId: idOf(item), turnId, delta: text.slice(at, at + 24) } as Partial<RuntimeEvent>);
    await settle();
  }
};
const saved = (item: string, text: string, turnId = "turn-1"): Message => ({ id: `m-${idOf(item)}`, itemId: idOf(item), turnId, role: "bot", kind: "text", text, at: ++seq });
const save = async (item: string, text: string, turnId = "turn-1") => {
  event({ type: "item.completed", itemType: "assistant_text", itemId: idOf(item), turnId, text } as Partial<RuntimeEvent>);
  const message = saved(item, text, turnId);
  noteLiveReplyMessage(THREAD, message);
  show({ messages: [...bot.messages, message] });
  await settle();
};
const row = async (message: Partial<Message>) => {
  show({ messages: [...bot.messages, { id: `r${++seq}`, role: "bot", turnId: "turn-1", at: seq, ...message } as Message] });
  await settle();
};
const tool = (spoken: string, turnId = "turn-1") => row({ kind: "activity", turnId, tool: { name: "Bash", spoken } });
const start = async (turnId = "turn-1") => {
  event({ type: "turn.started", turnId });
  show({ busy: true });
  await settle();
};
const finish = async (ok = true, turnId = "turn-1") => {
  event({ type: "turn.completed", ok, turnId } as Partial<RuntimeEvent>);
  show({ busy: false });
  await settle();
};
/** The clip playing now ends. */
const heard = async () => {
  const [clip, ...others] = sounding;
  expect(others, "two voices at once").toEqual([]);
  sounding.clear();
  clip!.onended!();
  await settle();
};
const hearAll = async () => { while (sounding.size) await heard(); };
const clips = () => log.filter((entry) => entry !== "mic" && !entry.startsWith("cut "));
const mics = () => log.filter((entry) => entry === "mic").length;
const phase = () => container.querySelector<HTMLElement>("[data-turns-call-bar]")?.dataset.turnsCallBar;
const hear = async (text: string) => { flushSync(() => transcripts.forEach((cb) => cb({ text, partial: false }))); await settle(); };

const ONE = "Here is what I found. The report is ready and the numbers look fine this week. Shall I send it to the whole team now?";
const TWO = "The team has it now. Two of them have opened it already, as far as I can see. Anything else for today?";

beforeEach(() => {
  log.length = 0;
  asked = [];
  prepares = 0;
  refused = new Set();
  prepareGate = null;
  sounding.clear();
  run += 1;
  overVoice = 0;
  capturing = false;
  onScreen = true;
  vi.stubGlobal("Audio", FakeAudio);
  vi.spyOn(URL, "createObjectURL").mockImplementation((clip) => (clip as Blob & { said: string }).said);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    const { text } = JSON.parse(String(init.body)) as { text: string };
    if (path.endsWith("/api/tts/prepare")) {
      prepares += 1;
      await prepareGate;
      return { ok: true, json: async () => ({ ready: true, utterances: split(text) }) };
    }
    asked.push(text);
    if (refused.has(text)) return { ok: false, status: 502, json: async () => ({ error: "no voice today" }) };
    return { ok: true, blob: async () => Object.assign(new Blob(["mp3"]), { said: text }) };
  });
  bot = {
    id: "ada", threadId: THREAD, name: "Ada", title: "", description: "", color: "green", notifications: true, unread: false,
    messages: [{ id: "m0", role: "user", kind: "text", text: "Hi", at: 1 }], voice: "voice-1", speakReplies: true, modelSelection: { instanceId: "claude", model: "m" },
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  startCall("ada");
  show();
});
afterEach(() => {
  expect(overVoice, "the microphone was open over the bot's voice").toBe(0);
  flushSync(() => root.unmount());
  container.remove();
  endCall();
  resetLiveReplies();
  forgetStops();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a Take turns call reads a reply while it is written", () => {
  it("says the first sentence before the reply is saved, asks for the same blocks as the whole reply, each once, then opens the microphone once", async () => {
    await start();
    await write("a", ONE);
    expect(clips()).toEqual(["Here is what I found."]);
    expect(phase()).toBe("speaking");
    await save("a", ONE);
    await finish();
    await hearAll();
    expect(clips()).toEqual(split(ONE));
    expect(asked).toEqual(split(ONE));
    expect(log.filter((entry) => entry.startsWith("cut "))).toEqual([]);
    expect(mics()).toBe(2);
    expect(log.at(-1)).toBe("mic");
    expect(phase()).toBe("listening");
  });

  it.each([
    ["the page draws the saved reply and the end of the turn at once", true],
    ["the page draws the end of the turn before the saved reply", false],
  ])("says all of a reply when %s", async (_, together) => {
    await start();
    await write("a", ONE);
    event({ type: "item.completed", itemType: "assistant_text", itemId: idOf("a"), text: ONE } as Partial<RuntimeEvent>);
    const message = saved("a", ONE);
    noteLiveReplyMessage(THREAD, message);
    event({ type: "turn.completed", ok: true } as Partial<RuntimeEvent>);
    if (!together) {
      show({ busy: false });
      await settle();
    }
    show({ busy: false, messages: [...bot.messages, message] });
    await settle();
    await hearAll();
    expect(clips()).toEqual(split(ONE));
    expect(mics()).toBe(2);
  });

  it("asks the splitter only when a sentence can have closed", async () => {
    const long = "The report is ready and the numbers look fine this week. ".repeat(9).trim();
    await start();
    await write("a", long);
    await save("a", long);
    await finish();
    await hearAll();
    expect(asked).toEqual(split(long));
    expect(prepares).toBeLessThanOrEqual(split(long).length + 1);
  });

  it("keeps the microphone closed between the last sentence written and the end of the reply", async () => {
    await start();
    await write("a", ONE);
    await hearAll();
    expect(sounding.size).toBe(0);
    expect(phase()).toBe("working");
    const gate = Promise.withResolvers<void>();
    prepareGate = gate.promise;
    await save("a", ONE);
    await finish();
    expect(mics()).toBe(1);
    gate.resolve();
    await settle();
    await hearAll();
    expect(clips()).toEqual(split(ONE));
    expect(mics()).toBe(2);
  });

  it("says markdown as the finished reply is said", async () => {
    const reply = "Take a look here. See [the full report. It is long](https://example.com/a) for more.\n\n| Name | Count |\n| --- | --- |\n| Ada | 3. ok |\n\n```bash\nls -la. Now go\n```\n\nIt is **the first one. And the last, really** too. That is all of it.";
    await start();
    await write("a", reply);
    await save("a", reply);
    await finish();
    await hearAll();
    expect(clips()).toEqual(split(reply));
  });

  it("says the saved reply whole after the sentences already written, when its opening is another one", async () => {
    await start();
    await write("a", ONE);
    const other = "I was wrong about that. The report is not ready at all.";
    await save("a", other);
    await finish();
    await hearAll();
    expect(clips()).toEqual([...split(ONE).slice(0, 2), ...split(other)]);
    expect(mics()).toBe(2);
  });

  it("goes on when the window is hidden, as the call does", async () => {
    await start();
    await write("a", ONE);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await save("a", ONE);
    await finish();
    await hearAll();
    expect(clips()).toEqual(split(ONE));
    expect(mics()).toBe(2);
  });

  it("follows a reply the bot changed at the end, and never repeats what stayed the same", async () => {
    await start();
    await write("a", ONE);
    const changed = "Here is what I found. The report is not ready at all.";
    await save("a", changed);
    await finish();
    await hearAll();
    expect(clips().filter((clip) => clip === "Here is what I found.")).toHaveLength(1);
    expect(clips().at(-1)).toBe("The report is not ready at all.");
    expect(mics()).toBe(2);
  });
});

it("closes the microphone before it says a message that comes while it listens", async () => {
  expect(capturing).toBe(true);
  await row({ kind: "text", text: ONE });
  expect(sounding.size).toBe(1);
  expect(capturing).toBe(false);
  await hearAll();
  expect(clips()).toEqual(split(ONE));
  expect(mics()).toBe(2);
});

describe("the microphone opens again", () => {
  it.each(["", "   ", "🎉"])("after a reply with nothing to say (%j)", async (text) => {
    await start();
    await write("a", text);
    await save("a", text);
    await finish();
    expect(clips()).toEqual([]);
    expect(mics()).toBe(2);
  });

  it("after a turn that failed in the middle of a reply, whose voice stops", async () => {
    await start();
    await write("a", ONE);
    await finish(false);
    expect(log.slice(-2)).toEqual(["cut Here is what I found.", "mic"]);
    expect(clips()).toHaveLength(1);
  });

  it("after the speech service refused one block: the rest of that message is left out, the next one is said", async () => {
    refused.add(split(ONE)[1]!);
    await start();
    await write("a", ONE);
    await save("a", ONE);
    await hearAll();
    expect(clips()).toEqual([split(ONE)[0]]);
    expect(container.textContent).toContain("no voice today");
    expect(mics()).toBe(1);
    await write("b", TWO);
    await save("b", TWO);
    await finish();
    await hearAll();
    expect(clips()).toEqual([split(ONE)[0], ...split(TWO)]);
    expect(mics()).toBe(2);
  });

  it("with Space when a saved reply never shows on the page", async () => {
    await start();
    await write("a", "Short one. Next");
    noteLiveReplyMessage(THREAD, saved("a", "Short one. Next."));
    const space = () => flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", cancelable: true })));
    space();
    expect(phase()).toBe("working");
    await finish();
    expect(phase()).toBe("working");
    space();
    await settle();
    expect(phase()).toBe("listening");
    expect(mics()).toBe(2);
  });

  it("with Space while the server does not answer for a saved reply", async () => {
    await start();
    prepareGate = new Promise(() => {});
    await save("a", ONE);
    await finish();
    expect(mics()).toBe(1);
    flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", cancelable: true })));
    await settle();
    expect(phase()).toBe("listening");
    expect(mics()).toBe(2);
    expect(clips()).toEqual([]);
  });

  it("not while the person is muted, whom the bot still answers", async () => {
    await start();
    await write("a", ONE);
    flushSync(() => container.querySelector<HTMLButtonElement>('button[aria-label="Mute"]')!.click());
    await save("a", ONE);
    await finish();
    await hearAll();
    expect(clips()).toEqual(split(ONE));
    expect(mics()).toBe(1);
    flushSync(() => container.querySelector<HTMLButtonElement>('button[aria-label="Unmute"]')!.click());
    expect(mics()).toBe(2);
  });
});

describe("tool lines and several messages in one turn", () => {
  it("are said once each, in order, and none cuts off another", async () => {
    await start();
    await write("a", ONE);
    await save("a", ONE);
    await tool("running a command");
    await write("b", TWO);
    await save("b", TWO);
    await tool("searching the web");
    await finish();
    await hearAll();
    expect(clips()).toEqual([...split(ONE), "running a command", ...split(TWO), "searching the web"]);
    expect(log.filter((entry) => entry.startsWith("cut "))).toEqual([]);
    expect(mics()).toBe(2);
  });

  it.each([10, ONE.length])("keep their order when the page draws them after %i characters of the next message were written", async (written) => {
    await start();
    await write("a", ONE);
    event({ type: "item.completed", itemType: "assistant_text", itemId: idOf("a"), text: ONE } as Partial<RuntimeEvent>);
    const message = saved("a", ONE);
    noteLiveReplyMessage(THREAD, message);
    await write("b", TWO.slice(0, written));
    show({ messages: [...bot.messages, message, { id: `t${run}`, role: "bot", kind: "activity", turnId: "turn-1", tool: { name: "Bash", spoken: "running a command" }, at: ++seq } as Message] });
    await write("b", TWO.slice(written));
    await save("b", TWO);
    await finish();
    await hearAll();
    expect(clips()).toEqual([...split(ONE), "running a command", ...split(TWO)]);
    expect(mics()).toBe(2);
  });

  it("go on after a message with nothing to say", async () => {
    await start();
    await write("a", "   ");
    await save("a", "   ");
    await tool("running a command");
    await write("b", TWO);
    await save("b", TWO);
    await hearAll();
    expect(clips()).toEqual(["running a command", ...split(TWO)]);
  });

  it("open no microphone between a message with nothing to say and the line drawn with it", async () => {
    await start();
    await write("a", "   ");
    const message = saved("a", "   ");
    noteLiveReplyMessage(THREAD, message);
    show({ busy: false, messages: [...bot.messages, message, { id: "t", role: "bot", kind: "activity", turnId: "turn-1", tool: { name: "Bash", spoken: "running a command" }, at: ++seq } as Message] });
    await settle();
    expect(clips()).toEqual(["running a command"]);
    expect(mics()).toBe(1);
    await hearAll();
    expect(mics()).toBe(2);
  });

  it("are all said when the page drew them in one go", async () => {
    await start();
    show({ messages: [...bot.messages, saved("a", ONE), { id: "t", role: "bot", kind: "activity", turnId: "turn-1", tool: { name: "Bash", spoken: "running a command" }, at: 9 } as Message, saved("b", TWO)] });
    await finish();
    await hearAll();
    expect(clips()).toEqual([...split(ONE), "running a command", ...split(TWO)]);
  });

  it("say what the bot does one line at a time, so many tools never hold up the answer", async () => {
    await start();
    for (const line of ["running a command", "reading a file", "searching"]) await tool(line);
    await heard();
    expect(sounding.size).toBe(0);
    await tool("opening a page");
    await write("a", ONE);
    await save("a", ONE);
    await finish();
    await hearAll();
    expect(clips()).toEqual(["running a command", "opening a page", ...split(ONE)]);
  });
});

describe("interrupting", () => {
  const after = async () => {
    const said = clips().length, requests = asked.length;
    await write("a", " And one more thing. It goes on for quite a while after that.");
    await save("a", `${ONE} And one more thing.`);
    await finish();
    await hearAll();
    expect(clips()).toHaveLength(said);
    expect(asked).toHaveLength(requests);
  };

  it("with Space stops the sound and the rest of that message, and a later message is said", async () => {
    await start();
    await write("a", ONE);
    flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", cancelable: true })));
    expect(sounding.size).toBe(0);
    expect(phase()).toBe("working");
    await settle();
    await save("a", ONE);
    expect(clips()).toHaveLength(1);
    expect(mics()).toBe(1);
    await write("b", TWO);
    await save("b", TWO);
    await finish();
    await hearAll();
    expect(clips().slice(1)).toEqual(split(TWO));
    expect(mics()).toBe(2);
  });

  it("with the chat's Stop stops the sound at once, before the server answers, and nothing starts it again", async () => {
    await start();
    await write("a", ONE);
    await save("a", ONE);
    await tool("running a command");
    await write("b", TWO);
    sendStop(() => new Promise(() => {}), { type: "interrupt", botId: "ada", threadId: THREAD }, () => {});
    expect(sounding.size).toBe(0);
    await save("b", TWO.slice(0, 40));
    await row({ kind: "activity", tool: { name: PERSON_STOPPED_TURN_NAME, ok: true } });
    await finish(false);
    expect(clips()).toHaveLength(1);
    expect(mics()).toBe(2);
  });

  it("with Stop on another device stops the sound too, and leaves the next turn alone", async () => {
    await start();
    await write("a", ONE);
    await save("a", ONE);
    event({ type: "turn.completed", ok: false } as Partial<RuntimeEvent>);
    expect(sounding.size).toBe(1);
    const stopped: Partial<Message> = { kind: "activity", tool: { name: PERSON_STOPPED_TURN_NAME, ok: true } };
    await row(stopped);
    expect(sounding.size).toBe(0);
    await start("turn-2");
    await write("b", TWO, "turn-2");
    await row(stopped);
    await save("b", TWO, "turn-2");
    await finish(true, "turn-2");
    await hearAll();
    expect(clips().slice(1)).toEqual(split(TWO));
  });

  it("by hanging up stops the sound, and neither the call nor read-aloud says the rest", async () => {
    await start();
    await write("a", ONE);
    endCall("ada");
    expect(sounding.size).toBe(0);
    const readAloud = (reply: { itemId: string }) => speechOwner({ bots: [bot], liveCall: null }, THREAD, 1, reply)?.botId;
    expect(readAloud({ itemId: idOf("a") })).toBeUndefined();
    forgetLiveReplies();
    expect(readAloud({ itemId: idOf("a") })).toBeUndefined();
    await after();
    expect(mics()).toBe(1);
    expect(readAloud({ itemId: idOf("b") })).toBe("ada");
  });

  it("by hanging up leaves a reply that waited its turn to read-aloud", async () => {
    await start();
    await write("a", ONE);
    await save("a", ONE);
    await write("b", TWO);
    expect(clips()).toHaveLength(1);
    endCall("ada");
    const readAloud = (reply: { itemId: string }) => speechOwner({ bots: [bot], liveCall: null }, THREAD, 1, reply)?.botId;
    expect(readAloud({ itemId: idOf("a") })).toBeUndefined();
    expect(readAloud({ itemId: idOf("b") })).toBe("ada");
  });

  it("by leaving the chat stops the sound, and the call ends", async () => {
    await start();
    await write("a", ONE);
    onScreen = false;
    flushSync(() => root.render(null));
    expect(sounding.size).toBe(0);
    await after();
  });

  it("by playing a voice note stops the reading for good", async () => {
    await start();
    await write("a", ONE);
    await save("a", ONE);
    let note = true;
    speaker.claimExternalVoice(() => { note = false; });
    await settle();
    expect(clips()).toHaveLength(1);
    expect(note).toBe(true);
    await finish();
    expect(mics()).toBe(2);
  });

  it("by asking something new: the new answer takes over from the old one", async () => {
    await start();
    await write("a", ONE);
    await save("a", ONE);
    await finish();
    await start("turn-2");
    await write("b", TWO, "turn-2");
    await save("b", TWO, "turn-2");
    await finish(true, "turn-2");
    await hearAll();
    expect(clips()).toEqual([split(ONE)[0], ...split(TWO)]);
    expect(mics()).toBe(2);
  });
});

describe("nothing is said twice", () => {
  it("read-aloud stays out of the call", async () => {
    await start();
    await write("a", ONE);
    expect(speechOwner({ bots: [bot], liveCall: null }, THREAD)).toBeNull();
  });

  it("after the connection dropped frames: the saved reply goes on where the voice was", async () => {
    await start();
    await write("a", ONE.slice(0, 60));
    await heard();
    forgetLiveReplies();
    await write("a", "said with a hole in it. And then some more.");
    expect(clips()).toHaveLength(1);
    expect(mics()).toBe(1);
    show({ messages: [...bot.messages, saved("a", ONE)], busy: false });
    await settle();
    await hearAll();
    expect(clips()).toEqual(split(ONE));
    expect(mics()).toBe(2);
  });

  it("when the same message and its events come again", async () => {
    await start();
    await write("a", ONE);
    await save("a", ONE);
    await hearAll();
    noteLiveReplyMessage(THREAD, saved("a", ONE));
    show({ messages: bot.messages.map((message) => ({ ...message })) });
    await finish();
    expect(clips()).toEqual(split(ONE));
  });

  it("in a window that is not on the call", async () => {
    endCall("ada");
    log.length = 0;
    await start();
    await write("a", ONE);
    await save("a", ONE);
    expect(log).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("when the call starts in the middle of a reply: it is said whole, once", async () => {
    endCall("ada");
    await start();
    await write("a", ONE.slice(0, 60));
    startCall("ada");
    show();
    await write("a", ONE.slice(60));
    await save("a", ONE);
    await finish();
    await hearAll();
    expect(clips()).toEqual(split(ONE));
  });
});

describe("questions in the middle of a turn", () => {
  const card = (answered?: string): Partial<Message> => ({ kind: "options", card: { title: "Run it?", subtitle: "ls", options: ["Allow", "Deny"], requestId: "ask-1", tool: "Bash", ...(answered ? { answered } : {}) } });

  it("wait for the voice, then open the microphone for the answer, and the reply goes on after it", async () => {
    await start();
    await write("a", ONE);
    await save("a", ONE);
    await row(card());
    expect(mics()).toBe(1);
    while (clips().length < split(ONE).length) await heard();
    expect(mics()).toBe(1);
    await heard();
    expect(clips()).toHaveLength(split(ONE).length + 1);
    await hearAll();
    const prompts = clips().slice(split(ONE).length);
    expect(prompts.join(" ")).toContain("Ada");
    expect(mics()).toBe(2);
    await hear("yes");
    expect(phase()).toBe("working");
    show({ messages: bot.messages.map((message) => message.kind === "options" ? { ...message, ...card("Allow") } as Message : message) });
    await write("b", TWO);
    await save("b", TWO);
    await finish();
    await hearAll();
    expect(clips().slice(split(ONE).length + prompts.length)).toEqual(split(TWO));
    expect(mics()).toBe(3);
  });

  it("are asked to the end when the person presses Stop, as the next yes still answers them", async () => {
    await start();
    await row(card());
    const prompt = clips()[0];
    sendStop(() => new Promise(() => {}), { type: "interrupt", botId: "ada", threadId: THREAD }, () => {});
    await settle();
    expect([...sounding].map((clip) => clip.src)).toEqual([prompt]);
    expect(mics()).toBe(1);
    await hearAll();
    expect(phase()).toBe("listening");
  });

  it("are asked even after a message with nothing to say", async () => {
    await start();
    show({ messages: [...bot.messages, saved("a", "🎉"), { id: "ask", role: "bot", at: 5, ...card() } as Message] });
    await settle();
    await hearAll();
    expect(clips().join(" ")).toContain("Ada");
    expect(mics()).toBe(2);
  });
});

describe("the Mac app's own call on another server", () => {
  it("still reads a reply once it is saved", async () => {
    flushSync(() => root.unmount());
    endCall();
    await settle();
    const speak = vi.spyOn(speaker, "speak").mockResolvedValue(undefined);
    window.ogb = { ...bridge, roomSpeech: { begin: async () => true, listen: async () => true, pause: async () => true, stop: async () => true, subscribe: () => () => {} } } as unknown as typeof window.ogb;
    try {
      root = createRoot(container);
      startCall("ada");
      show();
      const button = [...container.querySelectorAll("button")].find((one) => one.textContent === "Call Ada");
      if (button) flushSync(() => button.click());
      await start();
      await write("a", ONE);
      expect(speak).not.toHaveBeenCalled();
      expect(prepares).toBe(0);
      await save("a", ONE);
      expect(speak.mock.calls.map(([text]) => text)).toEqual([ONE]);
    } finally {
      window.ogb = bridge as unknown as typeof window.ogb;
    }
  });
});
