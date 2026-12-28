import { describe, expect, it } from "vitest";

import type { BotAccessLevel } from "../shared/bot-access.ts";
import { personKey } from "./person-key.ts";
import { changesSetup, createProfileEditRight, type ProfileEditRightDeps } from "./profile-edit-right.ts";

const key = (email: string) => personKey({ id: "", email });
const LEVELS: Record<string, BotAccessLevel> = { "ada@acme.test": "edit", "bob@acme.test": "edit", "cara@acme.test": "chat" };
const [ADA, BOB, CARA] = Object.keys(LEVELS).map(key) as [string, string, string];
const TURN = { threadId: "t1", generation: "g1" };
const HELPDESK = { id: "helpdesk", name: "Helpdesk", createdBy: "bob@acme.test", access: { everyone: "chat" as const, people: {} } };
const NOTES = { id: "notes", name: "Notes", createdBy: "cara@acme.test", access: { everyone: "none" as const, people: {} } };

const right = (behind: ReadonlyArray<string | null>, more: Partial<ProfileEditRightDeps> = {}) => createProfileEditRight({
  bot: (id) => [HELPDESK, NOTES].find((bot) => bot.id === id),
  people: () => Object.keys(LEVELS).map((email) => ({ email, role: email.startsWith("ada") ? "admin" : "member" })),
  level: (person) => LEVELS[person.email]!,
  behind: () => behind, routine: () => undefined, running: () => undefined, fromOutside: () => false, ...more,
});
const refusal = (...behind: Array<string | null>) => right(behind).edit(TURN, "helpdesk");

