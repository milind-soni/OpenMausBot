import { describe, expect, it, vi } from "vitest";

import type { BotRecord } from "../store.ts";
import { LONG_WAIT_MS, waitedWords } from "./long-waits.ts";
import { coordinateRequestMessage, coordinateResultMessage, createAsksActingPerson, createTeammatePrompts, type TeammatePromptDeps } from "./teammate-prompts.ts";

vi.mock("../peer-roster.ts", () => ({ canManage: () => true }));

const chief = { id: "chief", name: "Clive", chiefOfStaff: true } as BotRecord;
const teammate = { id: "mira", name: "Mira" } as BotRecord;

const NOW = 10 * 24 * 60 * 60_000;

function questions(fullAccess: boolean, since = NOW - 60_000, now = NOW, over: Partial<TeammatePromptDeps> = {}): string {
  const deps = {
    now: () => now,
    store: { bots: [chief, teammate], bot: () => teammate },
    isUnattended: () => false,
    startedOutside: () => false,
    asksActingPerson: () => () => true,
    guestDriven: () => false,
    confined: () => false,
    fullAccess: () => fullAccess,
    readableFrom: () => () => true,
    waitingForPerson: (_chief: BotRecord, _teammates: readonly BotRecord[], readable: (threadId: string, botId: string) => boolean) =>
      readable("t1", "mira") ? [{ bot: "Mira", threadId: "t1", thread: "Pricing", question: "Keep the old page?", since }] : [],
    ...over,
  } as unknown as TeammatePromptDeps;
  return createTeammatePrompts(deps).questions(chief, "job");
}

describe("what a coordinate_bots call tells its sender", () => {
  it("says a one-way notice that is only queued is queued, not sent", () => {
    const said = coordinateResultMessage("none", false, ["queued"]);
    expect(said).toContain("Queued one way");
    expect(said).not.toContain("Sent one way");
  });

  it("keeps sent for a notice delivered into a running turn", () => {
    const said = coordinateResultMessage("none", false, ["injected"]);
    expect(said).toContain("Sent one way");
    expect(said).not.toContain("Queued one way");
  });

  it("says part is queued when queued and injected work are mixed", () => {
    expect(coordinateResultMessage("none", false, ["queued", "injected"])).toContain("some work is queued");
  });

  it("does not claim an unconfirmed one-way addition was delivered or tell the sender to retry", () => {
    const said = coordinateResultMessage("none", false, ["indeterminate"]);
    expect(said).toContain("unconfirmed");
    expect(said).toContain("Do not resend");
    expect(coordinateResultMessage("none", false, ["queued", "indeterminate"])).toContain("Some work is queued");
    expect(said).not.toContain("Sent one way");
  });

  it("leaves resume and poll messages alone", () => {
    expect(coordinateResultMessage("resume", false, ["queued"])).not.toContain("Queued one way");
    expect(coordinateResultMessage("poll", false, ["queued"])).toContain("assignment_status");
  });
});

describe("persisted coordinate_bots request text", () => {
  it("separates auto-prepended mentions from the brief with a blank line so block Markdown stays at column 0", () => {
    expect(coordinateRequestMessage(["Engineer"], "### Summary\n- Check the migration")).toBe(
      "@Engineer\n\n### Summary\n- Check the migration",
    );
    expect(coordinateRequestMessage(["Engineer", "QA"], "- [ ] Run tests\n- [ ] Check logs")).toBe(
      "@Engineer @QA\n\n- [ ] Run tests\n- [ ] Check logs",
    );
    expect(coordinateRequestMessage([undefined], "---\nDetails")).toBe("@Teammate\n\n---\nDetails");
  });

  it("keeps plain requests inline and starts Markdown on its own line", () => {
    expect(coordinateRequestMessage(["QA"], "Review the export")).toBe("@QA Review the export");
    expect(coordinateRequestMessage(["QA"], "Résumé")).toBe("@QA Résumé");
    for (const body of ["1. Test", "    code", "A | B\n---|---\n1 | 2", "Title\n==="]) {
      expect(coordinateRequestMessage(["QA"], body)).toBe("@QA\n\n" + body);
    }
  });

  it("avoids stacking extra blank lines and handles empty bodies or recipient lists", () => {
    expect(coordinateRequestMessage(["Engineer"], "\n\n> Quoted context")).toBe("@Engineer\n\n> Quoted context");
    expect(coordinateRequestMessage(["Engineer"], "   ")).toBe("@Engineer");
    expect(coordinateRequestMessage([], "### Summary")).toBe("### Summary");
  });
});

