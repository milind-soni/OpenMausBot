import { describe, expect, it } from "vitest";

import { meetingFallback, meetingRoster, meetingRouteHistory, meetingTurnNote, planMeetingLine } from "./meeting-turn.ts";

const maya = { id: "maya", name: "Maya" };
const theo = { id: "theo", name: "Theo" };
const ravi = { id: "ravi", name: "Ravi" };
const away = { id: "lena", name: "Lena" };
const lead = { kind: "member" as const, botId: "maya" };
const said = (botId: string, text: string) => ({ role: "bot", kind: "text", text, from: { botId, name: botId } });

describe("who answers a spoken meeting line", () => {
  it("leaves a bot that lives in another place out of the meeting", () => {
    expect(meetingRoster([maya, { ...theo, home: { placeId: "p" } }, ravi])).toEqual([maya, ravi]);
  });

  it("answers a named bot without asking any model, and says when a named bot is not in the meeting", () => {
    const plan = planMeetingLine("Theo and Lena, where are we?", [maya, theo, ravi, away], [maya, theo, ravi], [], lead);
    expect(plan).toEqual({ responders: [theo], open: false, notes: [{ kind: "not-here", bot: "Lena" }] });
  });

  it("goes round everyone in the meeting, in room order, when asked one by one", () => {
    expect(planMeetingLine("Okay, tell me one by one what's left.", [maya, theo, ravi], [maya, theo, ravi], [], lead))
      .toEqual({ responders: [maya, theo, ravi], open: false, notes: [] });
  });

  it("counts who is in the meeting, or in the room, for \"all three of you\"", () => {
    const say = (count: string) => planMeetingLine(`I want all ${count} of you to research pricing`, [maya, theo, ravi, away], [maya, theo, ravi], [], lead);
    expect(say("three")).toMatchObject({ responders: [maya, theo, ravi], open: false });
    expect(say("four")).toMatchObject({ responders: [maya, theo, ravi], open: false });
    expect(say("two")).toMatchObject({ responders: [maya], open: true });
  });

  it("says a shared name aloud instead of guessing", () => {
    const twins = [{ id: "a", name: "Sam" }, { id: "b", name: "Sam" }];
    expect(planMeetingLine("Sam, are you there?", twins, twins, [], { kind: "mentions" }))
      .toEqual({ responders: [], open: false, notes: [{ kind: "shared-name", name: "Sam" }] });
  });

  it("answers nobody for thanks alone", () => {
    expect(planMeetingLine("Thanks everyone.", [maya, theo], [maya, theo], [], lead).responders).toEqual([]);
  });

  it("falls back to the last bot that spoke, then the lead, then the first bot, and never everyone", () => {
    const history = [said("theo", "The footer is fixed."), { role: "user", kind: "text", text: "Great." }];
    expect(meetingFallback([maya, theo, ravi], history, lead)).toEqual([theo]);
    expect(meetingFallback([maya, theo, ravi], [], lead)).toEqual([maya]);
    expect(meetingFallback([theo, ravi], [said("maya", "Hi")], { kind: "everyone" } as never)).toEqual([theo]);
    expect(meetingFallback([], [], lead)).toEqual([]);
  });

  it("leaves an unnamed line open to the model only when there is someone to choose between", () => {
    expect(planMeetingLine("What's blocking us?", [maya, theo], [maya, theo], [], lead)).toMatchObject({ responders: [maya], open: true });
    expect(planMeetingLine("What's blocking us?", [maya, theo], [maya], [], lead)).toMatchObject({ responders: [maya], open: false });
  });

  it("tells a bot with the tools to save work, and one without them to say it can be handed over later", () => {
    expect(meetingTurnNote("Ada", true)).toContain("meeting_work");
    expect(meetingTurnNote("Ada", true)).toContain("Never say you will do something without saving it.");
    expect(meetingTurnNote("Ada", false)).not.toContain("meeting_work");
    expect(meetingTurnNote("Ada", false)).toContain("Ada can hand it to you after the meeting");
  });

  it("gives the router people's lines and bots' answers only", () => {
    const history = [
      { role: "user", kind: "text", text: " Where are we? ", sender: { name: "Ada" } },
      { role: "bot", kind: "activity", text: "Read a file" },
      { role: "bot", kind: "text", text: "Nearly done.", from: { botId: "theo", name: "Theo" } },
      { role: "user", kind: "text", text: "   " },
    ];
    expect(meetingRouteHistory(history, "You")).toEqual([{ speaker: "Ada", text: "Where are we?" }, { speaker: "Theo", text: "Nearly done." }]);
  });
});

