import { beforeEach, expect, it } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import type { UsageCapView } from "../UsageCaps";
import { bySpending, inOrder, limitText, money, ownedBy, reachOf, sharedWith, spentAlone, teamBots, thisMonth, typedLimit } from "./team-page-data";

const person = (name: string, role = "member") => ({ email: `${name.toLowerCase()}@acme.test`, name, role });
const ADA = person("Ada", "admin"), OLIVE = person("Olive", "owner"), BOB = person("Bob"), CARA = person("Cara");
const bot = (fields: object) => ({ id: "one", name: "One", createdBy: ADA.email, access: { everyone: "none", people: {} }, ...fields }) as unknown as Bot;
beforeEach(() => setLocale("en"));

it("takes the higher of what everyone, a department and a name give", () => {
  const members = { Support: [{ id: "Bob", name: "Bob", email: "Bob@acme.test" }] };
  expect(reachOf(bot({}), BOB.email, {})).toEqual({ level: "none", inherited: "none", owner: false });
  expect(reachOf(bot({ access: { everyone: "view", people: { [BOB.email]: "edit" } } }), BOB.email, {})).toEqual({ level: "edit", inherited: "view", owner: false });
  expect(reachOf(bot({ section: "Support" }), BOB.email, members)).toEqual({ level: "chat", inherited: "chat", owner: false, department: "Support" });
  expect(reachOf(bot({ section: "Support" }), BOB.email, { Support: [{ id: "Bob", name: "Bob", email: BOB.email, lead: true }] })).toMatchObject({ level: "edit", department: "Support" });
  expect(reachOf(bot({ section: "Support", access: { everyone: "chat", people: {} } }), BOB.email, members)).toEqual({ level: "chat", inherited: "chat", owner: false });
  expect(reachOf(bot({}), ADA.email, {})).toMatchObject({ level: "edit", owner: true });
});

it("counts each person a bot is shared with once, and never its owner", () => {
  const members = { Support: [{ id: "Bob", name: "Bob", email: BOB.email }, { id: "Ada", name: "Ada", email: ADA.email }] };
  expect(sharedWith(bot({ section: "Support", access: { everyone: "none", people: { [BOB.email]: "view" } } }), members)).toBe("1 person");
  expect(sharedWith(bot({}), members)).toBe("Not shared");
  expect(sharedWith(bot({ access: { everyone: "view", people: {} } }), {})).toBe("Everyone");
});

it("leaves out hidden bots, each person's own MausBot and the Chief nobody has used", () => {
  const chief = (at: number) => bot({ id: "chief", name: "Chief", createdBy: undefined, chiefOfStaff: true, tasks: [{ threadId: "t", title: "", createdAt: 1, updatedAt: at }] });
  expect([teamBots([chief(1)]), teamBots([chief(9)])].map((bots) => bots.length)).toEqual([0, 1]);
  expect(teamBots([bot({ id: "b", name: "B" }), bot({ id: "a", name: "A" }), bot({ id: "h", hidden: true }), bot({ id: "m", defaultBot: { person: BOB.email } })]).map((one) => one.id)).toEqual(["a", "b"]);
  expect(inOrder([BOB, ADA, OLIVE]).map((one) => one.name)).toEqual(["Olive", "Ada", "Bob"]);
});

it("counts an archived bot among what a person leaves behind, not one that moved away", () => {
  const bots = [bot({ id: "a", name: "A" }), bot({ id: "old", name: "Old", hidden: true }), bot({ id: "gone", name: "Gone", hidden: true, movedTo: { state: "moved" } }), bot({ id: "bobs", createdBy: BOB.email }), bot({ id: "given", name: "Given", createdBy: BOB.email, reportsTo: ADA.email }), bot({ id: "m", defaultBot: { person: ADA.email } })];
  expect(ownedBy(bots, ADA.email).map((one) => one.id)).toEqual(["a", "given", "old"]);
});

it("writes dollars with cents until a hundred", () => {
  expect([0.001, 4.6, 15, 86.4, 1234.5].map(money)).toEqual(["$0.01", "$4.60", "$15", "$86.40", "$1,235"]);
});

it("adds up what no person started, and nothing a person did", () => {
  const groups = [{ key: `user:${BOB.email}`, label: BOB.email, costUsd: 2 }, { key: "bot", label: "Bot to bot", costUsd: 3 }, { key: "routine", label: "", costUsd: 4 }, { key: "token", label: "", costUsd: null }];
  expect(spentAlone({ groups, total: { costUsd: 9, turns: 3 }, caps: null })).toBe(7);
  expect(spentAlone({ groups: groups.slice(0, 1), total: { costUsd: 2, turns: 1 }, caps: null })).toBe(0);
  expect(spentAlone(null)).toBe(0);
});

it("puts who spent most first, and who spent nothing after them in the usual order", () => {
  const cost = (who: typeof BOB, costUsd: number | null) => ({ key: `user:${who.email}`, label: who.email, costUsd });
  const usage = { groups: [cost(ADA, 1), cost(BOB, 52.18), cost(CARA, null)], total: { costUsd: 53.18, turns: 2 }, caps: null };
  expect(bySpending([CARA, ADA, OLIVE, BOB], usage).map((one) => one.name)).toEqual(["Bob", "Ada", "Olive", "Cara"]);
  expect(bySpending([CARA, ADA, OLIVE, BOB], null).map((one) => one.name)).toEqual(["Olive", "Ada", "Bob", "Cara"]);
});

it("counts the month as the limit does", () => {
  expect(thisMonth(new Date("2026-12-31T23:30:00-05:00"))).toEqual({ from: "2027-01-01", to: "2027-01-01" });
});

it("reads an amount as it is typed", () => {
  expect(["", "0", "200", "$1,250.50", " 20 ", "-5", "many"].map(typedLimit)).toEqual([0, 0, 200, 1250.5, 20, null, null]);
});

it("says the team's limits in words", () => {
  const caps = (server: object, more: object = {}) => ({ stops: "everything", server, bots: {}, env: { stops: false, server: [] }, caps: [], ...more }) as unknown as UsageCapView;
  expect(limitText(caps({}))).toBe("No limit");
  expect(limitText(caps({ monthlyUsd: 200, dailyUsd: 20 }))).toBe("$200 a month, $20 a day");
  expect(limitText(caps({}, { env: { stops: false, server: ["monthlyUsd"], values: { server: { monthlyUsd: 50 } } } }))).toBe("$50 a month");
  expect(limitText(caps({ dailyTokens: 5 }, { caps: [{}] }))).toBe("No team limit");
});
