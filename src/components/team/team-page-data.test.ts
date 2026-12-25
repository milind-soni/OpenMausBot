import { beforeEach, expect, it } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { ActivityEntry } from "@/lib/activity";
import type { Bot } from "@/state/store";
import type { UsageCapView } from "../UsageCaps";
import { historyLines, inOrder, limitText, money, ownedBy, reachOf, sharedWith, spenders, teamBots, thisMonth, typedLimit } from "./team-page-data";

const person = (name: string, role = "member") => ({ email: `${name.toLowerCase()}@acme.test`, name, role });
const ADA = person("Ada", "admin"), OLIVE = person("Olive", "owner"), BOB = person("Bob");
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

it("puts what no person started on one line, and leaves out who spent nothing", () => {
  const groups = [{ key: `user:${BOB.email}`, label: BOB.email, costUsd: 2 }, { key: "bot", label: "Bot to bot", costUsd: 3 }, { key: "routine", label: "", costUsd: 4 }, { key: "user:gone@acme.test", label: "gone@acme.test", costUsd: null }];
  expect(spenders({ groups, total: { costUsd: 9, turns: 3 }, caps: null }, [BOB]).map((one) => [one.name, one.usd])).toEqual([["Bots on their own", 7], ["Bob", 2]]);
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

it("says each change in one plain line, and the same one in a row once", () => {
  const change = (action: string, more: object = {}) => ({ type: "admin", at: "2026-12-24T09:00:00Z", who: ADA.email, what: "bots", action, ...more }) as unknown as ActivityEntry;
  const payroll = { target: { kind: "bot", id: "p", name: "Payroll" } };
  const lines = historyLines([
    change("access.update", payroll), change("access.update", payroll),
    change("owner.update", { ...payroll, after: { owner: BOB.email } }),
    change("rules.update", { target: { kind: "team-rule", id: "makeBots" } }),
    change("config.update", { changed: ["everyBotRules"] }), change("all.pause"), change("something.new"),
    { type: "approval" } as unknown as ActivityEntry,
  ], [ADA, BOB], new Date("2026-12-26T09:00:00Z"));
  expect(lines.map((line) => line.text)).toEqual([
    "Ada changed who can use Payroll", "Ada made Bob the owner of Payroll", "Ada changed who can make bots",
    "Ada changed the rules for every bot", "Ada paused all bots", "Ada changed the settings",
  ]);
  expect(lines[0]!.when).toBe("Dec 24");
});
