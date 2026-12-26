import { beforeEach, expect, it } from "vitest";

import type { ActivityEntry } from "@/lib/activity";
import { setLocale } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { historyLines } from "./history-lines";

const person = (name: string, email: string) => ({ email, name, role: "member" });
const PEOPLE = [person("Ada Reyes", "ada@acme.test"), person("Bob Chen", "bob@acme.test"), person("Eve Novak", "eve@acme.test")];
const BOTS = [{ id: "p", name: "Payroll" }] as Bot[];
const NOW = new Date("2026-12-26T09:00:00Z");
const PAYROLL = { kind: "bot", id: "p", name: "Payroll" };
type Fields = { action: string; [field: string]: unknown };
const change = (fields: Fields) => ({ type: "admin", at: "2026-12-24T09:00:00Z", who: "ada@acme.test", what: "", ...fields }) as unknown as ActivityEntry;
const texts = (...entries: ActivityEntry[]) => historyLines(entries, PEOPLE, BOTS, NOW).map((line) => line.text);
const access = (before: object, after: object, action = "access.update") => change({ action, target: PAYROLL, changed: ["access"], before: { access: before }, after: { access: after } });
const limit = (after: Record<string, unknown>) => change({ action: "budget.update", changed: Object.keys(after), before: {}, after });
beforeEach(() => setLocale("en"));

it("says who a bot was given to, at which level, and who lost it", () => {
  expect(texts(access({ everyone: "none", people: {} }, { everyone: "none", people: { "bob@acme.test": "chat" } }))).toEqual(["Ada Reyes let Bob Chen use Payroll"]);
  expect(texts(access({ everyone: "none", people: { "eve@acme.test": "chat" } }, { everyone: "none", people: {} }))).toEqual(["Ada Reyes took Payroll away from Eve Novak"]);
  expect(texts(access({ everyone: "none", people: {} }, { everyone: "chat", people: {} }))).toEqual(["Ada Reyes shared Payroll with everyone"]);
  expect(texts(access({ everyone: "chat", people: {} }, { everyone: "none", people: {} }))).toEqual(["Ada Reyes stopped sharing Payroll with everyone"]);
  expect(texts(access({ everyone: "none", people: {} }, { everyone: "view", people: {} }))).toEqual(["Ada Reyes let everyone see Payroll"]);
  expect(texts(access({ everyone: "none", people: { "eve@acme.test": "view" } }, { everyone: "none", people: { "eve@acme.test": "edit", "bob@acme.test": "edit" } })))
    .toEqual(["Ada Reyes let Eve Novak and Bob Chen edit Payroll"]);
});

it("names who asked, whether they were let in or not", () => {
  expect(texts(access({ everyone: "none", people: {} }, { everyone: "none", people: { "bob@acme.test": "chat" } }, "access.allow"))).toEqual(["Ada Reyes let Bob Chen use Payroll"]);
  expect(texts(change({ action: "access.decline", target: PAYROLL, after: { asked: "eve@acme.test" } }))).toEqual(["Ada Reyes said no to Eve Novak, who asked for Payroll"]);
});

it("tells two people with one name apart by their address, on the team or gone from it", () => {
  const twins = [...PEOPLE, person("Ada Reyes", "ada.r@acme.test")];
  const lines = historyLines([
    access({ everyone: "none", people: {} }, { everyone: "none", people: { "bob@acme.test": "chat", "ada.r@acme.test": "chat" } }),
    change({ action: "bot.pause", target: PAYROLL, who: "bob.chen@acme.test" }),
  ], twins, BOTS, NOW).map((line) => line.text);
  expect(lines).toEqual(["Ada Reyes (ada@acme.test) let Bob Chen and Ada Reyes (ada.r@acme.test) use Payroll", "Bob Chen (bob.chen@acme.test) paused Payroll"]);
});

it("says the limit that was set, and nothing of how it is saved", () => {
  expect(texts(limit({ "usageCaps.server.monthlyUsd": 50, "usageCaps.stops": "everything" }))).toEqual(["Ada Reyes set the monthly limit to $50"]);
  expect(texts(limit({ "usageCaps.server.monthlyUsd": null, "usageCaps.server.dailyUsd": 5 }))).toEqual(["Ada Reyes removed the monthly limit", "Ada Reyes set the daily limit to $5"]);
  expect(texts(limit({ "usageCaps.bots.p": { dailyUsd: 2 }, "usageCaps.bots.gone": null }))).toEqual(["Ada Reyes changed Payroll's limit", "Ada Reyes changed a bot's limit"]);
  expect(texts(limit({ "usageCaps.stops": "everything" }))).toEqual(["Ada Reyes changed the spending limit"]);
});

it("tells an app being added once, however many saves it took", () => {
  const added = change({ action: "mcp.update", target: { kind: "settings" }, changed: ["mcpServers.tickets.enabled", "mcpServers.tickets.headers", "mcpServers.tickets.type", "mcpServers.tickets.url"], before: {}, after: { "mcpServers.tickets.type": "http", "mcpServers.tickets.enabled": false, "mcpServers.tickets.url": "https://t.example" } });
  const on = change({ action: "mcp.update", target: { kind: "settings" }, changed: ["mcpServers.tickets.enabled"], before: { "mcpServers.tickets.enabled": false }, after: { "mcpServers.tickets.enabled": true } });
  const each = change({ action: "mcp.update", target: { kind: "mcp", id: "tickets" }, changed: ["each person connects their own"] });
  expect(texts(on, each, added)).toEqual(["Ada Reyes added Tickets"]);
  expect(texts(on)).toEqual(["Ada Reyes turned Tickets on"]);
  expect(texts(each)).toEqual(["Ada Reyes let each person connect their own Tickets"]);
  expect(texts({ ...on, at: "2026-12-24T12:00:00Z" } as ActivityEntry, added), "a later switch is its own act").toEqual(["Ada Reyes turned Tickets on", "Ada Reyes added Tickets"]);
});

