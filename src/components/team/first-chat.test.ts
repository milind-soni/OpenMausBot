import { afterEach, describe, expect, it } from "vitest";

import { setLocale } from "@/lib/i18n";
import { firstChatLines, readyBots, type FirstChatFacts } from "./first-chat";
import type { TeamRow } from "./list";

const facts = (over: Partial<FirstChatFacts> = {}): FirstChatFacts => ({ bot: "MausBot", team: "Acme", person: "Bob", invited: true, inviter: "Ada", ready: [], ...over });
const ready = (...names: string[]) => firstChatLines(facts({ ready: names }))[1];
afterEach(() => setLocale("en"));

describe("what a person's own MausBot says first on their team", () => {
  it("greets a new team's owner in one bubble that asks what to set up", () => {
    expect(firstChatLines(facts({ person: "Olive", invited: false }))).toEqual(["Hi Olive! I'm MausBot. Acme is ready. What should we set up first?"]);
  });

  it("tells someone invited who invited them, then what is ready", () => {
    expect(firstChatLines(facts({ ready: ["Payroll", "Prod triage"] }))).toEqual([
      "Hi Bob! I'm MausBot. Ada invited you to Acme.", "Payroll and Prod triage are ready for you. Ask me how to do anything here.",
    ]);
    expect(firstChatLines(facts({ person: "", inviter: "" }))[0]).toBe("Hi! I'm MausBot. You're in Acme now.");
  });

  it("names one, a few, or two and more", () => {
    expect(ready("Payroll")).toBe("Payroll is ready for you. Ask me how to do anything here.");
    expect(ready("A", "B", "C")).toBe("A, B, and C are ready for you. Ask me how to do anything here.");
    expect(ready("A", "B", "C", "D")).toBe("A, B and more are ready for you. Ask me how to do anything here.");
    expect(ready()).toBe("Nothing is shared with you yet. What are you working on?");
  });

  it("says who connects an AI while none answers, before it promises any help", () => {
    expect(firstChatLines(facts({ ready: ["Payroll"], aiWaitsFor: "Olive" }))[1]).toBe("I can help once Olive connects an AI for Acme.");
    expect(firstChatLines(facts({ aiWaitsFor: "" }))[1]).toBe("I can help once the owner connects an AI for Acme.");
  });

  it("never says more than two short bubbles, nor counts anything", () => {
    for (const over of [{}, { invited: false }, { ready: ["A", "B", "C", "D", "E"] }, { aiWaitsFor: "Olive" }]) {
      const lines = firstChatLines(facts(over));
      expect(lines.length).toBeLessThanOrEqual(2);
      expect(lines.join(" ")).not.toMatch(/\d|look around|—/u);
    }
  });
});

it("counts the bots a person can write to, by name, never their MausBot or one they may only look at", () => {
  const row = (name: string, over: object = {}) => ({ kind: "bot", bot: { name, yourAccess: "chat", ...over } }) as unknown as TeamRow;
  expect(readyBots([row("Prod triage"), row("MausBot", { defaultBot: {} }), row("Books", { yourAccess: "view" }), { kind: "everyone" } as unknown as TeamRow, row("Payroll")])).toEqual(["Payroll", "Prod triage"]);
});
