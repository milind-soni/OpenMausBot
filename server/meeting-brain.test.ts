import { afterEach, describe, expect, it, vi } from "vitest";

import type { TextSession, TextSessionAsk } from "./contracts.ts";
import { createMeetingBrain, DIRECTOR_FIRST_MS, DIRECTOR_READY, DIRECTOR_RETRY_MS, WAIT_PATIENCE_MS, type BrainLine, type MeetingBrainDeps } from "./meeting-brain.ts";

type Answer = string | Error | ((prompt: string, options: TextSessionAsk) => Promise<string>);
const script = (...actions: unknown[]) => actions.map((action) => JSON.stringify(action)).join("\n");
const PASS = '{"pass":true}';

/** An answer that comes only when `finish` is called, and fails as soon as its ask is aborted. */
function pending() {
  let finish!: (text: string) => void;
  const answer: Answer = (_prompt, options) => new Promise<string>((resolve, reject) => {
    finish = resolve;
    options.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
  });
  return { answer, finish: (text: string) => finish(text) };
}

function meeting(answers: Answer[], options: { stateless?: boolean; noModel?: boolean; full?: boolean; blockers?: MeetingBrainDeps["blockers"] } = {}) {
  const lines: BrainLine[] = [];
  const tasks: Array<{ botId: string; title: string; brief: string }> = [];
  const consulted: Array<{ botId: string; question: string }> = [];
  const prompts: string[] = [];
  const systems: string[] = [];
  const sessions: Array<{ closed: boolean }> = [];
  const logs: string[] = [];
  const unanswered: string[] = [];
  let lineIds = 0;
  const answer = async (prompt: string, ask: TextSessionAsk): Promise<string> => {
    prompts.push(prompt);
    const next = answers.shift();
    if (next === undefined) throw new Error("no answer scripted");
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next(prompt, ask);
    for (const piece of next.split(/(?<=\n)/)) ask.onDelta?.(piece);
    return next;
  };
  const deps: MeetingBrainDeps = {
    blockers: options.blockers,
    open: (system) => {
      if (options.stateless || options.noModel) return null;
      systems.push(system);
      const state = { closed: false };
      sessions.push(state);
      const session: TextSession = { ask: (prompt, ask = {}) => answer(prompt, ask), get closed() { return state.closed; }, close: () => { state.closed = true; } };
      return session;
    },
    write: options.stateless ? (prompt, signal) => answer(prompt, { signal }) : null,
    room: () => ({ person: "Alex", members: [{ id: "b1", name: "Hazel" }, { id: "b2", name: "Orbit" }, { id: "b3", name: "Mochi" }] }),
    lines: () => lines,
    tasks: () => tasks,
    say: (botId, text) => {
      const id = `bot-${++lineIds}`;
      lines.push({ id, speaker: botId, text });
      return id;
    },
    take: (botId, title, brief) => { if (!options.full) tasks.push({ botId, title, brief }); return !options.full; },
    unanswered: (text) => { unanswered.push(text); },
    drop: (botId, title) => {
      if (title === "unclear") return "asked";
      const at = tasks.findIndex((task) => task.botId === botId && task.title === title);
      if (at === -1) return false;
      tasks.splice(at, 1);
      return true;
    },
    consult: (botId, question) => { consulted.push({ botId, question }); },
    limits: { title: 120, brief: 600 },
    log: (line) => { logs.push(line); },
  };
  const brain = createMeetingBrain(deps);
  const person = (text: string) => {
    const id = `person-${++lineIds}`;
    lines.push({ id, speaker: "Alex", text });
    return id;
  };
  /** A spoken line as the host handles it: recorded, announced, then heard. */
  const hear = (text: string, signal = new AbortController().signal) => {
    const id = person(text);
    brain.hearing();
    return brain.hear(id, text, signal);
  };
  const spoken = () => lines.filter((line) => line.id.startsWith("bot-")).map((line) => `${line.speaker}: ${line.text}`);
  return { brain, hear, person, lines, tasks, consulted, prompts, systems, sessions, logs, unanswered, spoken };
}

afterEach(() => { vi.useRealTimers(); });

