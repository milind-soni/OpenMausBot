import { describe, expect, it, vi } from "vitest";
import { createMeetingBlockers } from "./meeting-blockers.ts";
import { stillOpen } from "./meeting-blocker-sources.ts";
import type { MeetingRecord } from "./room-meetings.ts";
import type { Message } from "./store.ts";

const question = "The build passes locally but fails on CI. How should I proceed?";
const choices = ["Cache dependencies", "Use our own runner", "Switch CI tools", "Wait for support"];
const prose = [question, ...choices.map((label, i) => `${i + 1}. **${label}.** More here.`), "I recommend option one."].join("\n");
const user = (text: string): Message => ({ id: "request", at: 1, role: "user", kind: "text", text });
const bot = (text: string, extra?: Partial<Message>): Message => ({
  id: "reply", at: 2, role: "bot", kind: "text", text, turnTerminal: true, turnSucceeded: true, ...extra,
});
const results = (...reviews: unknown[]) => JSON.stringify({ reviews });
const found = { id: 1, question, choices };
const explanations = [
  "This would let us keep using the current build system, although we would need to update the configuration for every branch.",
  "This would keep us in control of updates, but we would also have to take care of security patches and maintenance ourselves.",
  "We could move the whole pipeline to another provider with better support. This would take a full day to test and roll out.",
  "The provider has no ETA.",
];
const detailed = ["**Practice question**", "", question.replace("How should I proceed?", "**How should I proceed?**"), "",
  ...choices.map((label, i) => (i + 1) + ". **" + label + ".** " + explanations[i]), "", "I recommend option one."].join("\n");

function setup() {
  const meeting: MeetingRecord = {
    id: "meeting", groupId: "team", threadId: "call", title: "Test", startKey: "test", starter: { actor: "owner", client: "test" },
    startedAt: 1, lastBeatAt: 1, state: "open", spokenLines: 0, items: [], wrote: {},
  };
  const speech: Array<[string, string]> = [];
  const threads = new Map<string, Message[]>([["Pepper", [user("private brief"), bot(prose), bot("internal digest", { kind: "digest" })]]]);
  const live: { botId: string; threadId: string; messageId: string; copyOf: null }[] = [];
  const sources = {
    work: () => [...threads.keys()].map(botId => ({ botId, threadId: botId + "-chat" })),
    cards: () => live, owner: (id: string) => id.split("-")[0],
    reads: (id: string) => !id.startsWith("Hidden"),
    messages: vi.fn((id: string) => threads.get(id.split("-")[0]!)!),
    redact: (text: string) => text.replace("secret string", "[redacted]"),
  };
  const blockers = createMeetingBlockers({
    sources: () => sources, seats: () => ["Tango", "Pepper", "Rocket", "Hidden"].map(name => ({ id: name, name })),
    save: (_, round) => { meeting.blockers = round; }, say: (_, by, text) => speech.push([by, text]), click: () => {},
  });
  const director = blockers.forDirector(() => meeting);
  const check = (line = "Any blockers?") => {
    const pending = director.hear(line);
    if (typeof pending !== "object") throw new Error("Expected a review before speaking");
    expect(speech).toHaveLength(0);
    return pending;
  };
  return { meeting, director, blockers, sources, speech, threads, live, check };
}