describe("what a Chief is told about its teammates' questions", () => {
  it("answers on its own certainty only at Full access", () => {
    expect(questions(true)).toContain("you know the answer for certain");
  });

  it("below Full access answers only when the person gave the answer or asked it to", () => {
    const told = questions(false);
    expect(told).toContain("When the person gives you an answer or asks you to answer one, send it");
    expect(told).not.toContain("for certain");
  });

  it("a question nobody answered for a day is said in one plain line the next time the person talks, never a card", () => {
    const fresh = questions(true, NOW - LONG_WAIT_MS + 1);
    expect(fresh).not.toContain("waited");
    const yesterday = questions(true, NOW - LONG_WAIT_MS);
    expect(yesterday).toContain('"waited":"since yesterday"');
    expect(yesterday).toContain("Unless you already said so in this conversation, say in one plain line of your reply");
    expect(yesterday).toContain("not a card or a new question");
    expect(questions(true, NOW - 3 * LONG_WAIT_MS - 1)).toContain('"waited":"for 3 days"');
    expect(waitedWords(NOW - 2 * LONG_WAIT_MS, NOW)).toBe("for 2 days");
  });

  it("a webhook, routine, guest or read-and-draft turn has no person behind it, whatever the bot's level", () => {
    const prompts = (over: Partial<TeammatePromptDeps>) => createTeammatePrompts({ store: { bots: [], bot: () => undefined }, isUnattended: () => false, startedOutside: () => false,
      guestDriven: () => false, confined: () => false, ...over } as unknown as TeammatePromptDeps);
    expect(prompts({}).personBehind("own", "inbox")).toBe(true);
    for (const over of [{ isUnattended: () => true }, { startedOutside: () => true }, { guestDriven: () => true }, { confined: () => true }]) {
      expect(prompts(over).personBehind("own", "inbox")).toBe(false);
    }
  });

  it("on a team, lists only the questions for the person the Chief's turn acts for", () => {
    const asked: Array<[string, string, string]> = [];
    const forOther = questions(true, NOW - 60_000, NOW, { asksActingPerson: (chiefThread) => (threadId, botId) => { asked.push([chiefThread, threadId, botId]); return false; } });
    expect(forOther).toBe("");
    expect(asked).toEqual([["job", "t1", "mira"]]);
    expect(questions(true)).toContain("Keep the old page?");
  });

  it("on a team, a question counts only for the person the Chief's turn acts for; a room's turn names them through its generation", () => {
    const asks = createAsksActingPerson({ team: true,
      requester: (threadId, generation) => (threadId === "room" ? (generation === "turn" ? "ada" : null) : threadId === "ada-chat" ? "ada" : null),
      askedPerson: (botId) => (botId === "mira" ? "ada" : botId === "fox" ? "bob" : null) });
    expect(asks("ada-chat")("t1", "mira")).toBe(true);
    expect(asks("ada-chat")("t1", "fox")).toBe(false);
    expect(asks("room", "turn")("t1", "mira")).toBe(true);
    expect(asks("room")("t1", "mira")).toBe(false);
    expect(asks("nobody")("t1", "stray")).toBe(false);
    expect(createAsksActingPerson({ team: false, requester: () => null, askedPerson: () => null })("nobody")("t1", "stray")).toBe(true);
  });

  it("a teammate's words stay in the JSON list, never loose in the sentence that tells the Chief what to do", () => {
    const told = questions(true, NOW - 2 * LONG_WAIT_MS);
    expect(told.split("Keep the old page?")).toHaveLength(2);
    expect(told.slice(told.indexOf("]. "))).not.toContain("Keep the old page?");
  });
});
