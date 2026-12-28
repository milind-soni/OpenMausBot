import { describe, expect, it, vi } from "vitest";
import { createMeetingBrain } from "./meeting-brain.ts";
import type { MeetingBlockersView } from "../shared/wire.ts";
import { createMeetingBlockers } from "./meeting-blockers.ts";
import { MEETING_LIMITS, type BlockerRound, type MeetingRecord } from "./room-meetings.ts";
import type { Message } from "./store.ts";

function fixture(earlier: BlockerRound["entries"] = []) {
  const seats = ["Rocket", "Tango", "Pepper"].map(name => ({ id: name, name }));
  const meeting: MeetingRecord = {
    id: "m", groupId: "room", threadId: "call", title: "Meeting", startKey: "start", starter: { actor: "owner", client: "window" },
    startedAt: 1, lastBeatAt: 1, state: "open", spokenLines: 1, items: [], wrote: {},
  };
  const cards = new Map<string, Message>(seats.map(({ id }) => [id, {
    id, role: "bot", at: 1, kind: "options",
    card: { requestId: "req-" + id, title: "Question", subtitle: "Which for " + id + "?", requestType: "question", options: ["A: Today", "B: Tomorrow"] },
  }]));
  const said: Array<{ by: string; text: string; view?: MeetingBlockersView }> = [];
  const work = new Map<string, string>();
  /** More of Pepper's questions, from earlier meetings. */
  const olderCards = new Map<string, Message>();
  /** Threads with a request that is not a question, such as a permission. */
  const approvals = new Set<string>();
  const blockers = createMeetingBlockers({
    seats: () => seats,
    sources: () => ({
      cards: () => [...[...cards.keys()].map(id => [id, id]), ...[...approvals].map(id => [id, "approval"])]
        .map(([threadId, messageId]) => ({ threadId: threadId!, messageId: messageId!, botId: threadId!, copyOf: null })),
      work: () => [...work.keys()].map(id => ({ botId: id, threadId: id })), owner: id => id, reads: () => true, redact: text => text,
      messages: id => cards.has(id) ? [cards.get(id)!, ...(id === "Pepper" ? olderCards.values() : [])] : work.has(id) ? [
        { id: "job-" + id, at: 1, role: "user", kind: "text", text: "Brief" },
        { id: "reply-" + id, at: 2, role: "bot", kind: "text", text: work.get(id), turnTerminal: true, turnSucceeded: true },
      ] : [],
    }),
    save: (_, round) => { meeting.blockers = round; },
    say: (_, by, text, view) => { said.push({ by, text, view }); },
    click: () => {},
    earlier: () => earlier,
  });
  const hear = (line: string) => blockers.hear(meeting, line);
  const view = () => said.findLast(line => line.view)!.view!;
  return { hear, view, cards, olderCards, approvals, meeting, said, blockers, seats, work };
}

const spoken = "Okay just leave this open right now I will come back to this later but rocket and tango do you guys have any blocker";
const askBoth = { blockers: ["Rocket", "Tango"] };
const defer = { choice: "later", also: [askBoth] };
const script = (...actions: unknown[]) => actions.map(action => JSON.stringify(action)).join("\n");

function call(earlier?: BlockerRound["entries"], full = false) {
  const f = fixture(earlier);
  const review = f.blockers.forDirector(() => f.meeting);
  const tasks: { botId: string; title: string; brief: string }[] = [];
  const answers: string[] = [];
  const ask = vi.fn(async (_prompt: string) => answers.shift() ?? '{"pass":true}');
  const brain = createMeetingBrain({
    blockers: review, open: () => ({ ask, close() {}, closed: false }),
    room: () => ({ person: "Alex", members: f.seats, canReviewBlockers: true }), tasks: () => tasks, lines: () => [],
    take: (botId, title, brief) => { if (!full) tasks.push({ botId, title, brief }); return !full; },
    say: (by, text) => { f.said.push({ by, text }); return String(f.said.length); },
    drop: () => false, consult: () => {}, limits: { title: 80, brief: 600 },
  });
  let n = 0;
  const speak = (words: string, ...scripts: string[]) => {
    answers.push(...scripts);
    return brain.hear(String(++n), words, new AbortController().signal);
  };
  const begin = (all = false) => {
    if (all) f.seats.unshift(f.seats.pop()!);
    review.open(all ? undefined : "Pepper");
    expect(review.current()?.botId).toBe("Pepper");
    f.said.length = 0;
  };
  return { ...f, begin, review, speak, ask, speakers: () => f.said.map(s => s.by), tasks };
}

