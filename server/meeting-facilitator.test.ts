import { describe, expect, it } from "vitest";
import { facilitatorPrompt, interpretMeeting, needsFacilitator } from "./meeting-facilitator.ts";
import { planMeetingLine } from "./meeting-turn.ts";
import type { MeetingRouteInput } from "./meeting-router.ts";

const team = [
  { id: "d", name: "Drew", title: "Team lead" },
  { id: "m", name: "Maya", title: "Design" },
  { id: "t", name: "Theo", title: "Backend" },
  { id: "r", name: "Ravi", title: "Sales" },
];
const input: MeetingRouteInput = {
  room: "Launch", members: team, person: "Host", history: [{speaker: "Drew", text: "I'll coordinate."}],
  line: "the one doing visuals could own the banner and for the API that's Theo then the outreach should go to sales while Drew sits this out",
};
const local = (line: string) => planMeetingLine(line, team, team, [], { kind: "member", botId: "d" });
const interpret = (line: string, turns: unknown) => interpretMeeting(JSON.stringify({ turns }), { ...input, line }, local(line));

describe("silent meeting facilitator", () => {
  it("includes the whole request, roles and recent context and excludes old lines from assignments", () => {
    const line = "design ".repeat(60) + "and sales owns the launch";
    const prompt = facilitatorPrompt({ ...input, line });
    expect(prompt).toContain("and sales owns the launch");
    expect(prompt).toContain("Backend");
    expect(prompt).toContain("I'll coordinate.");
    expect(interpret(line, [[1, "I'll coordinate."]])).toBeNull();
  });
  it("uses meaning and roles for several requests, including an acknowledgement", () => {
    expect(needsFacilitator(input, local(input.line))).toBe(true);
    const picked = interpret(input.line, [[2, "own the banner"], [3, "for the API"], [4, "the outreach"], [1, null]]);
    expect(picked?.botIds).toEqual(["m", "t", "r", "d"]);
    expect(picked?.parts.get("m")).toEqual(["own the banner"]);
    expect(picked?.idleIds).toEqual(["d"]);
  });
  it("joins repeated requests and returns an unclaimed part for a follow-up", () => {
    const picked = interpret(input.line, [[2, "own the banner"], [2, "visuals"], [0, "the outreach"]]);
    expect(picked?.botIds).toEqual(["m"]);
    expect(picked?.missing).toEqual(["the outreach"]);
    expect(picked?.parts.get("m")).toEqual(["own the banner", "visuals"]);
  });
  it("keeps explicit directions if an incomplete answer drops a bot or tries to give an idle member work", () => {
    const line = "Maya draft the brief Theo build the site Ravi research tools Drew you should do nothing";
    const picked = interpret(line, [[1, "research tools"]]);
    expect(picked).toBeNull();
    expect(local(line).responders.map(m => m.id)).toEqual(["m", "t", "r", "d"]);
    expect(local(line).idleIds).toEqual(["d"]);
    expect(interpret(line, [[2, "draft the brief"], [3, "build the site"], [4, "research tools"], [1, "do nothing"]])).toBeNull();
  });
  it("keeps the whole of a task the model quoted only the start of, unless it gave the rest to someone else", () => {
    const line = "Maya draft the brief for the launch and Theo build the site with a dark theme";
    expect(local(line).parts?.get("t")).toEqual(["build the site with a dark theme"]);
    const picked = interpret(line, [[2, "draft the brief"], [3, "build the site"]]);
    expect(picked?.parts.get("t")).toEqual(["build the site with a dark theme"]);
    expect(picked?.parts.get("m")?.[0]).toContain("draft the brief for the launch");
    const unclear = "Maya draft the brief and Theo build the site then the outreach should go to sales";
    expect(local(unclear).parts?.get("t")).toEqual(["build the site then the outreach should go to sales"]);
    const split = interpret(unclear, [[2, "draft the brief"], [3, "build the site"], [4, "the outreach"]]);
    expect(split?.parts.get("t")).toEqual(["build the site"]);
    expect(split?.parts.get("r")).toEqual(["the outreach"]);
  });
  it("does not stand down someone the line gives work to", () => {
    const line = "Maya draft the brief";
    expect(interpret(line, [[2, null]])).toBeNull();
  });
  it("quotes the line as it was said after letters that change length in lower case", () => {
    const line = "İİİİ then Maya could own the BANNER and sales could book demos";
    expect(interpret(line, [[2, "own the banner"], [4, "book demos"]])?.parts.get("m")).toEqual(["own the BANNER"]);
  });
  it("never invents work, accepts an invalid index, or combines an idle and active turn", () => {
    for (const turns of [[[5, "visuals"]], [[1, "send payment"]], [[2, "visuals"], [2, null]], [[0, null]], [["2", "visuals"]], []]) {
      expect(interpret(input.line, turns)).toBeNull();
    }
  });
});

it.each(["I want design to draft the banner and I want sales to book demos", "Team, design on the banner and sales on demos", "Design on the banner, sales on demos"])("resolves role-only assignments in %s", line => {
  expect(needsFacilitator({ ...input, line }, local(line))).toBe(true);
  const first = line.includes("draft") ? "draft the banner" : "on the banner";
  const second = line.includes("book") ? "book demos" : "on demos";
  expect(interpret(line, [[2, first], [4, second]])?.botIds).toEqual(["m", "r"]);
});

it("protects explicit rounds, clear assignments and unknown owners", () => {
  for (const line of ["One by one, give me a status and a blocker", "Maya draft the brief Theo build the site Ravi research tools Drew do nothing", "Is there anything pending?", "Maya, is it done?"]) {
    expect(needsFacilitator({ ...input, line }, local(line))).toBe(false);
  }
  const line = "I want someone to review the brief and I want Theo to write code";
  expect(interpret(line, [[2, "review the brief"], [3, "write code"]])).toBeNull();
  expect(interpret(line, [[0, "review the brief"], [3, "write code"]])?.missing).toEqual(["review the brief"]);
});
