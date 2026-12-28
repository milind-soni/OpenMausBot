import { describe, expect, it } from "vitest";

import { meetingAddress } from "./meeting-address.ts";

const maya = { id: "maya", name: "Maya" };
const theo = { id: "theo", name: "Theo" };
const reviewer = { id: "rev", name: "Code Reviewer" };
const members = [maya, theo, reviewer];

describe("meetingAddress", () => {
  it("reads a name that opens the line", () => {
    expect(meetingAddress("Maya, where is the invoice run?", members)).toEqual({ kind: "named", botIds: ["maya"] });
    expect(meetingAddress("hey Theo what's left", members)).toEqual({ kind: "named", botIds: ["theo"] });
    expect(meetingAddress("Okay so code reviewer, anything blocking?", members)).toEqual({ kind: "named", botIds: ["rev"] });
  });

  it("reads several names in the order said", () => {
    expect(meetingAddress("Theo and Maya, what do you think?", members)).toEqual({ kind: "named", botIds: ["theo", "maya"] });
    expect(meetingAddress("Maya, Theo: status please", members)).toEqual({ kind: "named", botIds: ["maya", "theo"] });
  });

  it("reads a name that closes the line after a comma or as a question", () => {
    expect(meetingAddress("what do you think, Maya", members)).toEqual({ kind: "named", botIds: ["maya"] });
    expect(meetingAddress("Is the estimate ready Theo?", members)).toEqual({ kind: "named", botIds: ["theo"] });
    expect(meetingAddress("any thoughts, Maya and Theo?", members)).toEqual({ kind: "named", botIds: ["maya", "theo"] });
  });

  it("leaves a name in the middle of a sentence alone", () => {
    expect(meetingAddress("I think Maya already sent it to the client", members)).toEqual({ kind: "open" });
    expect(meetingAddress("send the draft to Maya", members)).toEqual({ kind: "open" });
    expect(meetingAddress("can you hand that to Theo?", members)).toEqual({ kind: "open" });
  });

  it("treats 'all right' as a filler, not a call to everyone", () => {
    expect(meetingAddress("All right, Maya, go ahead", members)).toEqual({ kind: "named", botIds: ["maya"] });
    expect(meetingAddress("all right, what's next", members)).toEqual({ kind: "open" });
  });

  it("starts a round when asked to hear from everyone", () => {
    expect(meetingAddress("Okay, tell me one by one", members)).toEqual({ kind: "round" });
    expect(meetingAddress("Each of you, what's blocked?", members)).toEqual({ kind: "round" });
    expect(meetingAddress("let's go around the room", members)).toEqual({ kind: "round" });
    expect(meetingAddress("Everyone, where are we?", members)).toEqual({ kind: "round" });
    expect(meetingAddress("what's left, team?", members)).toEqual({ kind: "round" });
  });

  it("keeps 'everyone' inside a sentence an ordinary line", () => {
    expect(meetingAddress("I told everyone about the deadline yesterday", members)).toEqual({ kind: "open" });
  });

  it("lets a thank-you to everyone pass without ten replies", () => {
    expect(meetingAddress("Thanks everyone", members)).toEqual({ kind: "nobody" });
    expect(meetingAddress("Great job, thank you all", members)).toEqual({ kind: "nobody" });
  });

  it("names a bot before a round in the same line", () => {
    expect(meetingAddress("Maya and Theo, one by one please", members)).toEqual({ kind: "named", botIds: ["maya", "theo"] });
  });

  it("refuses to guess between bots that share a name", () => {
    expect(meetingAddress("Maya, status?", [maya, { id: "maya-2", name: "maya" }, theo])).toEqual({ kind: "ambiguous", name: "Maya" });
    expect(meetingAddress("Is Maya there?", [maya, { id: "maya-2", name: "maya" }, theo])).toEqual({ kind: "ambiguous", name: "Maya" });
  });

  it("works for names in other scripts", () => {
    expect(meetingAddress("小明，进度怎么样？", [{ id: "xm", name: "小明" }])).toEqual({ kind: "named", botIds: ["xm"] });
    expect(meetingAddress("Ахмед, что осталось?", [{ id: "a", name: "Ахмед" }])).toEqual({ kind: "named", botIds: ["a"] });
  });

  it("answers open for an empty line", () => {
    expect(meetingAddress("  ", members)).toEqual({ kind: "open" });
  });
});

it("recognizes a clipped name for a presence check without guessing between similar names", () => {
  const orbit = { id: "o", name: "Orbit" };
  expect(meetingAddress("Is Orbi dear", [orbit, maya])).toEqual({ kind: "named", botIds: ["o"] });
  expect(meetingAddress("Is Orbi dear", [orbit, { id: "x", name: "Orbis" }])).toEqual({ kind: "open" });
  expect(meetingAddress("I spoke to Orbi yesterday", [orbit])).toEqual({ kind: "open" });
});

it.each([
  "So are there any pending", "Is there something pending?", "Is anything pending?",
  "Anything pending from me?", "Any pending tasks for me today?", "What’s pending?",
  "Do we have any open action items?", "Can you check if anyone is blocked?",
  "Does anyone have anything pending?", "Are there any blockers?", "Is there any work still pending?"
])("checks the whole room for %s", text => {
  expect(meetingAddress(text, members)).toEqual({ kind: "round" });
});

it.each(["The invoice is pending", "Any pending invoices?", "Is the design pending?",
  "Any pending tasks for Maya?", "What's pending on the launch?", "Open", "Please close the pending tasks"])
("does not broadcast %s", text => expect(meetingAddress(text, members)).toEqual({ kind: "open" }));

it("keeps a named pending-work question directed", () => {
  expect(meetingAddress("Maya, anything pending?", members)).toEqual({ kind: "named", botIds: ["maya"] });
});

it("routes long assignments past 200 characters and scopes a stand-down to the last bot", () => {
  const team = [...members, { id: "d", name: "Drew" }];
  const text = "Okay I want that Maya should collect five examples and I want Theo to review " +
    "the release notes and check all the examples for accuracy ".repeat(4) +
    "and Code Reviewer I want you to check the tests and Drew I want you to okay you should do nothing";
  expect(meetingAddress(text, team)).toMatchObject({ kind: "named", botIds: ["maya", "theo", "rev", "d"], idleIds: ["d"] });
  expect(meetingAddress("Maya send the draft to Theo and Code Reviewer please review it and Maya send it again", team))
    .toMatchObject({ kind: "named", botIds: ["maya", "rev"] });
  expect(meetingAddress("Maya write a report and Theo check it", [...team, { id: "t2", name: "Theo" }]))
    .toEqual({ kind: "ambiguous", name: "Theo" });
});