describe("a decision and a separate request in one spoken turn", () => {
  it("defers Pepper and lets each named teammate respond even when neither needs a decision", async () => {
    const c = call();
    c.cards.delete("Rocket");
    c.cards.delete("Tango");
    c.begin();
    await c.speak(spoken, script(defer));
    expect(c.speakers()).toEqual(["Pepper", "Rocket", "Tango"]);
    expect(c.said[1]!.text).not.toBe(c.said[2]!.text);
    expect(c.said[0]?.view?.continuing).toBe(true);
    expect(c.meeting.blockers?.entries).toMatchObject([{ botId: "Pepper", answer: null }]);
    expect(c.review.current()).toBeUndefined();
    expect(c.tasks).toEqual([]);
    expect(c.ask).toHaveBeenCalledTimes(1);
    c.said.length = 0;
    await c.speak("Pepper, any blockers?", script({ blockers: "Pepper", left: { Pepper: "Just the date you parked." } }));
    expect(c.said).toMatchObject([{ by: "Pepper", text: "Just the date you parked.", view: { current: null, continuing: true } }]);
    expect(c.review.current()).toBeUndefined();
  });

  it.each([false, true])("asks one question at a time, ignoring stale clicks and duplicate actions (queued: %s)", async queued => {
    const c = call();
    c.begin(queued);
    const old = c.review.current()!.token;
    await c.speak(spoken, script(defer, { choice: 2 }, askBoth, { task: "Rocket", title: "Unexpected" }));
    expect(c.speakers()).toEqual(["Pepper", "Rocket"]);
    expect(c.review.current()?.botId).toBe("Rocket");
    expect(JSON.stringify(c.said)).not.toContain("Which for Tango");
    expect(c.blockers.act(c.meeting, old, { pick: 2 }, true)?.status).toBe(409);
    expect(c.blockers.act(c.meeting, c.review.current()!.token, { pick: 1 }, true)).toBeNull();
    expect(c.review.current()?.botId).toBe("Tango");
    await c.speak("the second one");
    expect(c.review.current()).toBeUndefined();
    expect(c.meeting.blockers?.entries.map(e => [e.botId, e.answer])).toEqual([["Pepper", null], ["Rocket", "A: Today"], ["Tango", "B: Tomorrow"]]);
    expect(c.tasks).toEqual([]);
  });

  it("checks just the named teammates’ written replies after the decision changes the token", async () => {
    const c = call();
    c.begin();
    const question = "What date should we ship?";
    c.cards.delete("Tango");
    c.cards.delete("Rocket");
    c.work.set("Tango", question);
    c.work.set("Rocket", "All done.");
    c.seats.push({ id: "Orbit", name: "Orbit" });
    c.work.set("Orbit", "Do not send this private text");
    await c.speak("Option B please. Rocket and Tango, are you waiting on me?",
      script({ choice: 2, part: "Option B please", also: [askBoth] }),
      script({ reviews: [{ id: 1, none: true }, { id: 2, question, choices: [] }] }));
    expect(c.speakers()).toEqual(["Pepper", "Rocket", "Tango"]);
    expect(c.review.current()).toMatchObject({ botId: "Tango", question });
    expect(c.meeting.blockers?.entries[0]?.answer).toBe("B: Tomorrow");
    expect(c.ask.mock.calls[1]?.[0]).toContain(question);
    expect(c.ask.mock.calls[1]?.[0]).not.toContain("private text");
  });

  it("keeps two new assignments out of a custom answer, before asking the next question", async () => {
    const c = call();
    c.begin(true);
    const part = "Pepper, send the comparison instead";
    const also = [
      { say: "Rocket", text: "I’ll audit the code." }, { task: "Rocket", title: "Audit code", brief: "Audit the code." },
      { say: "Tango", text: "I’ll draft the release notes." }, { task: "Tango", title: "Release notes", brief: "Draft release notes." },
    ];
    await c.speak(part + " and Rocket audit the code and Tango draft release notes",
      script({ resolve: "current", as: "alternative", text: "I’ll send it.", part, also }));
    expect(c.meeting.blockers?.entries[0]?.answer).toBe(part);
    expect(c.speakers()).toEqual(["Pepper", "Rocket", "Tango", "Rocket"]);
    expect(c.tasks.map(t => [t.botId, t.title])).toEqual([["Rocket", "Audit code"], ["Tango", "Release notes"]]);
    expect(c.review.current()?.botId).toBe("Rocket");
  });

  it("separates a free answer from a request for two teammates’ own updates", async () => {
    const c = call();
    c.cards.get("Pepper")!.card!.options = [];
    c.begin();
    const part = "My answer is Friday";
    const out = await c.speak(part + " and Rocket and Tango give me your progress",
      script({ choice: "answer", part, also: [{ consult: "Rocket", question: "Your progress?" }, { consult: "Tango", question: "Your progress?" }] }));
    expect(out).toMatchObject({ kind: "done", consults: [{ botId: "Rocket" }, { botId: "Tango" }] });
    expect(c.meeting.blockers?.entries[0]?.answer).toBe("Friday");
  });

  it("acknowledges each accepted assignment once even when the model omits or repeats a line", async () => {
    const c = call();
    c.begin();
    const part = "Use option B";
    const task = { task: "Tango", title: "Release notes", brief: "Draft notes." };
    const also = [
      { task: "Rocket", title: "Repository audit", brief: "Audit the repository." },
      { say: "Tango", text: "I'll draft the notes." }, task, { say: "Tango", text: "I'll do the notes." }, task,
    ];
    await c.speak(part + " and Rocket audit the repository and Tango draft notes", script({ choice: 2, part, also }));
    expect(c.tasks.map(t => t.botId)).toEqual(["Rocket", "Tango"]);
    expect(c.speakers()).toEqual(["Pepper", "Rocket", "Tango"]);
    expect(c.said[1]?.text).toContain("Repository audit");
  });

  it("does not promise work that the meeting could not accept", async () => {
    const c = call();
    c.begin();
    c.tasks.push({ botId: "Rocket", title: "Audit", brief: "Check the repo." });
    const part = "Use option B";
    await c.speak(part + " and Rocket audit the repo", script({ choice: 2, part, also: [
      { say: "Rocket", text: "I'll take it again." }, { task: "Rocket", title: "Audit" },
    ] }));
    expect(c.speakers()).toEqual(["Pepper"]);
    expect(c.tasks).toHaveLength(1);
  });

  it("says so when the meeting can hold no more work, instead of the promise made with it", async () => {
    const c = call(undefined, true);
    c.begin();
    const part = "Use option B";
    await c.speak(part + " and Rocket audit the repo", script({ choice: 2, part, also: [
      { say: "Rocket", text: "I'll audit it." }, { task: "Rocket", title: "Audit" },
    ] }));
    expect(c.speakers()).toEqual(["Pepper", "Rocket"]);
    expect(c.said[1]?.text).toContain("couldn’t take on “Audit”");
  });

  it("goes to the teammate asked about when the question being asked no longer stands", () => {
    const f = fixture();
    f.hear("Any blockers?");
    expect(f.view().current?.botId).toBe("Rocket");
    f.cards.delete("Rocket");
    f.said.length = 0;
    expect(f.hear("Pepper, any blockers?")).toBe(true);
    expect(f.said.map(line => line.by)).toEqual(["Pepper"]);
    expect(f.view().current).toMatchObject({ botId: "Pepper", nextBotId: "Tango" });
  });

  it("still points to a new approval in the chat of a question already answered", () => {
    const f = fixture();
    f.hear("Pepper, any blockers?");
    f.hear("option B");
    f.approvals.add("Pepper");
    f.hear("Pepper, any blockers?");
    expect(f.said.at(-1)).toMatchObject({ by: "Pepper", text: "I need you to review something in my chat." });
  });

  it("distinguishes a question about a choice from punctuation on the follow-up", async () => {
    const c = call();
    c.begin();
    await c.speak("Option B? Rocket and Tango, any blockers?", script({ choice: 2, part: "Option B", also: [askBoth] }));
    expect(c.review.current()?.botId).toBe("Pepper");
    expect(c.meeting.blockers?.entries[0]?.answer).toBeUndefined();
    expect(c.speakers()).toEqual(["Pepper"]);
  });

  it("never mistakes someone with a private approval for someone with nothing pending", async () => {
    const c = call();
    c.begin();
    c.cards.delete("Tango");
    c.cards.get("Rocket")!.card!.requestType = "permission";
    await c.speak(spoken, script(defer));
    expect(c.speakers()).toEqual(["Pepper", "Rocket", "Tango"]);
    expect(c.said[1]?.text).toContain("chat");
    expect(c.said[1]?.text).not.toContain("Which for");
    expect(c.said[1]?.text).not.toContain("Rocket");
    expect(c.review.current()).toBeUndefined();
  });

  it("keeps punctuation on the second question from vetoing a deferral", async () => {
    const c = call();
    c.begin();
    await c.speak(spoken + "?", script(defer));
    expect(c.review.current()?.botId).toBe("Rocket");
    expect(c.meeting.blockers?.entries[0]?.answer).toBeNull();
  });

  it("handles adjacent streamed checks for the named teammates after an explicit deferral", async () => {
    const c = call();
    c.begin();
    c.cards.delete("Rocket");
    c.cards.delete("Tango");
    await c.speak(spoken, script({ choice: "later" }, { blockers: "Rocket" }, { blockers: "Tango" }));
    expect(c.speakers()).toEqual(["Pepper", "Rocket", "Tango"]);
    expect(c.meeting.blockers?.entries[0]?.answer).toBeNull();
  });

  it.each(["Pepper A, Rocket B", "Pepper take A and Rocket take B", "A for Pepper and B for Rocket"])("asks locally for clarification on crossed shortcuts (%s)", async text => {
    const c = call();
    c.begin();
    await c.speak(text, script({ choice: 1 }));
    expect(c.ask).not.toHaveBeenCalled();
    expect(c.review.current()?.botId).toBe("Pepper");
    expect(c.meeting.blockers?.entries[0]?.answer).toBeUndefined();
  });

  it("checks only the requested subset on an ordinary group check", async () => {
    const c = call();
    c.cards.delete("Rocket");
    c.cards.delete("Tango");
    await c.speak("Rocket and Tango are you blocked", script(askBoth));
    expect(c.speakers()).toEqual(["Rocket", "Tango"]);
    expect(c.review.current()).toBeUndefined();
    await c.speak("Any blockers?");
    expect(c.review.current()?.botId).toBe("Pepper");
  });

  it("does not treat a clear teammate as the spokesperson for someone still being checked", async () => {
    const c = call();
    c.begin();
    c.cards.delete("Rocket");
    c.cards.delete("Tango");
    c.work.set("Tango", "How should we proceed?");
    await c.speak(spoken, script(defer), "invalid", "invalid");
    expect(c.speakers()).toEqual(["Pepper", "Rocket", "Tango"]);
    expect(c.said.at(-1)?.text).toContain("couldn’t confirm");
    expect(c.said.at(-1)?.text).not.toContain("no open questions");
  });

  it.each(["invalid quote", "fixed", "changed", "negated", "ambiguous", "wrong owner"])("prevents the decision and follow-up work when unsafe (%s)", async mode => {
    const c = call();
    if (mode === "fixed") c.cards.get("Pepper")!.card!.fixedOptions = true;
    c.begin();
    if (mode === "changed") c.cards.get("Pepper")!.card!.options.reverse();
    const part = mode === "negated" ? "Don't choose A" : mode === "ambiguous" ? "Maybe A or B" : "Compare both instead";
    const request = mode === "negated" || mode === "ambiguous" ? { choice: 1 } : { resolve: "current", as: "alternative", text: "I'll compare both." };
    await c.speak(part + " and Rocket research caching", script({
      ...request, part: mode === "invalid quote" ? "I approve" : part,
      also: [{ task: mode === "wrong owner" ? "Pepper" : "Rocket", title: "Caching", brief: "Research caching" }],
    }));
    expect(c.tasks).toEqual([]);
    expect(c.meeting.blockers?.entries.some(entry => entry.answer)).toBe(false);
    expect(c.speakers()).not.toContain("Rocket");
  });

  it("handles an explicit handoff even when the first speaker is addressed by name", async () => {
    const c = call();
    c.begin();
    const part = "Pepper option B";
    await c.speak(part + " and Rocket and Tango any blockers?", script({ choice: 2, part, also: [askBoth] }));
    expect(c.speakers()).toEqual(["Pepper", "Rocket"]);
    expect(c.meeting.blockers?.entries[0]?.answer).toBe("B: Tomorrow");
  });
});