describe("decisions in ordinary work replies", () => {
  it("lets the model select the original question and all four short titles without copying the explanations", () => {
    const { check, threads, speech, director, meeting } = setup();
    threads.set("Pepper", [user("private brief"), bot(detailed)]);
    const review = check();
    const [note] = JSON.parse(review.prompt.split("\n").at(-1)!);
    expect(note.lists).toEqual([{ ref: 1, question, choices }]);
    expect(note.text).toContain(explanations[0]);
    expect(review.complete(results({ id: 1, use: 1 }))).toBeUndefined();
    expect(director.current()).toMatchObject({ botId: "Pepper", question, choices });
    expect(speech.map(([by]) => by)).toEqual(["Pepper"]);
    for (const label of choices) expect(speech[0]![1].split(label)).toHaveLength(2);
    expect(speech[0]![1]).not.toMatch(/security patches|recommend|Practice question/);
    expect(director.hear("the second one")).toBe(true);
    expect(meeting.blockers?.entries[0]?.answer).toBe(choices[1]);
  });

  it("can verify exact complete rows even if the model copies explanations longer than the button limit", () => {
    const { check, threads, director } = setup();
    threads.set("Pepper", [user("task"), bot(detailed)]);
    const long = choices.map((label, i) => label + ". " + explanations[i]);
    expect(long.filter(line => line.length > 120)).toHaveLength(3);
    check("Pepper, any blockers?").complete(results({ ...found, choices: long }));
    expect(director.current()).toMatchObject({ botId: "Pepper", question, choices });
  });

  it("leaves the meaning of an apparent question to the reviewer, including resolved lists", () => {
    const { check, threads, speech, director } = setup();
    threads.set("Pepper", [user("task"), bot(detailed + "\nWe made a decision and shipped.")]);
    expect(check().complete(results({ id: 1, none: true }))).toBeUndefined();
    expect(director.current()).toBeUndefined();
    expect(speech[0]?.[1]).toContain("don’t see any open questions");
  });

  it("binds a selection to the right list in a multilingual note with findings and a question", () => {
    const { check, threads, director } = setup();
    const ask = "कौन सा शहर चुनें?";
    const text = "Checks completed\n- Build\n- Tests\n\n" + ask + "\n\nA) __पुणे__\n   More context here\nB) __दिल्ली__\n   And here";
    threads.set("Pepper", [user("task"), bot(text)]);
    check().complete(results({ id: 1, use: 2 }));
    expect(director.current()).toMatchObject({ question: ask, choices: ["पुणे", "दिल्ली"] });
  });

  it("repairs only an unverified reply, without asking the user to repeat or revisiting the other teammate", () => {
    const { check, threads, speech, director } = setup();
    threads.set("Rocket", [user("task"), bot("The audit has shipped.", { at: 3 })]);
    threads.set("Pepper", [user("task"), bot(detailed)]);
    const retry = check().complete(results({ id: 1, none: true }, { ...found, id: 2, question: "Which CI change?" }));
    expect(speech).toEqual([]);
    expect(retry?.prompt).toContain("Cache dependencies");
    expect(retry?.prompt).not.toMatch(/audit has shipped|Which CI change|private brief/);
    expect(retry?.complete(results({ id: 2, use: 1 }))).toBeUndefined();
    expect(director.current()).toMatchObject({ botId: "Pepper", question, choices });
    expect(speech).toHaveLength(1);
  });

  it("refuses choices that are not the ones under the question they quote", () => {
    for (const labels of [choices.slice(0, 2), choices.toReversed()]) {
      const { check, speech, director } = setup();
      const retry = check().complete(results({ id: 1, question: "The build passes locally but fails on CI.", choices: labels }));
      expect(retry).toBeDefined();
      expect([speech, director.current()]).toEqual([[], undefined]);
    }
  });

  it.each([
    ["1. Do not deploy. " + "Keep the current release active. ".repeat(4) + "\n2. Roll back. " + "Restore the last one. ".repeat(6), ["deploy", "Roll back"], ["Do not deploy", "Roll back"]],
    ["1. Deploy later. " + "Wait for the window. ".repeat(6) + "\n2. Roll back. " + "Restore the last one. ".repeat(6), ["Deploy", "Roll back"], ["Deploy later", "Roll back"]],
  ])("takes a choice only as the source offers it (%#)", (rows, part, whole) => {
    const { check, threads, speech, director } = setup();
    const ask = "What happens to the release?";
    threads.set("Pepper", [user("task"), bot(ask + "\n" + rows)]);
    const retry = check().complete(results({ id: 1, question: ask, choices: part }));
    expect([speech, director.current()]).toEqual([[], undefined]);
    retry?.complete(results({ id: 1, question: ask, choices: whole }));
    expect(director.current()).toMatchObject({ question: ask, choices: whole });
  });

  it.each([
    ["Should I undeploy it or wait?", ["deploy", "wait"], false], ["Should I deploy it or wait?", ["deploy", "wait"], true],
    ["東京と大阪のどちらにしますか？", ["東京", "大阪"], true], ["Which decimal separator should I use: . or ,?", [".", ","], true],
  ])("takes the choices inside a sentence as whole words: %s", (ask, labels, taken) => {
    const { check, threads, director } = setup();
    threads.set("Pepper", [user("task"), bot(ask)]);
    const retry = check().complete(results({ id: 1, question: ask, choices: labels }));
    expect(Boolean(retry)).toBe(!taken);
    expect(director.current()?.choices).toEqual(taken ? labels : undefined);
  });

  it("reads a reply full of brackets without holding up the server", () => {
    const { check, threads } = setup();
    threads.set("Pepper", [user("task"), bot("[a](".repeat(40_000) + "\n" + prose)]);
    const from = performance.now();
    check();
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  it("does not send a retry after access is withdrawn or the source changes", () => {
    for (const change of ["hide", "edit", "close", "card"]) {
      const { check, threads, sources, meeting, live, director } = setup();
      const review = check();
      if (change === "hide") sources.reads = () => false;
      if (change === "edit") threads.get("Pepper")![1]!.text = "Already answered.";
      if (change === "close") meeting.state = "ended";
      if (change === "card") live.push({ botId: "Pepper", threadId: "Pepper-chat", messageId: "approval", copyOf: null });
      expect(review.complete(results())).toBeUndefined();
      expect(director.current()).toBeUndefined();
    }
  });

  it("keeps valid decisions and rechecks a repaired answer against the chat before speaking", () => {
    const { threads, check, director, meeting, speech } = setup();
    const second = "Who should I invite?";
    threads.set("Rocket", [user("task"), bot(second)]);
    const retry = check().complete(results({ id: 2, question: second, choices: [] }));
    expect(speech).toEqual([]);
    expect(retry?.prompt).not.toContain(second);
    threads.get("Pepper")!.push(user("Already answered."));
    retry?.complete(results({ id: 1, use: 1 }));
    expect(director.current()).toMatchObject({ botId: "Rocket", question: second });
    expect(meeting.blockers?.entries).toHaveLength(1);
    expect(speech).toEqual([["Rocket", second]]);
  });

  it("explains invalid review formats and unverified quotes in diagnostics without logging content", () => {
    const { check } = setup();
    const log = vi.fn();
    const retry = check().complete("not JSON and private", log);
    retry?.complete(results({ ...found, question: "Sensitive detail" }), log);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0]?.[0]).toMatch(/format/i);
    expect(log.mock.calls[1]?.[0]).toMatch(/quote/i);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/not JSON|private|Sensitive|Pepper|Cache dependencies/);
  });

  it.each([
    "1. Cache\n3. Wait",
    "1. **Cache.** A\n2. **Cache.** B",
    "1. Cache\n2. " + "x".repeat(121),
    Array.from({ length: 13 }, (_, i) => (i + 1) + ". Choice " + (i + 1)).join("\n"),
  ])("never offers a reference to an incomplete or unsafe numbered list (%#)", list => {
    const { check, threads, speech, director } = setup();
    threads.set("Pepper", [user("task"), bot(question + "\n\n" + list)]);
    const review = check();
    expect(JSON.parse(review.prompt.split("\n").at(-1)!)[0].lists).toBeUndefined();
    const retry = review.complete(results({ id: 1, use: 1 }));
    expect(retry).toBeDefined();
    expect(speech).toEqual([]);
    expect(director.current()).toBeUndefined();
  });

  it("keeps a complete numbered list together across explanatory lines", () => {
    const { check, threads, director } = setup();
    const text = question + "\n1. Cache\n2. Fix\nExtra detail here\n3. Wait\n4. Switch";
    threads.set("Pepper", [user("task"), bot(text)]);
    check().complete(results({ id: 1, use: 1 }));
    expect(director.current()).toMatchObject({ question, choices: ["Cache", "Fix", "Wait", "Switch"] });
  });

  it("uses a whole list near the end of a long note and never the partial list at the excerpt boundary", () => {
    const { check, threads, director } = setup();
    const text = ["Which way?", "1. North", "2. South", "3. " + "filler ".repeat(620), "", detailed].join("\n");
    threads.set("Pepper", [user("task"), bot(text)]);
    const review = check();
    expect(JSON.parse(review.prompt.split("\n").at(-1)!)[0].lists).toEqual([{ ref: 1, question, choices }]);
    review.complete(results({ id: 1, use: 1 }));
    expect(director.current()).toMatchObject({ question, choices });
  });

  it("checks all eligible work together, excludes ordinary reports and keeps the original choices", () => {
    const { check, threads, speech, meeting, director } = setup();
    threads.set("Rocket", [user("private task"), bot("Published the report. Would you like anything else?")]);
    const review = check();
    expect(review.prompt).toContain("Published the report");
    expect(review.prompt).toContain("Cache dependencies");
    expect(review.prompt).not.toMatch(/private brief|private task|internal digest|Pepper-chat/);
    review.complete(results(found, { id: 2, none: true }));
    expect(speech.map(([by]) => by)).toEqual(["Pepper"]);
    expect(meeting.blockers?.entries).toMatchObject([{ question, choices, botId: "Pepper", source: { threadId: "Pepper-chat", messageId: "reply" } }]);
    expect(director.hear("option C")).toBe(true);
    expect(director.hear("Any blockers?")).toBe(true);
    expect(speech.at(-1)?.[1]).toContain("don’t see any open questions");
    expect(meeting.blockers?.entries[0]?.answer).toBe("Switch CI tools");
  });

  it("combines cards with plain questions, only shows the current one, and handles a spoken alternative", () => {
    const { check, threads, live, meeting, speech, director } = setup();
    live.push({ botId: "Tango", threadId: "Tango-chat", messageId: "card", copyOf: null });
    threads.set("Tango", [bot("Do not repeat this", { id: "card", kind: "options", card: {
      requestId: "req", requestType: "question", title: "Question", subtitle: "Where?", options: ["Paris", "Dublin"],
    } })]);
    const review = check();
    expect(review.prompt).not.toContain("Do not repeat");
    review.complete(results(found));
    expect(speech.map(([by]) => by)).toEqual(["Tango"]);
    expect(meeting.blockers?.entries).toHaveLength(2);
    director.hear("the first one");
    const current = director.current()!;
    expect(current).toMatchObject({ botId: "Pepper", choices, allowsCustom: true });
    director.reply(current.token, { resolve: "current", as: "alternative", text: "I'll compare them.", words: "Compare the costs first" });
    expect(meeting.blockers?.entries.map(e => e.answer)).toEqual(["Paris", "Compare the costs first"]);
  });

  it("respects the addressed teammate and accepts a decision with no question mark or list", () => {
    const { check, threads, director } = setup();
    const prompt = "I need a shipping date before I can schedule this";
    threads.set("Rocket", [user("task"), bot(prompt)]);
    const review = check("Rocket, are you blocked?");
    expect(review.prompt).not.toContain("Cache dependencies");
    review.complete(results({ id: 1, question: prompt, choices: [] }));
    expect(director.current()).toMatchObject({ botId: "Rocket", question: prompt, choices: [] });
  });

  it("reads only the final words after a screen, a tool, and intermediate text, without sending their contents", () => {
    const { check, threads, director } = setup();
    threads.set("Pepper", [
      user("task"), bot("intermediate", { turnTerminal: false }),
      bot("screen content", { kind: "screen", png: "image bytes" }), bot("tool result", { kind: "activity" }),
      bot(prose), bot("internal digest", { kind: "digest" }),
    ]);
    const checkWork = check();
    expect(checkWork.prompt).not.toMatch(/intermediate|screen content|image bytes|tool result|internal digest/);
    checkWork.complete(results(found));
    expect(director.current()?.botId).toBe("Pepper");
  });

  it("does not confuse numbered findings with the options for a different decision", () => {
    const { check, threads, director } = setup();
    const ask = "I need the launch region before I can continue.";
    threads.set("Pepper", [user("task"), bot("1. Audit done.\n2. API tests passed.\n\n" + ask)]);
    check().complete(results({ id: 1, question: ask, choices: [] }));
    expect(director.current()).toMatchObject({ question: ask, choices: [] });
  });

  it.each([
    ["free", "Which region should we launch in?", []], ["inline", "Should I deploy or wait?", ["deploy", "wait"]],
  ])("does not take findings after a %s question for its options", (_kind, ask, labels) => {
    for (const between of ["\n", "\n\n"]) {
      const { check, threads, director } = setup();
      threads.set("Pepper", [user("task"), bot(ask + between + "Completed checks:\n1. Build passed\n2. Tests passed")]);
      expect(check().complete(results({ id: 1, question: ask, choices: labels }))).toBeUndefined();
      expect(director.current()).toMatchObject({ question: ask, choices: labels });
    }
  });

  it.each([
    ["a later list", "Which region should we launch in?", "\nCompleted checks:\n1. Build passed\n2. Tests passed\nOther findings:\n1. Docs updated\n2. API checked", ["Docs updated", "API checked"]],
    ["parts of its numbered options", "Should I deploy to Production or Staging?", " Choose a safety policy:\n1. Never deploy to Production\n2. Never deploy to Staging", ["Production", "Staging"]],
    ["parts of its bulleted options", "Should I deploy to Production or Staging?", " Choose a safety policy:\n- Never deploy to Production\n- Never deploy to Staging", ["Production", "Staging"]],
  ])("does not offer %s as a question's choices", (_kind, ask, rest, labels) => {
    const { check, threads, speech, director } = setup();
    threads.set("Pepper", [user("task"), bot(ask + rest)]);
    expect(check().complete(results({ id: 1, question: ask, choices: labels }))).toBeDefined();
    expect([speech, director.current()]).toEqual([[], undefined]);
  });

  it("takes the options under a question's heading, whatever is listed after them", () => {
    const { check, threads, director } = setup();
    const ask = "How should I store the files?", labels = ["Local disk", "A bucket"];
    threads.set("Pepper", [user("task"), bot(`${ask}\n\nOptions:\n1. Local disk\n2. A bucket\n\nNext steps:\n1. Move the files\n2. Tell the team`)]);
    expect(check().complete(results({ id: 1, question: ask, choices: labels }))).toBeUndefined();
    expect(director.current()).toMatchObject({ question: ask, choices: labels });
  });

  it("asks again when a question's own numbered options were left out", () => {
    const { check, threads, director } = setup();
    const ask = "What happens to the release?";
    const rows = ["Keep the current one active", "Restore the last one"].map((text, i) => `${i + 1}. ${`${text} `.repeat(6)}`);
    threads.set("Pepper", [user("task"), bot([ask, "", ...rows].join("\n"))]);
    expect(check().complete(results({ id: 1, question: ask, choices: [] }))).toBeDefined();
    expect(director.current()).toBeUndefined();
  });

  it("takes options named in the text only from the lines it quotes", () => {
    const ask = "Who should own the migration?";
    const { check, threads, director } = setup();
    threads.set("Pepper", [user("task"), bot("We can deploy or wait during maintenance.\n" + ask)]);
    const retry = check().complete(results({ id: 1, question: ask, choices: ["deploy", "wait"] }));
    expect(retry).toBeDefined();
    expect(director.current()).toBeUndefined();
    retry!.complete(results({ id: 1, question: ask, choices: [] }));
    expect(director.current()).toMatchObject({ question: ask, choices: [] });

    const near = setup();
    near.threads.set("Pepper", [user("task"), bot("The build is ready.\nWe can deploy or wait. Which one?")]);
    near.check().complete(results({ id: 1, question: "Which one?", choices: ["deploy", "wait"] }));
    expect(near.director.current()).toMatchObject({ question: "Which one?", choices: ["deploy", "wait"] });
  });

  it.each(["-", "•", "1.", "A)"])("reads each label just once when a model quotes the whole %s list in the question", marker => {
    const { check, threads, director, speech } = setup();
    const ask = "Which format should I use?";
    const labels = ["A short memo", "A slide deck", "A spreadsheet"];
    const whole = [ask, ...labels.map((label, i) => (marker === "1." ? (i + 1) + "." : marker === "A)" ? "ABC"[i] + ")" : marker) + " " + label)].join("\n");
    threads.set("Pepper", [user("task"), bot(whole)]);
    check().complete(results({ id: 1, question: whole, choices: labels }));
    expect(director.current()).toMatchObject({ question: ask, choices: labels });
    for (const label of labels) expect(speech[0]?.[1].split(label)).toHaveLength(2);
  });

  it.each(["active", "deferred"])("finds the next question when the %s one was dealt with in its chat", status => {
    const { check, threads, director, speech } = setup();
    check().complete(results(found));
    if (status === "deferred") director.hear("ask me later");
    speech.length = 0;
    const followup = "Now I need a delivery date";
    threads.get("Pepper")!.push(user("Use a dedicated runner"), bot(followup, { id: "new-question", at: 7 }));
    const second = check();
    expect(second.prompt).not.toContain("Cache dependencies");
    second.complete(results({ id: 1, question: followup, choices: [] }));
    expect(speech).toEqual([["Pepper", followup]]);
    expect(director.current()?.question).toBe(followup);
  });

  it("replaces a stale on-screen question when the source is edited in place", () => {
    const { check, threads, meeting, speech, director, blockers } = setup();
    check().complete(results(found));
    const token = meeting.blockers!.token;
    const updated = "I need an owner for the migration.";
    threads.get("Pepper")![1]!.text = updated;
    speech.length = 0;
    check().complete(results({ id: 1, question: updated, choices: [] }));
    expect(director.current()).toMatchObject({ question: updated, choices: [] });
    expect(blockers.act(meeting, token, { pick: 2 }, true)?.status).toBe(409);
    expect(meeting.blockers?.entries.filter(e => e.answer === undefined && !e.unavailable)).toHaveLength(1);
  });

  it("still gives a teammate a turn if another bot has many recent reports", () => {
    const { check, sources, threads, director } = setup();
    const work = Array.from({ length: 24 }, (_, i) => ({ botId: "Rocket", threadId: "Rocket-" + i }));
    const original = sources.work;
    sources.work = () => [...work, ...original()];
    sources.messages.mockImplementation(threadId => threadId === "Pepper-chat" ? threads.get("Pepper")! : [
      user("prepare report"), bot("Done. " + "Results. ".repeat(425), { at: 100, id: "report" + threadId }),
    ]);
    const review = check();
    const notes = JSON.parse(review.prompt.split("\n").at(-1)!) as { id: number; text: string }[];
    expect(notes.findIndex(note => note.text.includes("Cache dependencies"))).toBe(1);
    expect(review.prompt.length).toBeLessThan(28_000);
    review.complete(results(...notes.map(note => note.id === 2 ? { ...found, id: 2 } : { id: note.id, none: true })));
    expect(director.current()?.botId).toBe("Pepper");
  });

  it("checks new work arriving after an empty review instead of caching the seat as clear", () => {
    const { check, threads, speech, director } = setup();
    threads.set("Pepper", [user("task"), bot("Everything shipped.")]);
    check().complete(results({ id: 1, none: true }));
    expect(speech.at(-1)?.[1]).toContain("don’t see any open questions");
    speech.length = 0;
    threads.get("Pepper")!.push(user("New request"), bot(prose, { id: "new" }));
    check().complete(results(found));
    expect(director.current()?.choices).toEqual(choices);
  });

  it("does not mistake work still coming in for a completed check", () => {
    const { director, threads, speech } = setup();
    threads.set("Pepper", [{ ...user("task"), requestPending: true }, bot(prose, { turnTerminal: false })]);
    expect(director.hear("Any blockers?")).toBe(true);
    expect(speech.at(-1)?.[0]).toBe("Pepper");
    expect(speech.at(-1)?.[1]).toContain("still working");
    expect(director.current()).toBeUndefined();
  });

  it.each([
    "broken JSON", results(), results({ ...found, id: 99 }), results({ ...found, question: "Which new environment?" }),
    results({ ...found, choices: ["Buy a runner", "Wait for support"] }), results({ ...found, choices: choices.slice(0, 2) }),
    results({ ...found, choices: choices.toReversed() }), results({ ...found, choices: [] }), results(found, { id: 1, none: true }),
    results({ id: 1, use: 2 }), results({ id: 1, use: 1, none: true }), results({ id: 1, use: 1, task: "Tango" }),
    results({ ...found, choices: ["More here", ...choices.slice(1)] }),
    results({ ...found, task: "Tango" }), JSON.stringify({ say: "Rocket", text: "Everything is done." }),
  ])("never announces an all-clear or saves invented choices on an invalid check (%#)", result => {
    const { check, speech, meeting, director } = setup();
    const retry = check().complete(result);
    expect(retry).toBeDefined();
    expect(speech).toEqual([]);
    expect(retry?.complete(result)).toBeUndefined();
    expect(meeting.blockers).toBeUndefined();
    expect(speech).toHaveLength(1);
    expect(speech[0]?.[0]).toBe("Pepper");
    expect(speech[0]?.[1]).not.toContain("Pepper");
    expect(speech[0]?.[1]).not.toMatch(/don’t see any|Everything is done/);
    expect(typeof director.hear("Any blockers?")).toBe("object");
  });

  it("drops changed sources, messages answered mid-check and revoked visibility before anyone speaks", () => {
    for (const change of ["edit", "user", "hide", "other", "gone", "card"]) {
      const { check, speech, meeting, sources, threads, live } = setup();
      const inspection = check();
      if (change === "edit") threads.get("Pepper")![1]!.text = "Updated. " + prose;
      if (change === "user") threads.get("Pepper")!.push(user("Option B"));
      if (change === "hide") sources.reads = () => false;
      if (change === "other") sources.owner = () => "Tango";
      if (change === "gone") threads.clear();
      if (change === "card") live.push({ botId: "Pepper", threadId: "Pepper-chat", messageId: "permission", copyOf: null });
      inspection.complete(results(found));
      expect(meeting.blockers).toBeUndefined();
      expect(JSON.stringify(speech)).not.toContain("Cache dependencies");
    }
  });

  it("rechecks the actual message even when an edit keeps its id, and rejects a late click", () => {
    const { check, meeting, threads, sources, blockers } = setup();
    check().complete(results(found));
    const entry = meeting.blockers!.entries[0]!;
    expect(stillOpen(sources, entry)).toBe(true);
    threads.get("Pepper")![1]!.text = prose + " Resolved elsewhere.";
    expect(stillOpen(sources, entry)).toBe(false);
    expect(blockers.act(meeting, meeting.blockers!.token, { pick: 1 }, true)?.status).toBe(409);
    expect(entry.answer).toBeFalsy();
  });

  it("keeps unanswered work out of other seats and never converts an approval, draft, secret or external post", () => {
    const { threads, director, sources } = setup();
    threads.set("Hidden", [user("secret brief"), bot("Private question?")]);
    threads.set("OffCall", [user("secret brief"), bot("Absent question?")]);
    for (const rows of [
      [bot(prose), user("Skip")], [bot(prose, { turnTerminal: false })], [bot(prose, { turnSucceeded: false })],
      [bot(prose, { webhookPost: true })], [bot(prose, { from: { botId: "Tango", name: "Tango", color: "red" } })],
      [bot("secret string " + prose)], [bot("Approval", { kind: "options" }), bot(prose)],
      [bot("Widget", { kind: "widget" }), bot(prose)], [bot("Password", { kind: "secret" }), bot(prose)],
    ]) {
      threads.set("Pepper", [user("private brief"), ...rows]);
      expect(director.hear("Any blockers?")).toBe(true);
      expect(director.current()).toBeUndefined();
    }
    expect(sources.messages).not.toHaveBeenCalledWith("Hidden-chat");
    expect(sources.messages).not.toHaveBeenCalledWith("OffCall-chat");
  });
});
