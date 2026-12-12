import { describe, expect, it, vi } from "vitest";

import { createPersonPreference } from "./person-preference.ts";

type Turn = { threadId: string; generation: string; origin: "user" | "outside" };
const ADA = "p_ada0000000000000000000";
const scout = { id: "scout", name: "Scout" };

function make(team: boolean, requester: string | null) {
  const learn = vi.fn((_from: { botId: string; botName: string }, _texts: readonly string[], _opts?: { ownProfile?: boolean }) => 1);
  const preference = createPersonPreference<Turn>({
    team, aboutMe: { learn }, requester: () => requester, userStarted: (turn) => turn.origin === "user",
    personName: (person) => (person === ADA ? "Ada" : undefined),
  });
  return { preference, learn };
}

describe("whose About me a preference goes to", () => {
  it("on a Team Cloud, the person the turn acts for, through their own layer of the bot", () => {
    const { preference, learn } = make(true, ADA);
    const target = preference.target({ threadId: "t1", generation: "g1", origin: "outside" }, scout)!;
    expect(target.person).toBe("Ada");
    expect(target.save("Reminders go to the task app")).toBe(1);
    expect(learn).toHaveBeenCalledWith({ botId: `scout--member-${ADA}`, botName: "Scout" }, ["Reminders go to the task app"], { ownProfile: true });
  });

  it("on a Team Cloud, no one when no one person's own words began the work", () => {
    expect(make(true, null).preference.target({ threadId: "t1", generation: "g1", origin: "user" }, scout)).toBeNull();
  });

  it("elsewhere, the one person, only when their own message began the work", () => {
    const { preference, learn } = make(false, null);
    const target = preference.target({ threadId: "t1", generation: "g1", origin: "user" }, scout)!;
    expect(target.person).toBeUndefined();
    target.save("Replies in German");
    expect(learn).toHaveBeenCalledWith({ botId: "scout", botName: "Scout" }, ["Replies in German"]);
    expect(preference.target({ threadId: "t2", generation: "g2", origin: "outside" }, scout), "a routine, a webhook or an outside app").toBeNull();
  });
});

describe("whose About me a preference goes to on a self-hosted server", () => {
  const JO = "p_jo00000000000000000000";
  function selfHosted(whose: "server" | string | null) {
    const learn = vi.fn((_from: { botId: string; botName: string }, _texts: readonly string[], _opts?: { ownProfile?: boolean }) => 1);
    const preference = createPersonPreference<Turn>({
      team: false, aboutMe: { learn }, requester: () => null, userStarted: (turn) => turn.origin === "user",
      personName: () => undefined, selfHostedProfilePerson: () => whose, selfHostedName: (person) => (person === JO ? "Jo" : undefined),
    });
    return { preference, learn };
  }

  it("the member whose own conversation it is, through their own layer of the bot", () => {
    const { preference, learn } = selfHosted(JO);
    const target = preference.target({ threadId: "jo-chat", generation: "g1", origin: "user" }, scout)!;
    expect(target.person).toBe("Jo");
    expect(target.save("Replies in German")).toBe(1);
    expect(learn).toHaveBeenCalledWith({ botId: `scout--member-${JO}`, botName: "Scout" }, ["Replies in German"], { ownProfile: true });
  });

  it("the server's one About me in the owner's own conversation and in a room, exactly as before", () => {
    const { preference, learn } = selfHosted("server");
    preference.target({ threadId: "boss-chat", generation: "g1", origin: "user" }, scout)!.save("Replies in German");
    expect(learn).toHaveBeenCalledWith({ botId: "scout", botName: "Scout" }, ["Replies in German"]);
  });

  it("asks for the person's own records on a scoped save, so the server's forgotten passages do not gate it", () => {
    const { preference, learn } = selfHosted(JO);
    preference.target({ threadId: "jo-chat", generation: "g1", origin: "user" }, scout)!.save("Replies in German");
    expect(learn.mock.calls[0]![2]).toEqual({ ownProfile: true });
    const owner = selfHosted("server");
    owner.preference.target({ threadId: "boss-chat", generation: "g1", origin: "user" }, scout)!.save("Replies in German");
    expect(owner.learn.mock.calls[0]![2], "never for the server's one About me").toBeUndefined();
  });

  it("no one when no person's own message began the work, even in a member's conversation", () => {
    expect(selfHosted(JO).preference.target({ threadId: "jo-chat", generation: "g1", origin: "outside" }, scout)).toBeNull();
  });

  it("marks a person's own About me scoped, and the server's one not, so a member's save lifts none of the owner's forgets", () => {
    expect(selfHosted(JO).preference.target({ threadId: "jo-chat", generation: "g1", origin: "user" }, scout)!.scoped).toBe(true);
    expect(selfHosted("server").preference.target({ threadId: "boss-chat", generation: "g1", origin: "user" }, scout)!.scoped,
      "the server's one About me keeps its forgotten records and removed-fact identity").toBeUndefined();
    expect(make(true, ADA).preference.target({ threadId: "t1", generation: "g1", origin: "outside" }, scout)!.scoped,
      "every About me on a Team Cloud is one person's own").toBe(true);
  });
});

