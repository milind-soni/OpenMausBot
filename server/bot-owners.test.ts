import { describe, expect, it } from "vitest";

import type { BotAccess } from "../shared/bot-access.ts";
import { forgetMember } from "./bot-owners.ts";
import type { BotRecord } from "./store.ts";

const BOB = "bob@acme.test";

function storeOf(bots: Array<Partial<BotRecord> & { id: string }>) {
  const list = bots as BotRecord[];
  return {
    get bots() { return list; },
    bot: (id: string) => list.find((bot) => bot.id === id) ?? null,
    patchBot: (id: string, patch: Partial<BotRecord>) => { const bot = list.find((one) => one.id === id)!; Object.assign(bot, patch); return bot; },
  };
}

describe("forgetMember", () => {
  it("takes a member who left off every bot's sharing and Looked after by, and their bots fall to the Admins", () => {
    const store = storeOf([
      { id: "ledger", reportsTo: BOB, createdBy: "olive@acme.test", access: { everyone: "none", people: { [BOB]: "chat", "ben@acme.test": "chat" } }, visibility: { people: [BOB, "ben@acme.test"] } },
      { id: "made", createdBy: BOB },
      { id: "listed", visibility: { people: [BOB, "@acme.test"] } },
      { id: "scout", createdBy: "olive@acme.test", reportsTo: "ada@acme.test" },
      { id: "mausbot", defaultBot: { person: BOB }, reportsTo: BOB },
    ]);
    const shared: Array<[string, BotAccess]> = [];
    const handedBack = forgetMember(store, "Bob@Acme.test", (bot, access) => { shared.push([bot.id, access]); store.patchBot(bot.id, { access }); });
    expect(handedBack.map((bot) => bot.id)).toEqual(["ledger", "made"]);
    expect(store.bot("ledger")).toMatchObject({ reportsTo: undefined, createdBy: undefined });
    expect(store.bot("made")?.createdBy).toBeUndefined();
    expect(store.bot("scout")).toMatchObject({ reportsTo: "ada@acme.test", createdBy: "olive@acme.test" });
    expect(store.bot("mausbot")?.reportsTo).toBe(BOB);
    expect(shared).toEqual([
      ["ledger", { everyone: "none", people: { "ben@acme.test": "chat" } }],
      ["listed", { everyone: "none", people: { "@acme.test": "chat" } }],
    ]);
  });

  it("takes them off a bot they no longer look after but whose list still has them, as a leave that stopped halfway left it", () => {
    const store = storeOf([{ id: "ledger", access: { everyone: "none", people: { "ben@acme.test": "chat" } }, visibility: { people: [BOB, "ben@acme.test"] } }]);
    const shared: Array<[string, BotAccess]> = [];
    expect(forgetMember(store, BOB, (bot, access) => { shared.push([bot.id, access]); })).toEqual([]);
    expect(shared).toEqual([["ledger", { everyone: "none", people: { "ben@acme.test": "chat" } }]]);
  });

  it.each([null, {}, { people: BOB }])("goes on past a bot whose stored visibility is damaged: %j", (visibility) => {
    const store = storeOf([{ id: "damaged", visibility: visibility as never }, { id: "made", createdBy: BOB }]);
    expect(forgetMember(store, BOB, () => {}).map((bot) => bot.id)).toEqual(["made"]);
  });

  it.each([{}, { people: BOB }, "nobody"])("opens no bot whose stored visibility can't be read, and still takes them off its list: %j", (visibility) => {
    const store = storeOf([{ id: "damaged", reportsTo: BOB, visibility: visibility as never, access: { everyone: "chat", people: { [BOB]: "edit", "ben@acme.test": "chat" } } }]);
    const shared: string[] = [];
    expect(forgetMember(store, BOB, (bot) => { shared.push(bot.id); }).map((bot) => bot.id)).toEqual(["damaged"]);
    expect(shared).toEqual([]);
    expect(store.bot("damaged")).toEqual({ id: "damaged", reportsTo: undefined, createdBy: undefined, visibility, access: { everyone: "chat", people: { "ben@acme.test": "chat" } } });
  });

  it("uncrowns a Chief that would be a second one in its department once nobody owns it", () => {
    const store = storeOf([
      { id: "dept-chief", section: "Sales", chiefOfStaff: true },
      { id: "bobs-chief", section: "Sales", chiefOfStaff: true, reportsTo: BOB },
    ]);
    forgetMember(store, BOB, () => {});
    expect(store.bot("bobs-chief")).toMatchObject({ chiefOfStaff: false, reportsTo: undefined });
    expect(store.bot("dept-chief")?.chiefOfStaff).toBe(true);
  });
});