describe("a meeting's director at work", () => {
  it.each([false, true])("runs one read-only review on the selected model for an inferred blocker check (stateless: %s)", async stateless => {
    const complete = vi.fn();
    const open = vi.fn(() => ({ prompt: "Review these replies", complete }));
    const response = script({ reviews: [{ id: 1, none: true }] });
    const m = meeting([script({ blockers: "Mochi" }, { say: "Hazel", text: "No." }), response], {
      stateless, blockers: { current: () => undefined, hear: () => false, open, reply: vi.fn() },
    });
    const outcome = await m.hear("So emoji are you waiting for some sort of decision");
    expect(outcome).toEqual({ kind: "done", consults: [] });
    expect(open).toHaveBeenCalledExactlyOnceWith("b3", undefined);
    expect(complete).toHaveBeenCalledExactlyOnceWith(response, expect.any(Function));
    expect(m.prompts[1]).toContain("Review these replies");
    expect(m.sessions).toHaveLength(stateless ? 0 : 1);
    expect(m.spoken()).toEqual([]);
  });

  it("corrects a teammate that agreed to work the meeting can no longer hold", async () => {
    const m = meeting([script({ say: "Hazel", text: "I'll compare the prices." }, { task: "Hazel", title: "Compare prices", brief: "Three competitors." })], { full: true });
    expect(await m.hear("Hazel compare our prices with three competitors")).toEqual({ kind: "done", consults: [] });
    expect(m.spoken()).toEqual(["b1: I'll compare the prices.", expect.stringContaining("b1: I couldn’t take on “Compare prices”.")]);
  });

  it("never interprets output of an internal work check as meeting actions", async () => {
    const complete = vi.fn();
    const invalid = script({ task: "Mochi", title: "Unexpected work" }, { say: "Orbit", text: "No blockers." });
    const m = meeting([invalid], { blockers: {
      current: () => undefined, hear: () => ({ prompt: "Read the notes", complete }), open: () => false, reply: vi.fn(),
    } });
    await m.hear("Any blockers?");
    expect(complete).toHaveBeenCalledExactlyOnceWith(invalid, expect.any(Function));
    expect(m.spoken()).toEqual([]);
    expect(m.tasks).toEqual([]);
  });

  it("returns an incomplete review when the model fails and still takes the next line", async () => {
    const complete = vi.fn();
    const m = meeting([new Error("Unavailable"), script({ say: "Orbit", text: "Hi" })], { blockers: {
      current: () => undefined, hear: text => text === "Any blockers?" && { prompt: "Read replies", complete },
      open: () => false, reply: vi.fn(),
    } });
    expect(await m.hear("Any blockers?")).toEqual({ kind: "done", consults: [] });
    expect(complete).toHaveBeenCalledExactlyOnceWith(undefined, expect.any(Function));
    await m.hear("Hi");
    expect(m.spoken()).toEqual(["b2: Hi"]);
  });

  it.each([false, true])("keeps a repair on the same model, inside the same deadline and outside the meeting script (stateless: %s)", async stateless => {
    const complete = vi.fn();
    const retry = { prompt: "Just the missing review", complete };
    const first = { prompt: "Check all open work", complete: vi.fn(() => retry) };
    const invalid = script({ say: "Mochi", text: "Words from a private note" });
    const repaired = script({ reviews: [{ id: 2, use: 1 }] });
    const signals: Array<AbortSignal | undefined> = [];
    const m = meeting([invalid, repaired].map(text => async (_prompt, options) => {
      signals.push(options.signal);
      return text;
    }), { stateless, blockers: { current: () => undefined, hear: () => first, open: () => false, reply: vi.fn() } });
    await m.hear("Any blockers?");
    expect(first.complete).toHaveBeenCalledExactlyOnceWith(invalid, expect.any(Function));
    expect(complete).toHaveBeenCalledExactlyOnceWith(repaired, expect.any(Function));
    expect(m.prompts).toHaveLength(2);
    expect(m.prompts[1]).toContain(retry.prompt);
    expect(signals[0]).toBeDefined();
    expect(signals[1]).toBe(signals[0]);
    expect(m.sessions).toHaveLength(stateless ? 0 : 1);
    expect(m.spoken()).toEqual([]);
    expect(m.logs.join(" ")).not.toContain("Words from a private note");
  });

  it("finishes an unsuccessful second check without replaying the first response", async () => {
    const complete = vi.fn();
    const first = { prompt: "Read replies", complete: () => ({ prompt: "Read one reply", complete }) };
    const m = meeting(["incomplete", new Error("Unavailable")], { blockers: {
      current: () => undefined, hear: () => first, open: () => false, reply: vi.fn(),
    } });
    await m.hear("Any blockers?");
    expect(complete).toHaveBeenCalledExactlyOnceWith(undefined, expect.any(Function));
    expect(m.prompts).toHaveLength(2);
  });

  it.each([false, true])("never posts late work checks after an interruption, a click, or hang-up (retry: %s)", async retry => {
    for (const stop of ["close", "hearing", "discardSpeech"] as const) {
      const complete = vi.fn(), late = pending();
      const check = { prompt: "Read replies", complete };
      const m = meeting(retry ? ["incomplete", late.answer] : [late.answer], { blockers: {
        current: () => undefined, hear: () => retry ? { prompt: "Check work", complete: () => check } : check, open: () => false, reply: vi.fn(),
      } });
      const heard = m.hear("Any blockers?");
      await vi.waitFor(() => expect(m.prompts).toHaveLength(retry ? 2 : 1));
      m.brain[stop]();
      late.finish(script({ reviews: [{ id: 1, none: true }] }));
      await heard;
      expect(complete).not.toHaveBeenCalled();
      m.brain.close();
    }
  });

  it("uses the model’s decision, including negative and indirect instructions, and passes only the person's words as the answer", async () => {
    const current = { token: "one", botId: "b1", question: "Which prototype?", choices: ["Mobile", "Desktop"], allowsCustom: true };
    const reply = vi.fn();
    const decision = { resolve: "current", as: "alternative", text: "I’ll send a written comparison." };
    const m = meeting([
      script({ say: "Hazel", text: "The tradeoffs depend on your users." }),
      script(decision, { task: "Orbit", title: "Unrelated work" }, { choice: 1 }),
      script({ resolve: "current", as: "withdraw", text: "I'll put this aside." }),
    ], { blockers: { current: () => current, reply, open: () => true, hear: () => false } });
    await m.hear("Can you explain the tradeoffs before I decide?");
    expect(reply).not.toHaveBeenCalled();
    const words = "Could we not build either and do a written comparison instead?";
    await m.hear(words);
    expect(reply).toHaveBeenCalledExactlyOnceWith("one", { ...decision, words });
    expect(m.prompts[1]).toContain('"allowsCustom":true');
    await m.hear("The pilots fell through. There's nothing left to decide.");
    expect(reply).toHaveBeenLastCalledWith("one", expect.objectContaining({ resolve: "current", as: "withdraw" }));
    expect(m.spoken()).toEqual(["b1: The tradeoffs depend on your users."]);
    expect(m.tasks).toEqual([]);
  });

  it("provides the previous decision for a clarification when the next question is already on screen", async () => {
    const previous = { token: "two", botId: "b1", question: "Which prototype?", choices: ["Mobile", "Desktop"], answer: "Just compare both", allowsCustom: true };
    const current = { token: "two", botId: "b2", question: "Where?", choices: ["Here", "There"], allowsCustom: true };
    const reply = vi.fn();
    const add = { resolve: "previous", as: "add", text: "I'll put that comparison in my chat." };
    const m = meeting([script(add)], { blockers: { current: () => current, previous: () => previous, reply, open: () => true, hear: () => false } });
    const words = "That comparison should be in your chat";
    await m.hear(words);
    expect(reply).toHaveBeenCalledExactlyOnceWith("two", { ...add, words });
    expect(m.prompts[0]).toContain("Just compare both");
    expect(m.prompts[0]).toContain("Where?");
    expect(m.prompts[0]).not.toContain('"token"');
  });

  it("refuses invented targets and replacement instructions for fixed choices", async () => {
    const current = { token: "one", botId: "b1", question: "Which?", choices: ["A", "B"], allowsCustom: false };
    const reply = vi.fn(), unclear = vi.fn();
    const m = meeting([script({ resolve: "previous", as: "add", text: "Added." }), script({ resolve: "current", as: "alternative", text: "Done." })],
      { blockers: { current: () => current, reply, open: () => true, hear: () => false, unclear } });
    await m.hear("Also share the notes.");
    await m.hear("Change the plan.");
    expect(reply).not.toHaveBeenCalled();
    expect(unclear).toHaveBeenCalledTimes(2);
    expect(m.spoken()).toEqual([]);
  });

  it.each([
    ["not option B", 2], ["I don't want B", 2], ["neither of them", 1], ["I agree with you", 1],
    ["I need to check with the team first", 1], ["could you compare them", 1], ["what about the first one", 1],
    ["don't skip that one", "later"], ["did I say to stop?", "stop"], ["I'm still thinking", "answer"],
    ["B and A", 2], ["A / B", 1], ["either one is fine", 1], ["I like both options", 1],
    ["I'm not sure yet", 2], ["I haven't decided", "stop"], ["Can we compare A and B first", 1],
    ["let me double-check that", 2], ["does that mean A", 1], ["I'll decide later", 2],
  ])("does not let a mistaken director settle a decision from %s", async (text, choice) => {
    const reply = vi.fn();
    const current = { token: "one", botId: "b1", question: "Which?", choices: ["Red", "Blue"] };
    const m = meeting([script({ choice })], { blockers: { current: () => current, reply, open: () => true, hear: () => false } });
    await m.hear(text);
    expect(reply).not.toHaveBeenCalled();
    expect(m.tasks).toEqual([]);
  });

  it("does not infer consent for a free-form question from a generic acknowledgement", async () => {
    const reply = vi.fn();
    const current = { token: "one", botId: "b1", question: "What date?", choices: [] };
    const m = meeting([script({ choice: "answer" }), script({ choice: "answer" })], { blockers: { current: () => current, reply, open: () => true, hear: () => false } });
    await m.hear("sounds good");
    expect(reply).not.toHaveBeenCalled();
    await m.hear("Friday afternoon");
    expect(reply).toHaveBeenCalledExactlyOnceWith("one", { answer: "Friday afternoon" });
  });

  it("keeps follow-ups on the active blocker and permits only one decision per line", async () => {
    const current = { token: "one", botId: "b1", question: "Which repo?", choices: ["Most stars", "Fastest growth"] };
    const reply = vi.fn(() => true);
    const m = meeting([
      script({ consult: "Orbit", question: "Your blocker?" }, { consult: "Hazel", question: "What do stars mean?" }, { consult: "Mochi", question: "Next?" }),
      script({ choice: 2 }, { choice: 1 }, { task: "Hazel", title: "Wrong" }, { say: "Orbit", text: "Next?" }),
    ], { blockers: { current: () => current, reply, open: () => true, hear: () => false } });
    expect(await m.hear("what do you mean by stars")).toEqual({ kind: "done", consults: [{ botId: "b1", question: "What do stars mean?" }] });
    expect(m.prompts[0]).toContain("Which repo?");
    expect(m.prompts[0]).toContain("Fastest growth");
    await m.hear("let's prioritize growth rate");
    expect(reply).toHaveBeenCalledExactlyOnceWith("one", { pick: 2 });
    expect(m.spoken()).toEqual([]);
    expect(m.tasks).toEqual([]);
  });

  it("discards an unfinished or in-flight spoken choice when a button has settled it", async () => {
    const late = pending();
    const current = { token: "one", botId: "b1", question: "Which?", choices: ["A", "B"] };
    const reply = vi.fn(() => true);
    const m = meeting([script({ wait: true }), late.answer], { blockers: { current: () => current, reply, open: () => true, hear: () => false } });
    await m.hear("I was going to");
    expect(m.brain.waiting).toBe(true);
    m.brain.discardSpeech();
    expect(m.brain.waiting).toBe(false);
    const heard = m.hear("I think the first");
    await vi.waitFor(() => expect(m.prompts).toHaveLength(2));
    m.brain.discardSpeech();
    late.finish(script({ choice: 1 }));
    await heard;
    expect(reply).not.toHaveBeenCalled();
    expect(m.brain.waiting).toBe(false);
  });

  it("never reinterprets an in-flight clarification as a change to a newer decision", async () => {
    const late = pending();
    const reply = vi.fn();
    let previous = { token: "one", botId: "b1", question: "Which?", choices: ["A", "B"], answer: "A", allowsCustom: true };
    const outcome = script({ resolve: "previous", as: "add", text: "In writing." });
    const m = meeting([late.answer, outcome], { blockers: { current: () => undefined, previous: () => previous, reply, open: () => true, hear: () => false } });
    const heard = m.hear("Put the details in writing.");
    await vi.waitFor(() => expect(m.prompts).toHaveLength(1));
    previous = { ...previous, token: "two", botId: "b2", answer: "B" };
    late.finish(outcome);
    await heard;
    expect(m.prompts).toHaveLength(1);
    expect(reply).not.toHaveBeenCalled();
  });

  it("drops an amendment still waiting for startup if another decision took its place", async () => {
    const warm = pending();
    const reply = vi.fn();
    let previous = { token: "one", botId: "b1", question: "Which?", choices: ["A", "B"], answer: "A", allowsCustom: true };
    const m = meeting([warm.answer, script({ resolve: "previous", as: "add", text: "In writing." })],
      { blockers: { current: () => undefined, previous: () => previous, reply, open: () => true, hear: () => false } });
    const ready = m.brain.prepare();
    const heard = m.hear("Put the details in writing.");
    previous = { ...previous, token: "two", botId: "b2", answer: "B" };
    warm.finish(PASS);
    await Promise.all([ready, heard]);
    expect(m.prompts).toHaveLength(1);
    expect(reply).not.toHaveBeenCalled();
  });
  it("does not apply a line waiting on the director to the next question after a click", async () => {
    const warm = pending();
    const reply = vi.fn(() => true);
    let current = { token: "one", botId: "b1", question: "Which?", choices: ["A", "B"] };
    const m = meeting([warm.answer, script({ choice: 1 })], { blockers: { current: () => current, reply, open: () => true, hear: () => false } });
    const ready = m.brain.prepare();
    const heard = m.hear("maybe the faster one");
    current = { ...current, token: "two", botId: "b2" };
    m.brain.discardSpeech();
    warm.finish(PASS);
    await Promise.all([ready, heard]);
    expect(reply).not.toHaveBeenCalled();
    expect(m.prompts).toHaveLength(1);
  });

  it("leaves the question active when the director guesses a choice for a follow-up or two alternatives", async () => {
    const reply = vi.fn(() => true);
    const current = { token: "one", botId: "b1", question: "Which?", choices: ["Red", "Blue"] };
    const m = meeting([script({ choice: 2 }), script({ choice: 1 })], { blockers: { current: () => current, reply, open: () => true, hear: () => false } });
    await m.hear("What would you recommend?");
    await m.hear("option A or B");
    expect(reply).not.toHaveBeenCalled();
    expect(m.tasks).toEqual([]);
  });

  it("carries out the script in order: lines spoken, work saved, questions passed to the teammate", async () => {
    const m = meeting([script(
      { say: "Hazel", text: "Five competitors, on it." },
      { task: "Hazel", title: "Research five competitors", brief: "Find five." },
      { say: "Orbit", text: "Reviewing the repos." },
      { task: "Orbit", title: "Review repos", brief: "Review them." },
      { task: "Orbit", title: "review repos", brief: "Again." },
      { consult: "Mochi", question: "What shipped yesterday?" },
      { consult: "Mochi", question: "And today?" },
    )]);
    const outcome = await m.hear("his research five competitors orbit review the repose and emoji what shipped yesterday");
    expect(outcome).toEqual({ kind: "done", consults: [{ botId: "b3", question: "What shipped yesterday?" }] });
    expect(m.spoken()).toEqual(["b1: Five competitors, on it.", "b2: Reviewing the repos."]);
    expect(m.tasks.map((task) => [task.botId, task.title])).toEqual([["b1", "Research five competitors"], ["b2", "Review repos"]]);
    expect(m.systems).toHaveLength(1);
    expect(m.systems[0]).toContain("1. Hazel");
  });

  it("speaks the first line while the rest of the script is still being written", async () => {
    let rest!: () => void;
    const m = meeting([(_prompt, options) => new Promise<string>((resolve) => {
      options.onDelta?.('{"say":"Hazel","text":"On it."}\n{"say":"Orb');
      rest = () => { options.onDelta?.('it","text":"Me too."}'); resolve(""); };
    })]);
    const outcome = m.hear("Hazel and Orbit split the audit");
    await vi.waitFor(() => expect(m.spoken()).toEqual(["b1: On it."]));
    rest();
    await outcome;
    expect(m.spoken()).toEqual(["b1: On it.", "b2: Me too."]);
  });

  it("speaks a complete single-line reply once before the model's final receipt arrives", async () => {
    let ready!: () => void;
    const streamed = new Promise<void>(resolve => { ready = resolve; });
    const receipt = pending();
    const line = script({ say: "Orbit", text: "Good morning." });
    const m = meeting([(prompt, options) => {
      options.onDelta?.(line.slice(0, -1));
      options.onDelta?.("}");
      ready();
      return receipt.answer(prompt, options);
    }]);
    const done = m.hear("Hi team");
    await streamed;
    const beforeReceipt = m.spoken();
    receipt.finish(line);
    await done;
    expect(beforeReceipt).toEqual(["b2: Good morning."]);
    expect(m.spoken()).toEqual(beforeReceipt);
    expect(m.prompts).toHaveLength(1);
  });

  it("takes a teammate's question about which work to drop for the answer to the line", async () => {
    const m = meeting([script({ drop: "Hazel", title: "unclear" })]);
    expect(await m.hear("Hazel, never mind that one")).toEqual({ kind: "done", consults: [] });
    expect(m.prompts).toHaveLength(1);
  });

  it("keeps one conversation and tells it only what it has not heard", async () => {
    const m = meeting([PASS, script({ say: "Hazel", text: "Hi." }), script({ consult: "Orbit", question: "Status?" }), script({ say: "Hazel", text: "Noted." })]);
    m.brain.prepare();
    await m.hear("hi team");
    await m.hear("Orbit what is your status");
    m.lines.push({ id: "orbit-own", speaker: "Orbit", text: "Two reviews left." });
    await m.hear("okay thanks");
    expect(m.sessions).toHaveLength(1);
    expect(m.prompts).toEqual([
      DIRECTOR_READY,
      "Alex: hi team",
      "Alex: Orbit what is your status",
      "[Orbit said: Two reviews left.]\nAlex: okay thanks",
    ]);
  });

  it("catches a conversation that starts mid-meeting up on what was said and taken", async () => {
    const m = meeting([script({ say: "Hazel", text: "Yes." })]);
    m.person("Hazel audit the site");
    m.lines.push({ id: "bot-0", speaker: "Hazel", text: "On it." });
    m.tasks.push({ botId: "b1", title: "Audit the site", brief: "" });
    await m.hear("Hazel is that clear");
    expect(m.prompts[0]).toBe("[The meeting is already under way. What was said so far, oldest first:\nAlex: Hazel audit the site\nHazel: On it.\nWork taken so far:\nHazel: Audit the site\n]\nAlex: Hazel is that clear");
  });

  it("lets a non-streaming model finish its full reply past the streaming first-word deadline", async () => {
    vi.useFakeTimers();
    const slow = pending();
    const m = meeting([slow.answer], { stateless: true });
    const result = m.hear("What's your update?");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(m.prompts).toHaveLength(1);
    slow.finish(script({ say: "Orbit", text: "I'm on track." }));
    expect(await result).toMatchObject({ kind: "done" });
    expect(m.spoken()).toEqual(["b2: I'm on track."]);
  });

  it("hands back a timed-out line without spending another turn asking the same question", async () => {
    vi.useFakeTimers();
    const m = meeting([pending().answer, PASS]);
    const result = m.hear("What is next?");
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await result).toMatchObject({ kind: "failed", text: "What is next?" });
    expect(m.prompts).toHaveLength(1);
  });

  it("answers from one-off calls when the engine keeps no conversation, with the whole meeting each time", async () => {
    const m = meeting([script({ say: "Hazel", text: "Hi." }), script({ say: "Orbit", text: "Fine." })], { stateless: true });
    m.brain.prepare();
    await m.hear("hi team");
    await m.hear("Orbit all good");
    expect(m.spoken()).toEqual(["b1: Hi.", "b2: Fine."]);
    expect(m.prompts[0]!.startsWith("You direct a live voice meeting")).toBe(true);
    expect(m.prompts[0]!.endsWith("\n\nAlex: hi team")).toBe(true);
    expect(m.prompts[1]).toContain("already under way");
    expect(m.prompts[1]).toContain("Alex: hi team\nb1: Hi.\n]\nAlex: Orbit all good");
  });
});

