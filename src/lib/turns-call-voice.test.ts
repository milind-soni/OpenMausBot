import { afterEach, describe, expect, it, vi } from "vitest";
import { Speaker, type SpeechStream } from "@/lib/tts";
import type { LiveReplyItem } from "@/state/live-reply";
import { toUtterances, VOICE_FIRST_BLOCK_MAX_CHARS } from "../../server/tts/speech-text.ts";
import { heardOnCall, SAVED_REPLY_WAIT_MS, turnsPhase, TurnsCallVoice, type TurnsVoiceOptions, type TurnsVoiceSink } from "./turns-call-voice";

const split = (text: string) => toUtterances(text, { firstBlockMaxChars: VOICE_FIRST_BLOCK_MAX_CHARS });
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const item = (itemId: string, text: string, more: Partial<LiveReplyItem> = {}): LiveReplyItem => ({ key: itemId, itemId, turnId: "t1", text, at: 1, done: false, ...more });

/** A speaker whose blocks are over as soon as they are pushed. */
function call(prepare: (text: string, signal?: AbortSignal) => Promise<string[]> = async (text) => split(text), end = async () => {}, more: Partial<TurnsVoiceOptions> = {}) {
  const said: string[] = [], failed: string[] = [], asked: string[] = [];
  const sink: TurnsVoiceSink = {
    begin: (opts) => {
      const stream: SpeechStream = {
        push: (block) => { said.push(block); }, end, prepare, identify: () => {}, cancel: () => {},
        fail: (error) => { failed.push(error); opts.onError?.(error); },
      };
      return stream;
    },
    prepareText: (text, { signal }) => { asked.push(text); return prepare(text, signal); },
  };
  let onCall = true;
  const voice = new TurnsCallVoice(sink, () => ({ botId: "ada", ...more }), () => onCall, () => {});
  return { voice, said, failed, asked, leave: () => { onCall = false; } };
}

describe("turnsPhase", () => {
  const quiet = { speaking: false, writing: false, busy: false, toAsk: false, asked: false };

  it.each([
    ["the bot speaks", { speaking: true }, "speaking"],
    ["the bot speaks and has asked", { speaking: true, asked: true }, "speaking"],
    ["the bot works", { busy: true }, "working"],
    ["a reply is still being written", { writing: true }, "working"],
    ["a question is not read out yet", { toAsk: true, asked: true }, "working"],
    ["a question waits for its answer while the bot works", { asked: true, busy: true, writing: true }, "listening"],
    ["nothing is left to say", {}, "listening"],
  ] as const)("when %s", (_, now, phase) => {
    for (const before of ["listening", "working", "speaking"] as const) expect(turnsPhase(before, { ...quiet, ...now })).toBe(phase);
  });

  it("waits for the turn that the person's words start", () => {
    expect(turnsPhase("sending", quiet)).toBe("sending");
    expect(turnsPhase("sending", { ...quiet, busy: true })).toBe("working");
  });
});

