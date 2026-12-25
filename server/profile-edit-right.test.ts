import { describe, expect, it } from "vitest";

import type { BotAccessLevel } from "../shared/bot-access.ts";
import { personKey } from "./person-key.ts";
import { createProfileEditRight, type ProfileEditRightDeps } from "./profile-edit-right.ts";

const key = (email: string) => personKey({ id: "", email });
const LEVELS: Record<string, BotAccessLevel> = { "ada@acme.test": "edit", "bob@acme.test": "edit", "cara@acme.test": "chat" };
const [ADA, BOB, CARA] = Object.keys(LEVELS).map(key) as [string, string, string];
const TURN = { threadId: "t1", generation: "g1" };
const HELPDESK = { id: "helpdesk", name: "Helpdesk", createdBy: "bob@acme.test", access: { everyone: "chat" as const, people: {} } };
const NOTES = { id: "notes", name: "Notes", createdBy: "cara@acme.test", access: { everyone: "none" as const, people: {} } };

const right = (turn: Partial<ProfileEditRightDeps> = {}, everyone: BotAccessLevel = "chat") => createProfileEditRight({
  bot: (id) => [HELPDESK, NOTES].find((bot) => bot.id === id),
  people: () => Object.keys(LEVELS).map((email) => ({ email, role: email.startsWith("ada") ? "admin" : "member" })),
  level: (person) => (person ? LEVELS[person.email]! : everyone),
  writers: () => null, requester: () => null, automated: () => false, lastPerson: () => undefined, nobody: "nobody",
  ...turn,
});
const refusal = (turn: Partial<ProfileEditRightDeps> = {}, everyone?: BotAccessLevel) => right(turn, everyone).edit(TURN, "helpdesk");

describe("who may have a bot change its own setup", () => {
  it("lets someone who can edit the bot, and refuses someone who can only chat", () => {
    expect(refusal({ writers: () => [BOB] })).toBeNull();
    expect(refusal({ writers: () => [CARA] })).toContain("Only people who can edit Helpdesk can change this.");
  });

  it("needs it of everyone whose words are in the turn", () => {
    expect(refusal({ writers: () => [ADA, BOB] })).toBeNull();
    expect(refusal({ writers: () => [ADA, CARA] })).not.toBeNull();
  });

  it("holds a line that names no one to what everyone may do, and refuses someone who is not in the team", () => {
    expect(refusal({ writers: () => [null] })).not.toBeNull();
    expect(refusal({ writers: () => [null] }, "edit")).toBeNull();
    expect(refusal({ writers: () => [key("gone@acme.test")] })).not.toBeNull();
  });

  it("follows work handed on to the person it is for, and a later step to who last wrote", () => {
    expect(refusal({ requester: () => CARA })).not.toBeNull();
    expect(refusal({ requester: () => ADA, lastPerson: () => CARA })).toBeNull();
    expect(refusal({ lastPerson: () => CARA })).not.toBeNull();
    expect(refusal({ lastPerson: () => BOB })).toBeNull();
  });

  it("holds a Chief's setup to it for each bot it changes, and leaves the ones it makes to the team's rules", () => {
    const setup = (who: string, ...operations: Array<["create" | "update", string]>) =>
      right({ writers: () => [who] }).setup(TURN, { operations: operations.map(([action, botId]) => ({ action, botId, fields: {} })) });
    expect(setup(BOB, ["update", "helpdesk"])).toBeNull();
    expect(setup(CARA, ["create", "new"])).toBeNull();
    expect(setup(CARA, ["create", "new"], ["update", "helpdesk"])).toContain("Only people who can edit Helpdesk can change this.");
  });

  it("has a bot deleted only for an admin, or for its owner while nobody else can use it", () => {
    const remove = (who: string | null, bot: typeof HELPDESK | typeof NOTES) =>
      right({ writers: () => [who] }, "edit").setup(TURN, { operations: [], deletion: { botId: bot.id, name: bot.name, expectedRevision: "" } });
    expect([remove(ADA, HELPDESK), remove(ADA, NOTES), remove(CARA, NOTES)]).toEqual([null, null, null]);
    expect(remove(BOB, HELPDESK), "his, but shared").toContain("Only an admin can delete Helpdesk, or its owner while nobody else can use it.");
    expect([remove(BOB, NOTES), remove(CARA, HELPDESK), remove(null, HELPDESK)]).not.toContain(null);
  });

  it("leaves a routine and a bot's own work as they were", () => {
    expect(refusal({ automated: () => true, lastPerson: () => CARA })).toBeNull();
    expect(refusal({ lastPerson: () => "nobody" })).toBeNull();
    expect(refusal()).toBeNull();
  });
});