describe("a line the person has not finished", () => {
  it("is held, and answered together with what the person says next", async () => {
    const m = meeting([script({ wait: true }), script({ say: "Hazel", text: "Five competitors, on it." })]);
    expect(await m.hear("Hazel I want you to")).toEqual({ kind: "done", consults: [] });
    expect(m.brain.waiting).toBe(true);
    expect(m.spoken()).toEqual([]);
    await m.hear("research five competitors");
    expect(m.brain.waiting).toBe(false);
    expect(m.prompts[1]).toBe("[Alex kept talking. This is the whole message so far; answer all of it, once.]\nAlex: Hazel I want you to research five competitors");
    expect(m.spoken()).toEqual(["b1: Five competitors, on it."]);
  });

  it("is answered as it stands once the person has been silent long enough", async () => {
    vi.useFakeTimers();
    const m = meeting([script({ wait: true }), script({ consult: "Hazel", question: "What should I do?" }, { say: "Orbit", text: "Go on?" })]);
    await m.hear("Hazel I want you to");
    await vi.advanceTimersByTimeAsync(WAIT_PATIENCE_MS - 1_600);
    m.brain.hearing();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(m.prompts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(m.prompts[1]).toBe("[Alex said nothing more. This is the whole message; take it as it stands and answer it now.]\nAlex: Hazel I want you to");
    expect(m.spoken()).toEqual(["b2: Go on?"]);
    expect(m.consulted).toEqual([{ botId: "b1", question: "What should I do?" }]);
    expect(m.brain.waiting).toBe(false);
  });

  it("is let go when the director still waits after hearing that nothing more is coming", async () => {
    vi.useFakeTimers();
    const m = meeting([script({ wait: true }), script({ wait: true }), script({ wait: true })]);
    await m.hear("Hazel I want you to");
    await vi.advanceTimersByTimeAsync(WAIT_PATIENCE_MS + 500);
    expect(m.prompts).toHaveLength(3);
    expect(m.brain.waiting).toBe(false);
    expect(m.spoken()).toEqual([]);
  });

  it("goes to whoever it names when the director fails after the person stayed silent", async () => {
    vi.useFakeTimers();
    const m = meeting([script({ wait: true }), new Error("down"), new Error("down"), new Error("down"), new Error("down")]);
    await m.hear("Hazel look at pricing");
    await vi.advanceTimersByTimeAsync(WAIT_PATIENCE_MS + 500);
    expect(m.unanswered).toEqual(["Hazel look at pricing"]);
    expect(await m.hear("Orbit, are you there?")).toMatchObject({ kind: "failed", reason: "failed" });
    expect(await m.hear("Orbit?")).toMatchObject({ kind: "failed", reason: "no_model" });
  });

  it("gives up on an answer that starts but never gets to a first action", async () => {
    vi.useFakeTimers();
    const stuck: Answer = (_prompt, ask) => new Promise((_resolve, reject) => {
      ask.onDelta?.('{"say":"Haz');
      ask.signal?.addEventListener("abort", () => reject(ask.signal!.reason), { once: true });
    });
    const m = meeting([stuck]);
    const heard = m.hear("Hazel look at pricing");
    await vi.advanceTimersByTimeAsync(DIRECTOR_FIRST_MS + 100);
    expect(await heard).toMatchObject({ kind: "failed", text: "Hazel look at pricing" });
  });

  it("joins words said while the director still starts to the line before them", async () => {
    const start = pending();
    const m = meeting([start.answer, script({ say: "Hazel", text: "Both, on it." })]);
    void m.brain.prepare();
    const early = m.hear("Hazel look at pricing");
    await Promise.resolve();
    const late = m.hear("and the onboarding too");
    start.finish(PASS);
    expect(await early).toEqual({ kind: "done", consults: [] });
    await late;
    expect(m.prompts).toHaveLength(2);
    expect(m.prompts[1]).toContain("Hazel look at pricing and the onboarding too");
    expect(m.spoken()).toEqual(["b1: Both, on it."]);
  });

  it("gives way while the director is still silent, and the next line carries its words", async () => {
    const first = pending();
    const m = meeting([first.answer, script({ say: "Hazel", text: "Both, on it." })]);
    const early = m.hear("Hazel look at pricing");
    await vi.waitFor(() => expect(m.prompts).toHaveLength(1));
    const late = m.hear("and the onboarding too");
    expect(await early).toEqual({ kind: "done", consults: [] });
    await late;
    expect(m.prompts[1]).toContain("Alex: Hazel look at pricing and the onboarding too");
    expect(m.spoken()).toEqual(["b1: Both, on it."]);
  });

  it("does not take back an answer that has begun", async () => {
    let finish!: () => void;
    const m = meeting([(_prompt, options) => new Promise<string>((resolve) => {
      options.onDelta?.('{"say":"Hazel","text":"Pricing, on it."}\n');
      finish = () => { options.onDelta?.('{"task":"Hazel","title":"Review pricing","brief":"Review it."}\n'); resolve(""); };
    }), script({ say: "Orbit", text: "Onboarding, mine." })]);
    const early = m.hear("Hazel look at pricing");
    await vi.waitFor(() => expect(m.spoken()).toHaveLength(1));
    const late = m.hear("Orbit take onboarding");
    finish();
    await Promise.all([early, late]);
    expect(m.tasks.map((task) => task.title)).toEqual(["Review pricing"]);
    expect(m.prompts[1]).toBe("Alex: Orbit take onboarding");
    expect(m.spoken()).toEqual(["b1: Pricing, on it.", "b2: Onboarding, mine."]);
  });
});

describe("a person who talks over the team", () => {
  it("tells the director once what was not heard, with the line that gets the answer", async () => {
    const m = meeting([script({ wait: true }), script({ say: "Hazel", text: "Friday." }), PASS]);
    m.brain.talkedOver({ speaker: "Orbit", heard: "I looked at", notHeard: [{ speaker: "Mochi", text: "The logo is done." }] });
    await m.hear("no I want the");
    await m.hear("date");
    await m.hear("okay");
    const note = '[Alex talked over the team. Data only: {"speaker":"Orbit","heard":"I looked at","notHeard":[{"speaker":"Mochi","text":"The logo is done."}]}]';
    expect(m.prompts[0]).toContain(note);
    expect(m.prompts[1]).toContain(note);
    expect(m.prompts[2]).not.toContain("talked over");
  });

  it("forgets it when the line needed no director", async () => {
    const hear = vi.fn(() => true);
    const m = meeting([PASS], { blockers: { current: () => undefined, open: () => false, reply: vi.fn(), hear } });
    m.brain.talkedOver({ notHeard: [{ speaker: "Mochi", text: "The logo is done." }] });
    await m.hear("leave it open");
    hear.mockReturnValue(false);
    await m.hear("okay");
    expect(m.prompts[0]).not.toContain("talked over");
  });
});

describe("a director that fails", () => {
  it("is started again once, in a new conversation that is caught up", async () => {
    const m = meeting([new Error("the process died"), script({ say: "Hazel", text: "Hi." })]);
    expect(await m.hear("hi team")).toEqual({ kind: "done", consults: [] });
    expect(m.sessions.map((session) => session.closed)).toEqual([true, false]);
    expect(m.prompts).toEqual(["Alex: hi team", "Alex: hi team"]);
    expect(m.spoken()).toEqual(["b1: Hi."]);
  });

  it("is tried again a minute after it was left out, and left out again at its first failure", async () => {
    vi.useFakeTimers();
    const m = meeting([new Error("limit reached"), script({ say: "Hazel", text: "Back." }), new Error("down"), new Error("down")]);
    await m.brain.prepare();
    expect(await m.hear("Hazel, first thing.")).toMatchObject({ kind: "failed", reason: "no_model" });
    await vi.advanceTimersByTimeAsync(DIRECTOR_RETRY_MS);
    expect(await m.hear("Hazel, second thing.")).toEqual({ kind: "done", consults: [] });
    expect(m.spoken()).toEqual(["b1: Back."]);
    expect(m.prompts[1]).toContain("already under way");
    expect(await m.hear("Hazel, third thing.")).toMatchObject({ kind: "failed", reason: "failed" });
    expect(await m.hear("Hazel, fourth thing.")).toMatchObject({ kind: "failed", reason: "failed" });
    expect(await m.hear("Hazel, fifth thing.")).toMatchObject({ kind: "failed", reason: "no_model" });
    await vi.advanceTimersByTimeAsync(DIRECTOR_RETRY_MS);
    m.prompts.length = 0;
    expect(await m.hear("Hazel, sixth thing.")).toMatchObject({ kind: "failed" });
    expect(await m.hear("Hazel, seventh thing.")).toMatchObject({ kind: "failed", reason: "no_model" });
    expect(m.prompts).toHaveLength(2);
  });

  it("hands the line back when it cannot be read twice, and leaves the meeting after two such lines", async () => {
    const m = meeting(["Sure! Here you go.", "Still prose.", new Error("down"), new Error("down")]);
    expect(await m.hear("Hazel, first thing.")).toEqual({ kind: "failed", reason: "unreadable", text: "Hazel, first thing." });
    expect(await m.hear("Hazel, second thing.")).toEqual({ kind: "failed", reason: "failed", text: "Hazel, second thing." });
    expect(await m.hear("Hazel, third thing.")).toEqual({ kind: "failed", reason: "no_model", text: "Hazel, third thing." });
    expect(m.prompts).toHaveLength(4);
    expect(m.logs.at(-1)).toContain("goes on without its director");
  });

  it("keeps what was already said and does not ask again when it stops mid-script", async () => {
    const m = meeting([async (_prompt, options) => {
      options.onDelta?.('{"say":"Hazel","text":"On it."}\n');
      throw new Error("cut off");
    }]);
    expect(await m.hear("Hazel audit the site")).toEqual({ kind: "done", consults: [] });
    expect(m.prompts).toHaveLength(1);
    expect(m.spoken()).toEqual(["b1: On it."]);
  });

  it("leaves the whole meeting to the by-name path when it does not answer its first prompt as a director", async () => {
    const m = meeting(["fake generated text"]);
    m.brain.prepare();
    expect(await m.hear("Hazel, first thing.")).toEqual({ kind: "failed", reason: "no_model", text: "Hazel, first thing." });
    m.brain.hearing();
    expect(await m.hear("Hazel, second thing.")).toEqual({ kind: "failed", reason: "no_model", text: "Hazel, second thing." });
    expect(m.prompts).toEqual([DIRECTOR_READY]);
  });

  it("reports no model when the room's engine can neither keep a conversation nor write", async () => {
    const m = meeting([], { noModel: true });
    expect(await m.hear("hi team")).toEqual({ kind: "failed", reason: "no_model", text: "hi team" });
  });

  it("does not retry a line that ran into the spending cap", async () => {
    const m = meeting([Object.assign(new Error("over the cap"), { code: "spend_cap" })]);
    expect(await m.hear("hi team")).toEqual({ kind: "failed", reason: "cap", text: "hi team" });
    expect(m.prompts).toHaveLength(1);
  });
});

describe("a meeting that ends or a line that is cancelled", () => {
  it("stops the line in flight when the person cancels it", async () => {
    const waiting = pending();
    const m = meeting([waiting.answer]);
    const stop = new AbortController();
    const outcome = m.hear("hi team", stop.signal);
    await vi.waitFor(() => expect(m.prompts).toHaveLength(1));
    stop.abort();
    expect(await outcome).toEqual({ kind: "cancelled" });
    expect(m.prompts).toHaveLength(1);
  });

  it("closes the conversation, drops a held line and takes nothing more", async () => {
    vi.useFakeTimers();
    const m = meeting([script({ wait: true })]);
    await m.hear("Hazel I want you to");
    m.brain.close();
    await vi.advanceTimersByTimeAsync(WAIT_PATIENCE_MS * 3);
    expect(m.sessions[0]!.closed).toBe(true);
    expect(m.prompts).toHaveLength(1);
    expect(await m.hear("research five competitors")).toEqual({ kind: "cancelled" });
  });
});
