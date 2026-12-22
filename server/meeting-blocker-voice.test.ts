import { describe, expect, it } from "vitest";
import { meetingChoices } from "../shared/meeting-choice.ts";
import { askedForBlockers, spokenBlockerAction } from "./meeting-blocker-voice.ts";

const choices = ["A: Fastest-growing this week", "B: Most total stars", "C: Most relevant to AI agents", "D: Skip, just send a summary"];
describe("asking for decisions", () => {
  it.each(["Are there any brokers", "So, any blockers?", "What's blocking you guys?", "Do any of you need anything from me?", "Who is waiting on me?", "What decisions do you need from me?", "Rocket, are you blocked?", "Can we go through the blockers one by one?"])("recognizes %s", line => {
    expect(askedForBlockers(line, ["Rocket"], true)).toBe(true);
  });
  it.each(["give me status updates one by one", "Everyone, prepare fake blockers for our next call", "Research brokers in Mumbai", "Any pending tasks?", "I have a blocker", "Who is our insurance broker?", "Can you fix the blocker today?"])("leaves %s alone", line => {
    expect(askedForBlockers(line, ["Rocket"], true)).toBe(false);
  });
  it("only interprets brokers as blockers in context", () => expect(askedForBlockers("Any brokers?", [], false)).toBe(false));
  it.each(["Do you guys have any blockers?", "Are there any blockers that I can help with?", "Does anyone have any questions for me?", "Any blockers for me?", "Are you guys waiting on me?"])("recognizes %s without a model", line => {
    expect(askedForBlockers(line, [], true)).toBe(true);
  });
});
describe("a short spoken answer", () => {
  it.each([["C.", 3], ["go with option C", 3], ["option see please", 3], ["the second one", 2], ["number two", 2], ["AI agents", 3], ["just send a summary", 4], ["the fastest growing this week", 1]] as const)("binds %s to one option", (line, pick) => {
    expect(spokenBlockerAction(line, choices)).toEqual({ pick });
  });
  it.each(["what do you mean by AI agents?", "yes", "option C or B", "oh", "not the second one", "I think", "let me check", "the fifth one", "what about B", "the", "cool"])("never guesses from %s", line => {
    expect(spokenBlockerAction(line, choices)).toBeNull();
  });
  it("distinguishes deferring a choice from deciding to skip the work", () => {
    expect(spokenBlockerAction("skip this for now", choices)).toEqual({ later: true });
    expect(spokenBlockerAction("skip", choices)).toEqual({ later: true });
    expect(spokenBlockerAction("read those again", choices)).toEqual({ repeat: true });
    expect(spokenBlockerAction("skip the rest", choices)).toEqual({ stop: true });
    expect(spokenBlockerAction("the report", ["The report on Q1", "The report on Q2"])).toBeNull();
    expect(spokenBlockerAction("go with the last one", choices)).toEqual({ pick: 4 });
    expect(spokenBlockerAction("I'll go with B", choices)).toEqual({ pick: 2 });
    expect(spokenBlockerAction("let's leave this one open", choices)).toEqual({ later: true });
    expect(spokenBlockerAction("go with the first one", ["B: Beta", "C: Charlie"])).toEqual({ pick: 1 });
    expect(spokenBlockerAction("B", ["B: Beta", "C: Charlie"])).toEqual({ pick: 1 });
    expect(spokenBlockerAction("option C", ["B: Beta", "C: Charlie"])).toEqual({ pick: 2 });
  });

  it.each([
    ["deploy", "Do not deploy"], ["the change", "No change"], ["go with rollout", "Stop the rollout"], ["keep it", "Keep it, but never in production"],
    ["den Release", "Den Release nicht verschieben"], ["mit Test", "Ohne mit Test"], ["डिप्लॉय", "डिप्लॉय मत करो"],
  ])("leaves %s to the director when the label says %s", (line, label) => {
    expect(spokenBlockerAction(line, [label, "Roll back"])).toBeNull();
  });

  it("matches the labels on screen where the bot gave two choices the same one, or only some a label", () => {
    expect(meetingChoices(["B: Beta", "B: Backend"])).toEqual([{ key: "A", text: "Beta" }, { key: "B", text: "Backend" }]);
    expect(spokenBlockerAction("B", ["B: Beta", "B: Backend"])).toEqual({ pick: 2 });
    expect(meetingChoices(["B: Beta", "Something else"]).map(choice => choice.key)).toEqual(["B", "A"]);
    expect(spokenBlockerAction("option A", ["B: Beta", "Something else"])).toEqual({ pick: 2 });
  });

  it("matches the number read aloud, and keeps ordinals separate from custom numbering", () => {
    const numbered = ["2. Tuesday", "3. Wednesday", "5. Friday"];
    expect(spokenBlockerAction("option two", numbered)).toEqual({ pick: 1 });
    expect(spokenBlockerAction("go with 3", numbered)).toEqual({ pick: 2 });
    expect(spokenBlockerAction("my answer is five", numbered)).toEqual({ pick: 3 });
    expect(spokenBlockerAction("the second one", numbered)).toEqual({ pick: 2 });
    expect(spokenBlockerAction("option one", numbered)).toBeNull();
    expect(spokenBlockerAction("number 2", ["2: Tuesday", "2: Wednesday"])).toEqual({ pick: 2 });
    expect(spokenBlockerAction("My answer is B", choices)).toEqual({ pick: 2 });
  });

  it.each([
    ["Option one, sorry, option two", { pick: 2 }],
    ["A, no, make that C", { pick: 3 }],
    ["the first one, actually the second one", { pick: 2 }],
    ["Could you repeat the options?", { repeat: true }],
    ["Can you say that again please?", { repeat: true }],
    ["Read the choices again", { repeat: true }],
    ["Come back to this one later", { later: true }],
    ["Let's park this for now", { later: true }],
    ["Let's skip the remaining questions", { stop: true }],
    ["I'll decide later", { later: true }],
    ["Let's come back to that", { later: true }],
    ["Let's move on to the next one", { later: true }],
    ["Could you go over those options again?", { repeat: true }],
    ["What were my options again?", { repeat: true }],
  ])("handles a conversational %s while keeping the original labels", (line, expected) => {
    expect(spokenBlockerAction(line, choices)).toEqual(expected);
  });

  it.each(["B, wait, no", "Do not take A", "I haven't chosen C", "choose C?", "A or actually B", "I like both", "I said not B", "skip?", "next?", "stop the questions?"])("never treats %s as a settled answer", line => {
    expect(spokenBlockerAction(line, choices)).toBeNull();
  });
});