describe("a preference saved on a self-hosted server follows the person who asked", () => {
  const JO = "p_jo00000000000000000000";
  const BEE = "p_bee0000000000000000000";
  function asking(whose: "server" | string | null, requester: string | null) {
    const learn = vi.fn((_from: { botId: string; botName: string }, _texts: readonly string[], _opts?: { ownProfile?: boolean }) => 1);
    const asked: Array<{ threadId: string; actor: string | null; generation: string }> = [];
    const preference = createPersonPreference<Turn>({
      team: false, aboutMe: { learn }, requester: () => requester, userStarted: (turn) => turn.origin === "user",
      personName: () => undefined, selfHostedProfilePerson: (threadId, asking) => { asked.push({ threadId, ...asking }); return whose; },
      selfHostedName: () => undefined,
    });
    return { preference, learn, asked };
  }

  it("asks for the person the turn acts for, not the conversation's starter", () => {
    const { preference, asked } = asking(BEE, BEE);
    preference.target({ threadId: "jo-chat", generation: "g1", origin: "user" }, scout);
    expect(asked, "and for the generation that names the turn's own window").toEqual([{ threadId: "jo-chat", actor: BEE, generation: "g1" }]);
  });

  it("saves into the asker's own About me when they write in another person's conversation", () => {
    const { preference, learn } = asking(BEE, BEE);
    const target = preference.target({ threadId: "jo-chat", generation: "g1", origin: "user" }, scout)!;
    expect(target.scoped).toBe(true);
    target.save("Replies in German");
    expect(learn).toHaveBeenCalledWith({ botId: `scout--member-${BEE}`, botName: "Scout" }, ["Replies in German"], { ownProfile: true });
    expect(learn.mock.calls.every((call) => !call[0].botId.includes(JO)), "never the conversation starter's own layer").toBe(true);
  });

  it("saves nothing at all when the turn acts for nobody and more than one person wrote", () => {
    const { preference, learn } = asking(null, null);
    expect(preference.target({ threadId: "shared-chat", generation: "g1", origin: "user" }, scout)).toBeNull();
    expect(learn).not.toHaveBeenCalled();
  });

  it("saves to the server's one About me on the owner's own unnamed turn, whoever wrote there earlier", () => {
    const { preference, learn } = asking("server", null);
    preference.target({ threadId: "jo-wrote-earlier", generation: "g1", origin: "user" }, scout)!.save("Replies in German");
    expect(learn).toHaveBeenCalledWith({ botId: "scout", botName: "Scout" }, ["Replies in German"]);
    expect(learn.mock.calls[0]![2], "never scoped: the server's one About me keeps its forgotten records").toBeUndefined();
  });

  it("keeps the server's one About me for the owner's own turn and for a room", () => {
    const { preference, learn } = asking("server", null);
    preference.target({ threadId: "boss-chat", generation: "g1", origin: "user" }, scout)!.save("Replies in German");
    expect(learn).toHaveBeenCalledWith({ botId: "scout", botName: "Scout" }, ["Replies in German"]);
  });
});