it("gives each app its own line, and tells one that was removed", () => {
  const two = change({ action: "mcp.update", target: { kind: "settings" }, changed: ["mcpServers.notes.type", "mcpServers.tickets.type"], before: { "mcpServers.notes.type": "http" }, after: { "mcpServers.tickets.type": "http" } });
  expect(texts(two)).toEqual(["Ada Reyes removed Notes", "Ada Reyes added Tickets"]);
  expect(texts(change({ action: "app.remove", target: { kind: "app", id: "gmail" } }), change({ action: "app.add", target: { kind: "app", id: "slack" } }))).toEqual(["Ada Reyes removed Gmail", "Ada Reyes added Slack"]);
});

it("says what a rule is now, in the words of its switch", () => {
  const rule = (action: string, after: object) => change({ action, target: { kind: "team-rule" }, changed: Object.keys(after), after });
  expect(texts(rule("rules.make-bots", { makeBots: "admins" }), rule("rules.connect-apps", { connectApps: "everyone" }), rule("rules.share-with-everyone", { shareWithEveryone: "admins" })))
    .toEqual(["Ada Reyes let only admins make bots", "Ada Reyes let members add new apps", "Ada Reyes let only admins share a bot with everyone"]);
});

it("says what was changed about a bot where it was one thing, and only that it changed where it was more", () => {
  const update = (changed: string[], after: object = {}) => change({ action: "bot.update", target: PAYROLL, changed, before: {}, after });
  expect(texts(update(["hidden"], { hidden: true }))).toEqual(["Ada Reyes archived Payroll"]);
  expect([texts(update(["hidden"], { hidden: false })), texts(update(["hidden"], { hidden: null }))].flat()).toEqual(["Ada Reyes restored Payroll", "Ada Reyes restored Payroll"]);
  expect(texts(update(["connectorScopes"]), update(["mcpServers"]), update(["composio", "connectorTools"]))).toEqual(["Ada Reyes changed the apps of Payroll"]);
  expect(texts(update(["soul"]), update(["modelSelection"]), update(["approvalMode", "autoApprove"]))).toEqual(["Ada Reyes changed the instructions of Payroll", "Ada Reyes changed the model of Payroll", "Ada Reyes changed when Payroll asks first"]);
  expect(texts(update(["soul", "hidden"], { hidden: true })), "not only archived").toEqual(["Ada Reyes changed Payroll"]);
  expect(texts(update(["title"]))).toEqual(["Ada Reyes changed Payroll"]);
  expect(texts(change({ action: "room.delete", target: { kind: "room", id: "r", name: "Partners" } }))).toEqual(["Ada Reyes deleted Partners"]);
});

it("leaves out the Chief nobody has used, until somebody does", () => {
  const chief = (at: number) => ({ id: "c", name: "Seedling", chiefOfStaff: true, tasks: [{ threadId: "t", title: "", createdAt: 1, updatedAt: at }] }) as unknown as Bot;
  const renamed = change({ action: "bot.update", target: { kind: "bot", id: "c", name: "Seedling" }, changed: ["name"], before: { name: "Momo" }, after: { name: "Seedling" } });
  const lines = (bot: Bot) => historyLines([renamed], PEOPLE, [...BOTS, bot], NOW).map((line) => line.text);
  expect([lines(chief(1)), lines(chief(9))]).toEqual([[], ["Ada Reyes renamed Momo to Seedling"]]);
});

it("leaves out what the app saves for itself, and says other settings one way", () => {
  expect(texts(change({ action: "config.update", changed: ["onboarding.hintsSeen"] }))).toEqual([]);
  expect(texts(change({ action: "config.update", changed: ["theme"] }), change({ action: "config.update", changed: ["language"] }))).toEqual(["Ada Reyes changed the settings"]);
  expect(texts(change({ action: "config.update", changed: ["everyBotRules"] }))).toEqual(["Ada Reyes changed the rules for every bot"]);
});

it("names an unknown person by their address, and an entry it cannot read plainly", () => {
  expect(texts(change({ action: "owner.update", target: PAYROLL, after: { owner: "new.person@acme.test" } }))).toEqual(["Ada Reyes made New Person the owner of Payroll"]);
  expect(texts(change({ action: "bot.update", target: PAYROLL, changed: ["name"], before: { name: "Pay" }, after: { name: "Payroll" } }))).toEqual(["Ada Reyes renamed Pay to Payroll"]);
  expect(texts(change({ action: "access.update", target: PAYROLL }), change({ action: "access.update", target: PAYROLL }), change({ action: "something.new" }), { type: "approval" } as unknown as ActivityEntry))
    .toEqual(["Ada Reyes changed who can use Payroll", "Ada Reyes changed the settings"]);
  expect(historyLines([change({ action: "all.pause" })], PEOPLE, BOTS, NOW)[0]).toMatchObject({ text: "Ada Reyes paused all bots", when: "Dec 24" });
});