describe("one decision at a time", () => {
  it("follows the director’s interpretation of an alternative and keeps later clarification with its owner", () => {
    const { hear, view, cards, said, meeting, blockers } = fixture();
    cards.delete("Rocket");
    const card = cards.get("Tango")!.card!;
    card.subtitle = "Which project should I prototype first?";
    card.options = ["A) Workflow orchestrator", "B) Browser-agent toolkit", "C) Document and data pipeline tool", "D) Voice and meeting-notes automation"];
    hear("Any blockers?");
    const words = "Okay don't prototype anyone of them just tell me the information about each one of them";
    expect(hear(words)).toBe(false);
    const original = view().token;
    expect(view().current?.allowsCustom).toBe(true);
    const redirect = { resolve: "current", as: "alternative", words, text: "I'll just describe the projects." } as const;
    expect(blockers.act(meeting, original, redirect)).toBeNull();
    expect(view().current?.botId).toBe("Pepper");
    expect(view().results).toMatchObject([{ botId: "Tango", answer: words }]);
    expect(blockers.act(meeting, original, redirect)?.status).toBe(409);
    const detail = "So you can just give me the details and text in your chat and yeah that's it";
    const previous = view();
    const more = { resolve: "previous", as: "add", words: detail, text: "I'll put it in my chat." } as const;
    expect(blockers.act(meeting, previous.token, more)).toBeNull();
    expect(view().current).toEqual(previous.current);
    expect(view().results[0]?.answer).toEqual(words + "\n" + detail);
    expect(said.at(-1)).toMatchObject({ by: "Tango", text: more.text });
    expect(hear("Are there any more blockers guys")).toBe(true);
    expect(view().current?.botId).toBe("Pepper");
    expect(said.filter(line => line.text.includes(card.subtitle))).toHaveLength(1);
    expect(hear("go back to Tango")).toBe(true);
    expect(view().current?.choices).toEqual(card.options);
    expect(hear("B")).toBe(true);
    expect(view().results).toMatchObject([{ botId: "Tango", answer: card.options[1] }]);
    expect(view().current?.botId).toBe("Pepper");
  });

  it("keeps a withdrawal distinct from a deferral and lets the person change their mind", () => {
    const { hear, view, cards, meeting, blockers } = fixture();
    cards.delete("Pepper");
    hear("Any blockers?");
    const words = "We lost this contract. That decision no longer matters.";
    expect(blockers.act(meeting, view().token, { resolve: "current", as: "withdraw", words, text: "I'll close it." })).toBeNull();
    expect(meeting.blockers?.entries[0]).toMatchObject({ withdrawn: true, answer: words });
    expect(view().results[0]).toMatchObject({ withdrawn: true, answer: words });
    expect(blockers.act(meeting, view().token, { review: 1 }, true)).toBeNull();
    hear("option A");
    expect(meeting.blockers?.entries[0]?.withdrawn).toBeFalsy();
    expect(view().current?.botId).toBe("Tango");
  });

  it("can add a condition after the final question without reopening the review", () => {
    const { hear, view, meeting, blockers } = fixture();
    hear("Rocket, any blockers?");
    hear("B");
    expect(view().current).toBeNull();
    const more = { resolve: "previous", as: "add", words: "Only if the weather clears.", text: "I'll check the weather first." } as const;
    expect(blockers.act(meeting, view().token, more)).toBeNull();
    expect(view().results).toMatchObject([{ answer: "B: Tomorrow\nOnly if the weather clears." }]);
    expect(view().current).toBeNull();
  });

  it("gives conversational corrections to the director without reopening the previous question", () => {
    const { hear, view, meeting, blockers } = fixture();
    const director = blockers.forDirector(() => meeting);
    hear("Any blockers?");
    const first = view();
    expect(director.hear("I meant that we should do a comparison in writing")).toBe(false);
    expect(view()).toEqual(first);
    hear("B");
    const second = view();
    expect(director.hear("Actually, I meant that this can be cancelled entirely")).toBe(false);
    expect(director.hear("Change Rocket to a weekly briefing instead")).toBe(false);
    expect(view()).toEqual(second);
    expect(director.previous?.()).toMatchObject({ botId: "Rocket", answer: "B: Tomorrow" });
    expect(director.hear("Change Rocket to A")).toBe(true);
    expect(view().results[0]?.answer).toBe("A: Today");
  });

  it("lets the director interpret a change of plan on a question without choices", () => {
    const { hear, view, meeting, blockers, cards } = fixture();
    cards.get("Rocket")!.card!.options = [];
    hear("Any blockers?");
    const token = view().token;
    expect(blockers.forDirector(() => meeting).hear("My answer is don't launch yet, do the usability study")).toBe(false);
    expect(view().token).toBe(token);
  });

  it.each(["fixed", "custom false"])("keeps %s provider questions limited to the offered options", mode => {
    const { hear, view, cards, meeting, blockers } = fixture();
    const card = cards.get("Rocket")!.card!;
    if (mode === "fixed") card.fixedOptions = true;
    else card.questionRequest = { version: 1, questions: [{ question: card.subtitle, multiSelect: false, options: card.options.map(label => ({ label })), custom: false }] };
    hear("Any blockers?");
    expect(view().current?.allowsCustom).toBeFalsy();
    const token = view().token;
    expect(blockers.act(meeting, token, { answer: "Next Wednesday" })?.status).toBe(409);
    expect(blockers.act(meeting, token, { resolve: "current", as: "alternative", words: "Another day", text: "That's fine." })?.status).toBe(409);
    expect(blockers.act(meeting, token, { resolve: "current", as: "withdraw", words: "Cancel it.", text: "Done." })?.status).toBe(409);
    hear("My answer is next Wednesday");
    hear("Send a comparison instead");
    expect(view().token).toBe(token);
    expect(view().results).toEqual([]);
    hear("B");
    expect(view().results).toMatchObject([{ answer: "B: Tomorrow" }]);
  });

  it("refuses a custom answer if the source switches to fixed choices after the question was asked", () => {
    const { hear, view, cards, meeting, blockers } = fixture();
    hear("Any blockers?");
    const token = view().token;
    cards.get("Rocket")!.card!.fixedOptions = true;
    expect(blockers.act(meeting, token, { answer: "Another day" })?.status).toBe(409);
    expect(view().current?.botId).toBe("Tango");
    expect(view().results).toEqual([]);
  });

  it("accepts a named correction after another speaker takes the floor and resumes the right question", () => {
    const { hear, view } = fixture();
    hear("any blockers?");
    hear("A");
    expect(hear("Actually, make that B for Rocket")).toBe(true);
    expect(view().current?.botId).toBe("Tango");
    expect(view().results).toMatchObject([{ botId: "Rocket", answer: "B: Tomorrow" }]);
    expect(hear("Tango, go with the first option")).toBe(true);
    expect(view().current?.botId).toBe("Pepper");
    expect(hear("For Rocket, use option A instead")).toBe(true);
    expect(view().current?.botId).toBe("Pepper");
    expect(view().results.map(r => r.answer)).toEqual(["A: Today", "A: Today"]);
  });

  it("does not turn an ambiguous correction, a future owner's name, or crossed answers into the current bot's choice", () => {
    const { hear, view } = fixture();
    hear("Any blockers?");
    for (const line of ["Pepper, pick A", "B for Tango", "Rocket take A and Tango take B", "make that B for someone else", "Rocket A, Tango B", "A for Rocket and B for Tango"]) {
      expect(hear(line)).toBe(true);
      expect(view().current?.botId).toBe("Rocket");
      expect(view().results).toHaveLength(0);
    }
    hear("A");
    hear("actually, make that B");
    expect(view().results[0]?.answer).toBe("B: Tomorrow");
    expect(view().current?.botId).toBe("Tango");
  });

  it("takes a pause without a response, and repeats a question without advancing it", () => {
    const { hear, view, said } = fixture();
    hear("Any blockers?");
    const token = view().token;
    for (const line of ["one second", "Wait a moment", "hold on", "let me finish", "give me a second please", "hmm", "give me ten seconds", "hold on a sec", "let me think about that", "Can you give me a moment?", "Let me check", "I'm not ready yet"]) {
      expect(hear(line)).toBe(true);
      expect(view().token).toBe(token);
      expect(said).toHaveLength(1);
    }
    expect(hear("Can you repeat the choices?")).toBe(true);
    expect(said).toHaveLength(2);
    expect(view().current?.botId).toBe("Rocket");
    expect(view().results).toHaveLength(0);
    hear("B");
    expect(view().current?.botId).toBe("Tango");
  });

  it("keeps later questions private, reads each shortcut, and waits through silence or a follow-up", () => {
    const { hear, view, said } = fixture();
    expect(hear("Are there any brokers?")).toBe(true);
    expect(said).toHaveLength(1);
    expect(said[0]?.text).toContain("B. Tomorrow");
    expect(JSON.stringify(said)).not.toContain("Which for Tango");
    expect(hear("")).toBe(false);
    expect(hear("what do you recommend?")).toBe(false);
    expect(view().current?.botId).toBe("Rocket");
    hear("skip the rest");
    expect(view().current).toBeNull();
    expect(view().results).toEqual([expect.objectContaining({ botId: "Rocket", answer: null })]);
    expect(JSON.stringify(said)).not.toContain("Which for Pepper");
    hear("Any blockers?");
    expect(view().current?.botId).toBe("Tango");
    hear("A");
    expect(view().current?.botId).toBe("Pepper");
    expect(said.filter(line => line.text.includes("Which for Rocket"))).toHaveLength(1);
  });

  it("holds unclear choices without selecting an alternative, and accepts an explicit free answer", () => {
    const { hear, cards, view, said } = fixture();
    cards.get("Tango")!.card!.options = [];
    hear("Any blockers?");
    expect(hear("yes")).toBe(true);
    expect(view().current?.botId).toBe("Rocket");
    expect(said.at(-1)?.text).toContain("choice");
    hear("B");
    expect(view().current?.botId).toBe("Tango");
    for (const line of ["my answer is… um", "My answer is Friday?", "my answer is I need to check"]) {
      hear(line);
      expect(view().current?.botId).toBe("Tango");
      expect(view().results).toHaveLength(1);
    }
    expect(hear("my answer is the European launch")).toBe(true);
    expect(view().results.at(-1)?.answer).toBe("the European launch");
    expect(view().current?.botId).toBe("Pepper");
  });

  it.each(["yes", "no"])("records an explicit %s on a free question, not incidental agreement or a question", answer => {
    const { hear, view, cards } = fixture();
    cards.get("Rocket")!.card!.options = [];
    hear("Any blockers?");
    expect(hear(answer)).toBe(false);
    hear("my answer is " + answer + "?");
    expect(view().current?.botId).toBe("Rocket");
    expect(view().results).toHaveLength(0);
    expect(hear("My answer is, " + answer + ".")).toBe(true);
    expect(view().results).toMatchObject([{ botId: "Rocket", answer }]);
    expect(view().current?.botId).toBe("Tango");
  });

  it("ties a voice correction to the previous decision and resumes the unanswered one", () => {
    const { hear, view } = fixture();
    hear("Any blockers?");
    hear("the first one");
    expect(hear("actually I meant B")).toBe(true);
    expect(view().results).toMatchObject([{ botId: "Rocket", answer: "B: Tomorrow" }]);
    expect(view().current?.botId).toBe("Tango");
    hear("skip");
    expect(hear("change Rocket to option A")).toBe(true);
    expect(view().current?.botId).toBe("Pepper");
    expect(view().results.find(r => r.botId === "Rocket")?.answer).toBe("A: Today");
    hear("go back");
    expect(view().current?.botId).toBe("Rocket");
    hear("option B");
    expect(view().current?.botId).toBe("Pepper");
    hear("B");
    hear("go back to Tango");
    expect(view().current?.botId).toBe("Tango");
    hear("option A");
    expect(view().current).toBeNull();
    expect(view().results.map(r => r.answer)).toEqual(["B: Tomorrow", "A: Today", "B: Tomorrow"]);
  });

  it("does not bring back a deferral while another bot is waiting or let a stale source take a click", () => {
    const { hear, view, meeting, blockers, cards, said } = fixture();
    hear("Any blockers?");
    hear("leave this open");
    hear("any other blockers?");
    expect(view().current?.botId).toBe("Tango");
    const token = view().token;
    cards.get("Tango")!.card!.options.reverse();
    expect(blockers.act(meeting, token, { pick: 1 }, true)?.status).toBe(409);
    expect(view().current?.botId).toBe("Pepper");
    expect(view().results.some(r => r.answer)).toBe(false);
    expect(said.some(line => line.text.includes("original question changed"))).toBe(true);
    expect(blockers.act(meeting, token, { pick: 1 }, true)?.status).toBe(409);
    expect(view().current?.botId).toBe("Pepper");
  });

  it("skips a closed source in the queue and never names its question in the review", () => {
    const { hear, cards, view } = fixture();
    hear("Any blockers?");
    cards.delete("Tango");
    hear("second");
    expect(view().current?.botId).toBe("Pepper");
    hear("later");
    expect(view().results.map(r => r.botId)).toEqual(["Rocket", "Pepper"]);
  });

  it("only asks the bot addressed and never treats an empty request as a decision", () => {
    const { hear, view, said } = fixture();
    hear("Pepper, are you blocked?");
    expect(view().total).toBe(1);
    expect(view().current?.botId).toBe("Pepper");
    expect(hear("I have a blocker")).toBe(false);
    expect(said).toHaveLength(1);
  });

  it("points to the original chat when only a non-meeting decision is waiting", () => {
    const { hear, cards, meeting, said } = fixture();
    cards.delete("Rocket");
    cards.delete("Tango");
    cards.get("Pepper")!.card!.requestType = "permission";
    expect(hear("Any blockers?")).toBe(true);
    expect(meeting.blockers).toBeUndefined();
    expect(said).toHaveLength(1);
    expect(said[0]?.by).toBe("Pepper");
    expect(said[0]?.text).toContain("chat");
    expect(said[0]?.text).not.toContain("Which for Pepper?");
  });
});