describe("who may have a bot change its own setup", () => {
  it("lets someone who can edit the bot, and refuses someone who can only chat", () => {
    expect(refusal(BOB)).toBeNull();
    expect(refusal(CARA)).toContain("Only people who can edit Helpdesk can change this.");
  });

  it("needs it of everyone whose words are in the turn", () => {
    expect(refusal(ADA, BOB)).toBeNull();
    expect(refusal(ADA, CARA)).not.toBeNull();
  });

  it("refuses a turn no known person is behind, a line that names no one, and someone who is not in the team", () => {
    for (const behind of [[], [null], [BOB, null], [key("gone@acme.test")]]) expect(refusal(...behind)).toContain("Only people who can edit Helpdesk can change this.");
  });

  it("says whether everyone the turn works for sees a bot", () => {
    const sees = (levels: Record<string, BotAccessLevel>, ...behind: Array<string | null>) => right(behind, { level: (person) => levels[person.email] ?? "none" }).sees(TURN, "helpdesk");
    expect([sees({ "ada@acme.test": "edit", "cara@acme.test": "view" }, ADA, CARA), sees({ "ada@acme.test": "edit" }, ADA, CARA), sees({ "ada@acme.test": "edit" })]).toEqual([true, false, false]);
  });

  it("holds a Chief's setup to it for each bot it changes, and leaves the ones it makes to the team's rules", () => {
    const setup = (who: string, ...operations: Array<["create" | "update", string]>) =>
      right([who]).setup(TURN, { operations: operations.map(([action, botId]) => ({ action, botId, fields: {} })) });
    expect(setup(BOB, ["update", "helpdesk"])).toBeNull();
    expect(setup(CARA, ["create", "new"])).toBeNull();
    expect(setup(CARA, ["create", "new"], ["update", "helpdesk"])).toContain("Only people who can edit Helpdesk can change this.");
  });

  it("has a bot deleted only for an admin, or for its owner while nobody else can use it", () => {
    const remove = (who: string | null, bot: typeof HELPDESK | typeof NOTES) =>
      right([who]).setup(TURN, { operations: [], deletion: { botId: bot.id, name: bot.name, expectedRevision: "" } });
    expect([remove(ADA, HELPDESK), remove(ADA, NOTES), remove(CARA, NOTES)]).toEqual([null, null, null]);
    expect(remove(BOB, HELPDESK), "his, but shared").toContain("Only an admin can delete Helpdesk, or its owner while nobody else can use it.");
    expect([remove(BOB, NOTES), remove(CARA, HELPDESK), remove(null, HELPDESK)]).not.toContain(null);
  });

  it("requires an admin or owner for department rename, delete, or reorder in a Chief's setup", () => {
    const owner = key("olive@acme.test");
    const withOwner = (behind: Array<string | null>) => right(behind, {
      people: () => [
        { email: "olive@acme.test", role: "owner" },
        ...Object.keys(LEVELS).map((email) => ({ email, role: email.startsWith("ada") ? "admin" : "member" })),
      ],
    });
    const plans = [
      { operations: [], renameTeams: [{ from: "Old", to: "New" }] },
      { operations: [], deleteEmptyTeams: ["Old"] },
      { operations: [], sectionOrder: ["New", "Old"] },
    ];
    for (const plan of plans) {
      expect(withOwner([ADA]).setup(TURN, plan)).toBeNull();
      expect(withOwner([owner]).setup(TURN, plan)).toBeNull();
      for (const behind of [[BOB], [CARA], [ADA, BOB], [null], []]) {
        expect(withOwner(behind).setup(TURN, plan)).toContain("Only an admin can rename, delete, or reorder departments.");
      }
    }
  });

  it("says when the author of a routine may no longer use a bot it runs, and leaves one nobody known wrote or who left alone", () => {
    const barred = (author: string | null, levels: Record<string, BotAccessLevel>) => right([], { routine: () => ({ author, botIds: ["helpdesk", "notes"] }), level: (_person, botId) => levels[botId]! }).barred("r1");
    expect([barred(CARA, { helpdesk: "chat", notes: "edit" }), barred(CARA, { helpdesk: "view", notes: "edit" }), barred(CARA, { helpdesk: "edit", notes: "none" })]).toEqual([false, true, true]);
    expect([right([]).lost(CARA, "helpdesk"), right([], { level: () => "view" }).lost(CARA, "helpdesk"), right([], { level: () => "none" }).lost(null, "helpdesk")]).toEqual([false, true, false]);
    expect([barred(null, { helpdesk: "none", notes: "none" }), barred(key("gone@acme.test"), { helpdesk: "none", notes: "none" }), right([]).barred("gone")]).toEqual([false, false, false]);
  });

  describe("an automation changed by asking", () => {
    const automation = (behind: string[], routineId?: string, running?: string) => right(behind, {
      routine: (id) => (id === "caras" ? { author: CARA, botIds: ["helpdesk"] } : id === "adas" ? { author: ADA, botIds: ["helpdesk"] } : { author: null, botIds: ["helpdesk"] }),
      running: () => running, fromOutside: (id) => id === "outsides",
    }).automation(TURN, "helpdesk", { kind: "schedule", routineId });

    it("is theirs to make and change with Can use, and anyone else's only with Can edit", () => {
      expect([automation([CARA]), automation([CARA], "caras"), automation([BOB], "adas")]).toEqual([null, null, null]);
      expect(automation([CARA], "adas")).toContain("Only people who can edit Helpdesk can change this.");
      expect(automation([CARA], "nobodys")).not.toBeNull();
      expect(automation([ADA, CARA], "caras"), "Cara's own, with Ada's words in the turn").not.toBeNull();
    });

    it("is changed by a run nobody is behind only when it is that very run, or outside work wrote it", () => {
      expect([automation([]), automation([], "nobodys", "nobodys"), automation([], "outsides")]).toEqual([null, null, null]);
      expect(automation([], "nobodys", "another")).not.toBeNull();
      expect(automation([CARA], "outsides"), "a person's own words are held to what they may do").not.toBeNull();
    });

    it("needs Can edit for a webhook or an app event, which only an admin sets up on its own page", () => {
      expect(right([CARA]).automation(TURN, "helpdesk", { kind: "webhook" })).not.toBeNull();
      expect(right([BOB]).automation(TURN, "helpdesk", { kind: "app" })).toBeNull();
    });
  });

  it("names everyone a turn works for, or nobody when one of them is no member", () => {
    expect(right([ADA, CARA]).people(TURN).map(({ key: person, admin }) => [person, admin])).toEqual([[ADA, true], [CARA, false]]);
    expect([right([ADA, null]).people(TURN), right([]).people(TURN)]).toEqual([[], []]);
  });

  it("counts the tools that set a bot up for everyone, and leaves the rest alone", () => {
    expect(changesSetup("POST", "/api/internal/main-thread")).toBe(true);
    expect([changesSetup("GET", "/api/internal/folders"), changesSetup("POST", "/api/internal/folders/move")]).toEqual([false, false]);
  });
});