describe("TurnsCallVoice", () => {
  it("never says a first block that the next few words would have cut elsewhere", async () => {
    const { voice, said } = call();
    const reply = "This one is just short enough to be the first block all by itself, with nothing added. So we go on from here.";
    for (let length = 1; length <= reply.length; length += 1) {
      voice.streamed([item("short-tail", reply.slice(0, length))]);
      await settle();
    }
    voice.message({ id: "m", itemId: "short-tail", turnId: "t1", text: reply });
    await settle();
    expect(said).toEqual(split(reply));
    expect(voice.speaking || voice.writing).toBe(false);
  });

  it("says only the saved words when they arrive while the splitter still works on the written ones", async () => {
    const answers: Array<() => void> = [];
    const { voice, said } = call((text) => new Promise((resolve) => { answers.push(() => resolve(split(text))); }));
    voice.streamed([item("late", "The old first sentence. The second one is long enough.")]);
    voice.message({ id: "m", itemId: "late", turnId: "t1", text: "A new first sentence. And the end of it." });
    while (answers.length) { answers.shift()!(); await settle(); }
    expect(said).toEqual(["A new first sentence.", "And the end of it."]);
  });

  it("does not wait for the splitter's answer on the written words once the reply is saved", async () => {
    const written = "Here is what I found. The report is ready for you. And then there", whole = `${written} is more.`;
    const { voice, said, asked } = call((text, signal) => text === whole ? Promise.resolve(split(text)) : new Promise((_, reject) => { signal!.addEventListener("abort", () => reject(new Error("aborted"))); }));
    voice.streamed([item("stalled", written)]);
    await settle();
    voice.message({ id: "m", itemId: "stalled", turnId: "t1", text: whole });
    await settle();
    expect(asked).toHaveLength(2);
    expect(said).toEqual(split(whole));
    expect(voice.speaking || voice.writing).toBe(false);
  });

  it("says a waiting sentence only as the saved reply has it", async () => {
    let firstIsSaid = () => {};
    const first = new Promise<void>((resolve) => { firstIsSaid = resolve; });
    const { voice, said } = call(undefined, () => first);
    voice.message({ id: "m1", itemId: "first", turnId: "t1", text: "This one is still being said." });
    await settle();
    voice.streamed([item("changed", "The first one stays. The second one is wrong. And a third one grows")]);
    await settle();
    voice.message({ id: "m2", itemId: "changed", turnId: "t1", text: "The first one stays. The second one is right." });
    await settle();
    firstIsSaid();
    await settle();
    expect(said).toEqual(["This one is still being said.", "The first one stays.", "The second one is right."]);
  });

  it("never lets a slow older answer push out the newer one behind it", async () => {
    const answers = new Map<string, () => void>();
    const { voice, said } = call((text) => new Promise((resolve) => { answers.set(text, () => resolve(split(text))); }));
    const older = "The answer from before.", newer = "The answer that counts now.";
    voice.message({ id: "o", itemId: "older", turnId: "t1", text: older });
    voice.message({ id: "n", itemId: "newer", turnId: "t2", text: newer });
    answers.get(older)!();
    await settle();
    answers.get(newer)!();
    await settle();
    expect(said.at(-1)).toBe(newer);
  });

  it("leaves a reply it never began to read-aloud when the person hangs up", async () => {
    const { voice } = call(undefined, () => new Promise(() => {}));
    voice.message({ id: "m1", itemId: "begun", turnId: "t1", text: "This one is being said." });
    voice.streamed([item("waits", "This one waits its turn. It is still being written")]);
    await settle();
    voice.end();
    expect(heardOnCall({ itemId: "begun" })).toBe(true);
    expect(heardOnCall({ itemId: "waits" })).toBe(false);
  });

  describe("a saved reply the page never draws", () => {
    afterEach(() => { vi.useRealTimers(); });
    const waiting = async (id: string, text: string) => {
      vi.useFakeTimers();
      const made = call();
      made.voice.streamed([item(id, text)]);
      await vi.advanceTimersByTimeAsync(10);
      made.voice.streamed([item(id, text, { savedAs: "m" })]);
      made.voice.turnOver();
      made.voice.streamed([]);
      expect(made.voice.writing).toBe(true);
      return made;
    };

    it.each([
      ["undrawn-short", "Short one. Next", []],
      ["undrawn-begun", "Here is what I found. The report is ready for you. And then there is something", ["Here is what I found."]],
    ])("%s is waited for only a while, and said once if it comes after all", async (id, text, begun) => {
      const { voice, said } = await waiting(id, text);
      await vi.advanceTimersByTimeAsync(SAVED_REPLY_WAIT_MS - 100);
      expect(voice.writing).toBe(true);
      await vi.advanceTimersByTimeAsync(200);
      expect(voice.speaking || voice.writing).toBe(false);
      expect(said.slice(0, begun.length)).toEqual(begun);
      const whole = `${text} comes the end of it.`;
      voice.message({ id: "m", itemId: id, turnId: "t1", text: whole });
      await vi.advanceTimersByTimeAsync(10);
      expect(said).toEqual(split(whole));
    });

    it.each([
      ["is still said to its end after another reply of its turn", "undrawn-same", "t1", true],
      ["is left once a newer turn answers", "undrawn-newer", "t2", false],
    ])("%s", async (_, id, turnId, goesOn) => {
      const text = "Here is what I found. The report is ready for you. And then there is something";
      const { voice, said } = await waiting(id, text);
      await vi.advanceTimersByTimeAsync(SAVED_REPLY_WAIT_MS);
      const other = "Another reply came meanwhile.", whole = `${text} comes the end of it.`;
      voice.message({ id: "n", itemId: `${id}-other`, turnId, text: other });
      await vi.advanceTimersByTimeAsync(10);
      const begun = said.slice(0, said.indexOf(other));
      expect(begun.length).toBeGreaterThan(0);
      voice.message({ id: "m", itemId: id, turnId: "t1", text: whole });
      await vi.advanceTimersByTimeAsync(10);
      expect(said).toEqual([...begun, other, ...(goesOn ? split(whole).slice(begun.length) : [])]);
    });

    it("is not waited for once the person presses Space after the turn", async () => {
      const { voice, said } = await waiting("undrawn-space", "Short one. Next");
      voice.silence();
      expect(voice.writing).toBe(true);
      voice.silence(true);
      expect(voice.writing).toBe(false);
      expect(said).toEqual([]);
    });
  });

  it("says the whole reply when the splitter was out of reach only while it was written", async () => {
    let down = true;
    const { voice, said, failed } = call(async (text) => { if (down) throw new Error("offline"); return split(text); });
    voice.streamed([item("down", "It is all done now. And here is what comes next.")]);
    await settle();
    expect(voice.writing).toBe(true);
    down = false;
    voice.message({ id: "m", itemId: "down", turnId: "t1", text: "It is all done now. And here is what comes next." });
    await settle();
    expect(said).toEqual(["It is all done now.", "And here is what comes next."]);
    expect(failed).toEqual([]);
  });

  it("reports a splitter that stays out of reach, then says what comes after", async () => {
    let down = true;
    const { voice, said, failed } = call(async (text) => { if (down) throw new Error("offline"); return split(text); });
    voice.message({ id: "lost", turnId: "t1", text: "It is all done now." });
    await settle();
    expect(failed).toEqual(["offline"]);
    expect(voice.speaking || voice.writing).toBe(false);
    down = false;
    voice.message({ id: "next", turnId: "t1", text: "This one is said." });
    await settle();
    expect(said).toEqual(["This one is said."]);
  });

  it("stops waiting for a reply that was cut short and never saved", async () => {
    const { voice } = call();
    voice.streamed([item("never-saved", "It is all d")]);
    expect(voice.writing).toBe(true);
    voice.streamed([]);
    expect(voice.writing).toBe(false);
  });

  it("ends a reply whose stream was lost with the turn, and says the rest once if its message comes after all", async () => {
    const { voice, said } = call();
    const reply = "It is all done now. And here is what comes next.";
    voice.streamed([item("lost-late", reply.slice(0, 40))]);
    await settle();
    voice.streamed([], true);
    expect(voice.writing).toBe(true);
    voice.turnOver();
    await settle();
    expect(voice.speaking || voice.writing).toBe(false);
    for (let time = 0; time < 2; time += 1) {
      voice.message({ id: "m", itemId: "lost-late", turnId: "t1", text: reply });
      await settle();
    }
    expect(said).toEqual(split(reply));
  });

  it("ignores what the splitter answers after a lost reply ended, so its late message repeats nothing", async () => {
    let answer = () => {};
    let held = false;
    const talking = Promise.withResolvers<void>();
    const { voice, said } = call(async (text) => { if (held) await new Promise<void>((resolve) => { answer = resolve; }); return split(text); }, () => talking.promise);
    const reply = "It is all done now. And here is what comes next. This is the last of it, for now.";
    voice.streamed([item("lost-split", reply.slice(0, 40))]);
    await settle();
    held = true;
    voice.streamed([item("lost-split", reply.slice(0, 75))]);
    voice.streamed([], true);
    voice.turnOver();
    held = false;
    answer();
    await settle();
    expect(said).toEqual(split(reply).slice(0, 1));
    voice.message({ id: "m", itemId: "lost-split", turnId: "t1", text: reply });
    talking.resolve();
    await settle();
    expect(said).toEqual(split(reply));
  });

  it("says a message that never streamed before the one being written after it", async () => {
    const { voice, said } = call();
    voice.streamed([item("streams", "This one")]);
    voice.message({ id: "whole", turnId: "t1", text: "It was all said at once." });
    voice.message({ id: "m", itemId: "streams", turnId: "t1", text: "This one was written." });
    await settle();
    expect(said).toEqual(["It was all said at once.", "This one was written."]);
  });

  it("leaves out a tool line that comes when the message after it is already being said", async () => {
    const { voice, said } = call();
    voice.streamed([item("ahead", "It is all done now. And here is what comes next.")]);
    await settle();
    voice.line("running a command", "t1");
    voice.message({ id: "m", itemId: "ahead", turnId: "t1", text: "It is all done now. And here is what comes next." });
    await settle();
    expect(said).toEqual(["It is all done now.", "And here is what comes next."]);
  });

  it("goes on past a message the engine never finished, and says nothing of what it leaked", async () => {
    const { voice, said } = call();
    const leak = "<SYSTEM_MESSAGE>Task 4 is done. Read it before you answer. Then go on.</SYSTEM_MESSAGE>";
    for (let length = 1; length <= leak.length; length += 1) voice.streamed([item("leak", leak.slice(0, length))]);
    voice.streamed([item("after-leak", "It is all done now. And here is what comes next.")]);
    voice.message({ id: "m", itemId: "after-leak", turnId: "t1", text: "It is all done now. And here is what comes next." });
    await settle();
    expect(said).toEqual(["It is all done now.", "And here is what comes next."]);
    expect(voice.speaking || voice.writing).toBe(false);
  });

  it.each([
    ["its stream was lost", null],
    ["it was saved and the page has not drawn it yet", item("late", "It is all done now. And here is what comes next.", { savedAs: "m" })],
  ])("waits for a message although the next one has begun, when %s", async (_, then) => {
    const { voice, said } = call();
    const key = then ? "late-saved" : "late-lost";
    voice.streamed([item(key, "It is all done now. And here is what comes")]);
    await settle();
    voice.streamed(then ? [{ ...then, itemId: key }] : [], !then);
    voice.streamed([item(`${key}-next`, "This is the next one. It goes on for a while.")]);
    await settle();
    expect(said).toEqual(["It is all done now."]);
    voice.message({ id: "m", itemId: key, turnId: "t1", text: "It is all done now. And here is what comes next." });
    await settle();
    expect(said).toEqual(["It is all done now.", "And here is what comes next.", "This is the next one."]);
  });

  it("asks nothing again when it is told the same text twice", async () => {
    const { voice, asked } = call();
    for (let time = 0; time < 5; time += 1) {
      voice.streamed([item("same", "It is all done now. And here is what comes")]);
      await settle();
    }
    expect(asked).toHaveLength(1);
  });

  it("says a message from a server that names no items, once", async () => {
    const { voice, said } = call();
    voice.streamed([{ ...item("", "It is all done now. And here is more."), itemId: undefined }]);
    voice.message({ id: "old-server", text: "It is all done now." });
    voice.message({ id: "old-server", text: "It is all done now." });
    await settle();
    voice.message({ id: "old-server", text: "It is all done now." });
    await settle();
    expect(said).toEqual(["It is all done now."]);
  });

  it("says and asks for nothing once the call is over", async () => {
    const { voice, said, asked, leave } = call();
    leave();
    voice.streamed([item("late", "It is all done now. And here is more.")]);
    voice.message({ id: "late", text: "It is all done now." });
    voice.line("running a command");
    voice.prompt("Is that a yes?");
    await settle();
    expect(said).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe("TurnsCallVoice speaking only final responses", () => {
  const FINAL = "The report is ready. Here is the final answer.";
  const EARLY = "I am checking the report now. It will be ready soon.";

  it("keeps progressive speech by default", async () => {
    const { voice, said } = call(undefined, undefined, { finalOnly: false });
    voice.line("running a command", "t1");
    voice.streamed([item("default-progressive", FINAL)]);
    await settle();
    expect(said).toEqual(["running a command", ...split(FINAL).slice(0, -1)]);
  });

  it("holds early deltas, tool lines and intermediate replies, then says the final reply once", async () => {
    const { voice, said, asked } = call(undefined, undefined, { finalOnly: true });
    voice.line("running a command", "t1");
    voice.streamed([item("final-first", EARLY)]);
    await settle();
    expect(said).toEqual([]);
    expect(asked).toEqual([]);
    voice.message({ id: "m1", itemId: "final-first", turnId: "t1", text: EARLY });
    await settle();
    expect(said).toEqual([]);
    expect(asked).toEqual([]);
    voice.streamed([item("final-second", FINAL)]);
    voice.message({ id: "m2", itemId: "final-second", turnId: "t1", text: FINAL });
    await settle();
    expect(said).toEqual([]);
    voice.turnOver();
    await settle();
    expect(said).toEqual(split(FINAL));
    expect(asked).toEqual([FINAL]);
    voice.turnOver();
    await settle();
    expect(said).toEqual(split(FINAL));
  });

  it("waits for a saved message after the turn ends, then says it once", async () => {
    const { voice, said } = call(undefined, undefined, { finalOnly: true });
    voice.streamed([item("saved-wait", FINAL)]);
    voice.streamed([item("saved-wait", FINAL, { savedAs: "m" })]);
    voice.turnOver();
    await settle();
    expect(said).toEqual([]);
    voice.message({ id: "m", itemId: "saved-wait", turnId: "t1", text: FINAL });
    await settle();
    expect(said).toEqual(split(FINAL));
    voice.message({ id: "m", itemId: "saved-wait", turnId: "t1", text: FINAL });
    await settle();
    expect(said).toEqual(split(FINAL));
  });

  it("says a streamed final at turn end when no saved message comes", async () => {
    const { voice, said } = call(undefined, undefined, { finalOnly: true });
    voice.streamed([item("stream-only", FINAL)]);
    await settle();
    expect(said).toEqual([]);
    voice.turnOver();
    await settle();
    expect(said).toEqual(split(FINAL));
    voice.message({ id: "m", itemId: "stream-only", turnId: "t1", text: FINAL });
    await settle();
    expect(said).toEqual(split(FINAL));
  });

  it("says a saved final that arrives after the turn ended", async () => {
    const { voice, said } = call(undefined, undefined, { finalOnly: true });
    voice.turnOver();
    await settle();
    expect(said).toEqual([]);
    voice.message({ id: "m", itemId: "after-turn", turnId: "t1", text: FINAL });
    await settle();
    expect(said).toEqual(split(FINAL));
  });

  it("never says a stopped turn, even when its reply was already saved or arrives later", async () => {
    const { voice, said } = call(undefined, undefined, { finalOnly: true });
    voice.streamed([item("stopped-turn", FINAL)]);
    voice.message({ id: "m", itemId: "stopped-turn", turnId: "t1", text: FINAL });
    voice.stopTurn([item("stopped-turn", FINAL)]);
    voice.turnOver();
    await settle();
    expect(said).toEqual([]);
    voice.message({ id: "m", itemId: "stopped-turn", turnId: "t1", text: FINAL });
    voice.turnOver();
    await settle();
    expect(said).toEqual([]);
  });

  it("never says an older turn once a newer turn begins", async () => {
    const { voice, said } = call(undefined, undefined, { finalOnly: true });
    const old = "The old answer is here.";
    const newer = "The new answer is here.";
    voice.streamed([item("final-old", old)]);
    voice.message({ id: "old", itemId: "final-old", turnId: "t1", text: old });
    voice.streamed([item("final-new", newer, { turnId: "t2" })]);
    voice.message({ id: "new", itemId: "final-new", turnId: "t2", text: newer });
    await settle();
    expect(said).toEqual([]);
    voice.turnOver();
    await settle();
    expect(said).toEqual(split(newer));
    voice.message({ id: "old", itemId: "final-old", turnId: "t1", text: old });
    await settle();
    expect(said).toEqual(split(newer));
  });

  it("says the next turn's late saved row after the previous turn finished", async () => {
    const { voice, said } = call(undefined, undefined, { finalOnly: true });
    const first = "The first turn is done.";
    const second = "The second turn is done.";
    voice.message({ id: "m1", itemId: "late-first", turnId: "t1", text: first });
    voice.turnOver();
    await settle();
    expect(said).toEqual(split(first));
    voice.message({ id: "m2", itemId: "late-second", turnId: "t2", text: second });
    await settle();
    expect(said).toEqual([...split(first), ...split(second)]);
  });

  it("releases a held reply when final-only is switched off mid-reply", async () => {
    const setting: Partial<TurnsVoiceOptions> = { finalOnly: true };
    const { voice, said } = call(undefined, undefined, setting);
    voice.streamed([item("mode-latched", FINAL)]);
    voice.message({ id: "m", itemId: "mode-latched", turnId: "t1", text: FINAL });
    setting.finalOnly = false;
    await settle();
    expect(said).toEqual([]);
    voice.turnOver();
    await settle();
    expect(said).toEqual(split(FINAL));
    expect(voice.speaking || voice.writing).toBe(false);
  });

  it("keeps approvals and questions audible while holding the final reply", async () => {
    const { voice, said } = call(undefined, undefined, { finalOnly: true });
    const prompt = "Ada asks to run the command. Say yes or no.";
    voice.streamed([item("with-prompt", FINAL)]);
    voice.message({ id: "m", itemId: "with-prompt", turnId: "t1", text: FINAL });
    voice.prompt(prompt);
    await settle();
    expect(said).toEqual(split(prompt));
    voice.turnOver();
    await settle();
    expect(said).toEqual([...split(prompt), ...split(FINAL)]);
  });

  it("keeps a prompt when the turn is stopped before the reply", async () => {
    const { voice, said } = call(undefined, undefined, { finalOnly: true });
    const prompt = "Ada asks to run the command. Say yes or no.";
    voice.streamed([item("stopped-prompt", FINAL)]);
    voice.prompt(prompt);
    voice.stopTurn([item("stopped-prompt", FINAL)]);
    await settle();
    expect(said).toEqual(split(prompt));
    voice.turnOver();
    await settle();
    expect(said).toEqual(split(prompt));
  });
});

describe("TurnsCallVoice with the Mac's own voice", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("reads a reply whole once it is saved, and asks no server", async () => {
    const utterances: Array<{ text: string; onend: (() => void) | null }> = [];
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("window", {
      ogb: { remoteClient: { active: true }, platform: "darwin" },
      speechSynthesis: { speak: vi.fn(), cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), getVoices: () => [] },
      SpeechSynthesisUtterance: class { onend: (() => void) | null = null; constructor(public text: string) { utterances.push(this); } },
    });
    const voice = new TurnsCallVoice(new Speaker(), () => ({ botId: "ada" }), () => true, () => {});
    const reply = "It is all done now. And here is what comes next.";
    voice.streamed([item("mac", reply)]);
    await settle();
    expect(utterances).toEqual([]);
    voice.message({ id: "m", itemId: "mac", turnId: "t1", text: reply });
    await settle();
    expect(utterances.map((one) => one.text)).toEqual([reply]);
    expect(voice.speaking).toBe(true);
    utterances[0]!.onend!();
    await settle();
    expect(voice.speaking || voice.writing).toBe(false);
    expect(utterances).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });
});