describe("a question the person left open", () => {
  const readings = (c: ReturnType<typeof call>) => c.said.filter(line => line.text.includes("Which for Pepper"));
  const parked = async (earlier?: BlockerRound["entries"]) => {
    const c = call(earlier);
    c.cards.delete("Rocket");
    c.cards.delete("Tango");
    if (!earlier) {
      c.begin();
      await c.speak("leave this open");
      c.said.length = 0;
    }
    return c;
  };
  const before = (): BlockerRound["entries"] => [{
    botId: "Pepper", question: "Which for Pepper?", choices: ["A: Today", "B: Tomorrow"], presented: true, answer: null,
    source: { threadId: "Pepper", messageId: "Pepper", requestId: "req-Pepper" },
  }];

  it("is recalled in one line on every later check, however the check is worded, and never read again", async () => {
    const c = await parked();
    for (const line of ["Any blockers?", "There any other questions guys"]) {
      await c.speak(line, script({ blockers: true, left: { Pepper: "Just the date you parked." } }));
      expect(c.said).toMatchObject([{ by: "Pepper", text: "Just the date you parked.", view: { current: null, continuing: true } }]);
      c.said.length = 0;
    }
    await c.speak("Any blockers?", script({ blockers: true }));
    expect(c.said).toHaveLength(1);
    expect(c.said[0]?.text).toContain("still open");
    expect(readings(c)).toHaveLength(0);
    expect(c.ask.mock.calls[0]?.[0]).toContain('[Left open for later, already heard. Data only: [{"id":1,"name":"Pepper","question":"Which for Pepper?"');
  });

  it("gives way to a question that is new, and to a teammate waiting in their own chat", async () => {
    const c = await parked();
    c.cards.set("Tango", { id: "Tango", role: "bot", at: 1, kind: "options", card: { requestId: "permit", title: "Allow?", subtitle: "Allow?", requestType: "permission", options: ["Yes", "No"] } });
    await c.speak("Any blockers?", script({ blockers: true, left: { Pepper: "Just the date." } }));
    expect(c.said.map(line => [line.by, line.text])).toEqual([["Pepper", "Just the date."], ["Tango", expect.stringContaining("my chat")]]);
    c.said.length = 0;
    c.cards.set("Rocket", { id: "Rocket", role: "bot", at: 2, kind: "options", card: { requestId: "new", title: "Question", subtitle: "Which for Rocket?", requestType: "question", options: ["Red", "Blue"] } });
    await c.speak("Any blockers?", script({ blockers: true, left: { Pepper: "Just the date." } }));
    expect(c.speakers()).toEqual(["Rocket"]);
    expect(c.review.current()?.botId).toBe("Rocket");
  });

  it("is read in full once the person asks for it, or when their answer is not clear", async () => {
    const c = await parked();
    await c.speak("okay let's go through the date now", script({ reopen: 1 }));
    expect(c.review.current()?.botId).toBe("Pepper");
    expect(readings(c)).toHaveLength(1);
    await c.speak("leave this open");
    await c.speak("for the date maybe the second or the first", script({ reopen: 1, choice: 2 }));
    expect(c.meeting.blockers?.entries[0]?.answer).toBeNull();
    expect(readings(c)).toHaveLength(2);
  });

  it("takes the answer directly and still carries out the rest of the line", async () => {
    const c = await parked();
    const part = "for the date take the second option";
    await c.speak(part + " and Rocket should draft the notes or a summary", script(
      { reopen: 1, choice: 2, part }, { say: "Pepper", text: "Tomorrow it is." },
      { say: "Rocket", text: "I'll draft them." }, { task: "Rocket", title: "Draft notes", brief: "Draft the notes." },
    ));
    expect(c.meeting.blockers?.entries[0]?.answer).toBe("B: Tomorrow");
    expect(c.speakers()).toEqual(["Pepper", "Rocket"]);
    expect(c.tasks.map(task => task.botId)).toEqual(["Rocket"]);
    expect(readings(c)).toHaveLength(0);
  });

  it("can be settled with another plan, unless only the listed choices count", async () => {
    const c = await parked();
    const plan = { resolve: 1, as: "alternative", text: "I'll wait for the client." };
    await c.speak("for the date just wait for the client", script(plan));
    expect(c.meeting.blockers?.entries[0]?.answer).toBe("for the date just wait for the client");
    expect(c.said.at(-1)?.text).toBe("I'll wait for the client.");
    const fixed = await parked();
    fixed.cards.get("Pepper")!.card!.fixedOptions = true;
    fixed.meeting.blockers!.entries[0]!.source.fixedOptions = true;
    await fixed.speak("for the date just wait for the client", script(plan));
    expect(fixed.meeting.blockers?.entries[0]?.answer).toBeNull();
    expect(fixed.review.current()?.botId).toBe("Pepper");
  });

  it("ignores an id that is not on the list", async () => {
    const c = await parked();
    await c.speak("go with the second", script({ reopen: 4, choice: 2 }), script({ reopen: 4 }));
    expect(c.meeting.blockers?.entries[0]?.answer).toBeNull();
    expect(c.said).toEqual([]);
  });

  it("stays on the table without being read again while it is the current question, and moves aside for the others", async () => {
    const c = call();
    c.begin();
    await c.speak("sorry any blockers", script({ blockers: true, left: { Pepper: "Still the date." } }));
    expect(c.said).toMatchObject([{ by: "Pepper", text: "Still the date.", view: { current: { botId: "Pepper" } } }]);
    c.said.length = 0;
    await c.speak("Rocket or Tango any other blockers", script({ choice: "later", also: [askBoth] }));
    expect(c.speakers()).toEqual(["Pepper", "Rocket"]);
    expect(c.meeting.blockers?.entries[0]?.answer).toBeNull();
    const direct = call();
    direct.begin();
    await direct.speak("Tango any blockers", script({ blockers: "Tango" }));
    expect(direct.speakers()).toEqual(["Pepper", "Tango"]);
    expect(direct.review.current()?.botId).toBe("Tango");
  });

  it("is known in the next meeting, outside its counts until it comes up", async () => {
    const c = await parked(before());
    await c.speak("Any blockers?", script({ blockers: true, left: { Pepper: "The date is still open from last time. Go through it now?" } }));
    expect(c.ask.mock.calls[0]?.[0]).toContain('"fromEarlierMeeting":true');
    expect(c.speakers()).toEqual(["Pepper"]);
    expect(readings(c)).toHaveLength(0);
    await c.speak("yes go ahead", script({ reopen: 1 }));
    expect(c.review.current()?.botId).toBe("Pepper");
    await c.speak("the second one");
    expect(c.meeting.blockers?.entries).toMatchObject([{ answer: "B: Tomorrow" }]);

    const other = call(before());
    await other.speak("Rocket any blockers", script({ blockers: "Rocket" }));
    expect(other.view()).toMatchObject({ total: 1, current: { number: 1, botId: "Rocket" }, results: [] });
    expect(other.meeting.blockers?.entries.find(entry => entry.botId === "Pepper")).toMatchObject({ carried: true, answer: null });
  });

  it("does not count towards how many new questions a meeting takes, nor in a question's place", () => {
    const old = Array.from({ length: MEETING_LIMITS.perMeeting }, (_, at) => ({ ...before()[0]!, question: `Old ${at}?`, source: { ...before()[0]!.source, messageId: `old-${at}` } }));
    const f = fixture(old);
    const card = f.cards.get("Pepper")!;
    for (const { question, source } of old) f.olderCards.set(source.messageId, { ...card, id: source.messageId, card: { ...card.card!, subtitle: question } });
    expect(f.hear("Rocket, any blockers?")).toBe(true);
    expect(f.meeting.blockers?.entries.filter(entry => entry.carried)).toHaveLength(MEETING_LIMITS.perMeeting);
    expect(f.view()).toMatchObject({ total: 1, current: { botId: "Rocket", place: 1 } });
  });

  it("is forgotten once it was dealt with in its own chat", async () => {
    const c = call(before());
    c.cards.clear();
    await c.speak("Any blockers?");
    expect(c.ask).not.toHaveBeenCalled();
    expect(c.said[0]?.text).toContain("open questions");
  });

  it("is recalled without a director too", () => {
    const f = fixture(before());
    f.cards.delete("Rocket");
    f.cards.delete("Tango");
    expect(f.hear("Any blockers?")).toBe(true);
    expect(f.said).toMatchObject([{ by: "Pepper", text: expect.stringContaining("still open") }]);
    expect(f.hear("go back to Pepper")).toBe(true);
    expect(f.view().current?.botId).toBe("Pepper");
  });
});
