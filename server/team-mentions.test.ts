import { describe, expect, it } from "vitest";
import { mentionablePeople } from "../shared/person-mention.ts";
import { isPeopleOnlyBotMention, isPeopleOnlyGroupMention, resolveTeamThreadOwner } from "./team-mentions.ts";

describe("team mention routing helpers", () => {
  const people = mentionablePeople([
    { key: "person:mira", name: "Mira Chen" },
    { key: "person:leo", name: "Leo Park" },
  ]);
  const departmentMembers = {
    Sales: [{ email: "mira@acme.test" }],
    Legal: [{ email: "leo@acme.test" }],
  };

  it("skips waking group bots when a teammate is @-mentioned without a bot", () => {
    expect(isPeopleOnlyGroupMention({
      text: "@Mira can you take a look before Closer runs?",
      availableMembers: [{ name: "Closer", section: "Sales" }],
      allBotNames: ["Closer"],
      explicitRoomRespondersCount: 0,
      people,
      departmentMembers,
    })).toBe(true);
  });

  it("wakes group bots when a bot or @everyone is also addressed", () => {
    expect(isPeopleOnlyGroupMention({
      text: "@Mira @Closer please draft this",
      availableMembers: [{ name: "Closer", section: "Sales" }],
      allBotNames: ["Closer"],
      explicitRoomRespondersCount: 1,
      people,
      departmentMembers,
    })).toBe(false);
    expect(isPeopleOnlyGroupMention({
      text: "@everyone @Mira heads up",
      availableMembers: [{ name: "Closer", section: "Sales" }],
      allBotNames: ["Closer"],
      explicitRoomRespondersCount: 0,
      people,
      departmentMembers,
    })).toBe(false);
  });

  it("skips waking a group bot when @Legal is mentioned in a room with no Legal bots but Legal has people", () => {
    expect(isPeopleOnlyGroupMention({
      text: "@Legal can someone sign off on this?",
      availableMembers: [{ name: "Closer", section: "Sales" }],
      allBotNames: ["Closer"],
      explicitRoomRespondersCount: 0,
      people,
      departmentMembers,
    })).toBe(true);
  });

  it("skips waking a shared bot in a 1:1 thread when only a teammate is @-mentioned, but never in a private thread or when the bot itself is tagged", () => {
    const bot = { id: "b1", name: "Closer" };
    expect(isPeopleOnlyBotMention({
      bot, isPrivateThread: false, text: "@Mira did you already send the deck?",
      allBotNames: ["Closer"], people, departmentMembers,
    })).toBe(true);
    expect(isPeopleOnlyBotMention({
      bot, isPrivateThread: true, text: "@Mira did you already send the deck?",
      allBotNames: ["Closer"], people, departmentMembers,
    })).toBe(false);
    expect(isPeopleOnlyBotMention({
      bot, isPrivateThread: false, text: "@Closer @Mira please summarize this",
      allBotNames: ["Closer"], people, departmentMembers,
    })).toBe(false);
  });

  it("resolves thread owners only from active org members", () => {
    const members = [
      { email: "mira@acme.test" },
      { email: "left@acme.test", leftAt: 1000 },
    ];
    const resolved = resolveTeamThreadOwner({ id: "mira@acme.test" }, members, () => "Mira Chen");
    expect(resolved).toMatchObject({ name: "Mira Chen", email: "mira@acme.test" });
    expect(resolveTeamThreadOwner({ id: "left@acme.test" }, members, () => "Left")).toBeNull();
    expect(resolveTeamThreadOwner({ id: "stranger@other.test" }, members, () => undefined)).toBeNull();
  });

  it("names a thread owner by the name sent with the pick when the host knows only the address", () => {
    const people = [{ email: "mira@acme.test" }];
    expect(resolveTeamThreadOwner({ id: "mira@acme.test", name: "Mira Castellanos" }, people, () => "mira@acme.test")?.name).toBe("Mira Castellanos");
    expect(resolveTeamThreadOwner({ id: "mira@acme.test", name: "Mira Castellanos" }, people, () => "Mira C.")?.name).toBe("Mira C.");
  });
});