it("asks each available bot about pending work even after the lead has spoken", () => {
  const roster = [maya, theo, ravi];
  expect(planMeetingLine("So are there any pending", [...roster, away], roster, [said("maya", "Hello")], lead))
    .toEqual({ responders: roster, open: false, notes: [] });
});

describe("meeting dictation", () => {
  const roster = [maya, theo, ravi, { id: "drew", name: "Drew" }];
  const plan = (text: string) => planMeetingLine(text, roster, roster, [], lead);

  it.each(["Hi guys", "Hey, everyone!", "Hello team", "Hi"])("acknowledges %s once without a routing call", text => {
    expect(plan(text)).toMatchObject({ greeting: true, responders: [maya], open: false });
  });

  it("separates run-together requests, including a missed pronoun and names without punctuation", () => {
    const result = plan("I want Maya to find fiveI want Theo to research AI want Ravi to draft the brief Drew I want you to check the budget");
    expect(result.responders).toEqual(roster);
    expect(result.parts?.get("theo")).toEqual(["research AI"]);
    expect(result.parts?.get("drew")).toEqual(["check the budget"]);
  });

  it("keeps the clear parts and asks for the missing names without guessing", () => {
    const result = plan("Okay I want Maya to list fiveI want Theo to study AI want On finding some examples of good websites and how to test them past I want you to research customer acquisition");
    expect(result.responders).toEqual([maya, theo]);
    expect(result.parts?.get("maya")).toEqual(["list five"]);
    expect(result.parts?.get("theo")).toEqual(["study AI"]);
    expect(result.missing).toEqual(["finding some examples of good websites and how to test them past", "research customer acquisition"]);
  });

  it("does not assign work to a name in a reference or infer extra owners from task details", () => {
    expect(plan("Maya send this to Theo and Ravi before lunch").responders).toEqual([maya]);
    expect(plan("I want Theo to check what customers want on mobile").missing).toBeUndefined();
    expect(plan("I want Maya and Theo to review the draft and Ravi to test it").responders).toEqual([maya, theo, ravi]);
    expect(plan("I want all four of you to research this topic").responders).toEqual(roster);
  });
});

it("routes consecutive commands with no punctuation and leaves a reference alone", () => {
  const room = [maya, theo, ravi];
  expect(planMeetingLine("Maya write copy Theo design a logo Ravi review the site", room, room, [], lead).responders).toEqual(room);
  expect(planMeetingLine("Maya check if Theo should join the call", room, room, [], lead).responders).toEqual([maya]);
  expect(planMeetingLine("I want someone to find the invoices and I want Ravi to check the total", room, room, [], lead))
    .toMatchObject({ responders: [ravi], missing: ["find the invoices"] });
});

describe("assignments in unpunctuated speech", () => {
  const drew = { id: "drew", name: "Drew" };
  const room = [drew, maya, theo, ravi];
  const parts = ["research recent changes to the pricing page", "research the workflows we can build", "compare the most useful tools"];
  const plan = (text: string) => planMeetingLine(text, room, room, [said("drew", "Hi")], { kind: "member", botId: "drew" });

  it.each(["Okay I want a", "First of all", "I would like uh", "So now", ""])("finds each owner even after the preamble '%s'", prefix => {
    const result = plan(`${prefix} maya you should ${parts[0]} Theo ${parts[1]} ravi you should ${parts[2]} and Drew you should do nothing`);
    expect(result.responders).toEqual([maya, theo, ravi, drew]);
    expect(result.idleIds).toEqual(["drew"]);
    expect(result.parts).toEqual(new Map([["maya", [parts[0]]], ["theo", [parts[1]]], ["ravi", [parts[2]]], ["drew", ["do nothing"]]]));
    expect(result.missing).toBeUndefined();
    expect(result.open).toBe(false);
  });

  it("can find a bare command before the first explicit request", () => {
    const result = plan("For the next sprint Theo draft the brief Ravi you should run tests Maya do nothing");
    expect(result.responders).toEqual([theo, ravi, maya]);
    expect(result.parts?.get("theo")).toEqual(["draft the brief"]);
    expect(result.idleIds).toEqual(["maya"]);
  });

  it("does not mistake references inside tasks for extra assignees", () => {
    const result = plan("Maya check whether Theo should join the review and send the notes to Ravi and Drew you should do nothing");
    expect(result.responders).toEqual([maya, drew]);
    expect(result.idleIds).toEqual(["drew"]);
    expect(plan("We saw Theo build the app and watched Ravi test it").open).toBe(true);
  });
});
