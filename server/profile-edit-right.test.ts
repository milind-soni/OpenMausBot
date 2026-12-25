import { describe, expect, it } from "vitest";

import type { BotAccessLevel } from "../shared/bot-access.ts";
import { personKey } from "./person-key.ts";
import { createProfileEditRight, type ProfileEditRightDeps } from "./profile-edit-right.ts";

const key = (email: string) => personKey({ id: "", email });
const LEVELS: Record<string, BotAccessLevel> = { "ada@acme.test": "edit", "bob@acme.test": "edit", "cara@acme.test": "chat" };
const [ADA, BOB, CARA] = Object.keys(LEVELS).map(key) as [string, string, string];
const BOT = { id: "b1", name: "Helpdesk" };

const refusal = (turn: Partial<ProfileEditRightDeps> = {}, everyone: BotAccessLevel = "chat") => createProfileEditRight({
  people: () => Object.keys(LEVELS).map((email) => ({ email, role: "member" })),
  level: (person) => (person ? LEVELS[person.email]! : everyone),
  writers: () => null, requester: () => null, automated: () => false, lastPerson: () => undefined, nobody: "nobody",
  ...turn,
})({ threadId: "t1", generation: "g1" }, BOT);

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

  it("leaves a routine and a bot's own work as they were", () => {
    expect(refusal({ automated: () => true, lastPerson: () => CARA })).toBeNull();
    expect(refusal({ lastPerson: () => "nobody" })).toBeNull();
    expect(refusal()).toBeNull();
  });
});
