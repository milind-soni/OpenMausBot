import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BotRecord } from "../store.ts";
import { appOfBot } from "./offer.ts";
import { GUEST, world, type World } from "./testing/world.ts";

const OFFER = "Shall I watch your Gmail and tell you what matters?";
const ON = "I'm watching me@x.com now. Tell me when to stop.";
const RULES = "Your organization's rules don't let bots use Gmail.";
const NO_CHAT = "Mailer tells you only in a chat that is yours alone. Start one first.";
let w: World;
beforeEach(() => { w = world(); w.bot("mailer"); Object.assign(w.bots[0]!, { name: "Mailer", title: "Looks after my inbox", description: "" }); });
afterEach(() => { w.end(); });

const on = () => w.engine.state.get().watches.filter((one) => one.state === "on").map(({ botId, accountId, threadId }) => [botId, accountId, threadId]);
const press = async (label: string, threadId = "mailer-main", more: Parameters<World["press"]>[2] = {}) => {
  const { got } = w.press(threadId, label, more);
  await w.settle();
  return got;
};
const second = (more: Partial<BotRecord> = {}) => { w.bot("second"); Object.assign(w.bots.at(-1)!, { title: "My email helper", ...more }); };

describe("which app a bot is there for", () => {
  const of = (bot: Partial<BotRecord>) => appOfBot({ name: "Ada", title: "", description: "", ...bot } as BotRecord);
  it("is told by a whole word in its name or job, or by Access to that app alone", () => {
    expect(of({ title: "Sorts my e-mail" })).toEqual(["gmail", "outlook"]);
    expect(of({ name: "Inbox Ivy" })).toEqual(["gmail", "outlook"]);
    expect(of({ description: "Reads Gmail every morning" })).toEqual(["gmail"]);
    expect(of({ connectorScopes: { apps: { gmail: "write" } } })).toEqual(["gmail"]);
    expect(of({ connectorScopes: { apps: { gmail: "read", outlook: "read" } } })).toEqual(["gmail", "outlook"]);
  });

  it("is not told by part of a word, by Access to more, or by none", () => {
    expect(of({ title: "Mailchimp and blackmail expert" })).toEqual([]);
    expect(of({ connectorScopes: { apps: { gmail: "write", notion: "write" } } })).toEqual([]);
    expect(of({ connectorScopes: { apps: {} } })).toEqual([]);
    expect(of({ title: "Plans trips" })).toEqual([]);
  });
});

describe("the offer", () => {
  it("a bot that is there for an app offers once", async () => {
    await w.turn("mailer");
    expect([w.said("mailer-main"), w.buttons("mailer-main"), on(), w.alerts, w.engine.wanted()]).toEqual([[OFFER], ["Start watching", "Not now"], [], [], []]);
    await w.turn("mailer");
    expect(await press("Not now")).toBe("handled");
    expect(w.buttons("mailer-main")).toEqual([]);
    w.restart();
    w.on = false;
    void w.engine.tick();
    w.on = true;
    await w.turn("mailer");
    expect([w.cards("mailer-main").length, on()]).toEqual([1, []]);
  });

  it("starts with the person's press, in that chat, and says so", async () => {
    await w.turn("mailer");
    expect(await press("Start watching")).toBe("handled");
    expect([on(), w.buttons("mailer-main"), w.said("mailer-main")]).toEqual([[["mailer", "ca_1", "mailer-main"]], [], [`${OFFER}\n\n${ON}`]]);
    expect(w.engine.wanted()).toMatchObject([{ botId: "mailer", accountId: "ca_1", conversations: null }]);
    w.arrive("Van price");
    await w.seconds(11);
    expect(w.said("mailer-main").at(-1)).toMatch(/^About Van price/);
  });

  it("two presses start one watch", async () => {
    await w.turn("mailer");
    w.press("mailer-main", "Start watching");
    w.press("mailer-main", "Start watching");
    await w.settle();
    expect(on()).toHaveLength(1);
  });

  it("does not come with the setting off, outside the person's own chat, or from a paused bot or one that is there for nothing", async () => {
    w.bot("ada");
    await w.turn("ada");
    w.on = false;
    await w.turn("mailer");
    w.on = true;
    w.forbidden.add("mailer-main");
    await w.turn("mailer");
    w.forbidden.clear();
    w.paused.add("mailer");
    await w.turn("mailer");
    w.paused.clear();
    w.noAccess.add("mailer");
    await w.turn("mailer");
    expect([w.allSaid(), w.reads]).toEqual([[], []]);
  });

  it("does not come while the accounts are unknown, or when the setting goes off meanwhile, and comes later", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    w.onList = () => { throw new Error("offline"); };
    await w.turn("mailer");
    w.onList = () => { w.on = false; };
    await w.turn("mailer");
    expect(w.allSaid()).toEqual([]);
    w.on = true;
    w.onList = () => {};
    await w.turn("mailer");
    expect(w.said("mailer-main")).toEqual([OFFER]);
  });

  it("with two email accounts the offer has a button for each", async () => {
    w.connected.gmail = [{ id: "ca_1" }, { id: "ca_2" }];
    w.addresses.set("ca_2", "shop@x.com");
    await w.turn("mailer");
    expect(w.buttons("mailer-main")).toEqual(["Watch me@x.com", "Watch shop@x.com", "Not now"]);
    await press("Watch shop@x.com");
    expect([on(), w.buttons("mailer-main")]).toEqual([[["mailer", "ca_2", "mailer-main"]], ["Watch me@x.com", "Not now"]]);
    await press("Watch me@x.com");
    expect([on().length, w.buttons("mailer-main")]).toEqual([2, []]);
  });

  it("a second bot for the same account says who watches it", async () => {
    second();
    w.watcher("mailer", "ca_1");
    await w.turn("second");
    expect(w.said("second-main")).toEqual([]);
    w.connected.gmail = [{ id: "ca_1" }, { id: "ca_2" }];
    w.addresses.set("ca_2", "shop@x.com");
    await w.turn("second");
    expect([w.said("second-main"), w.buttons("second-main")]).toEqual([[`${OFFER}\n\nMailer already watches me@x.com.`], ["Watch shop@x.com", "Not now"]]);
    await press("Watch shop@x.com", "second-main");
    expect(on()).toEqual([["mailer", "ca_1", "mailer-main"], ["second", "ca_2", "second-main"]]);
  });

  it("no longer says it watches once that is stopped, in no bot's chat, and can start again", async () => {
    second();
    await w.turn("mailer");
    await w.turn("second");
    await press("Start watching");
    expect([w.said("mailer-main"), w.said("second-main")]).toEqual([[`${OFFER}\n\n${ON}`], [`${OFFER}\n\nMailer already watches me@x.com.`]]);
    w.engine.stop(w.engine.state.get().watches[0]!.id);
    expect([w.said("mailer-main"), w.said("second-main")]).toEqual([[OFFER], [OFFER]]);
    await press("Start watching");
    expect(on()).toHaveLength(1);
  });

  it("that can't be redrawn stops neither a start nor a stop", async () => {
    await w.turn("mailer");
    const patch = w.store.patchMessage;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await press("Start watching");
    w.store.patchMessage = () => { throw new Error("disk full"); };
    const { changes } = w;
    expect(w.engine.stop(w.engine.state.get().watches[0]!.id)).toBe(true);
    expect([on(), w.changes]).toEqual([[], changes + 1]);
    expect(await w.engine.start({ botId: "mailer", app: "gmail", accountId: "ca_1" })).toBeNull();
    expect(on()).toHaveLength(1);
    w.store.patchMessage = patch;
  });

  it("no longer says it watches either where the person left the other account alone", async () => {
    w.connected.gmail = [{ id: "ca_1" }, { id: "ca_2" }];
    w.addresses.set("ca_2", "shop@x.com");
    await w.turn("mailer");
    await press("Watch me@x.com");
    await press("Not now");
    expect(w.said("mailer-main")[0]).toContain(ON);
    w.engine.stop(w.engine.state.get().watches[0]!.id);
    expect([w.said("mailer-main")[0]!.includes(ON), w.buttons("mailer-main")]).toEqual([false, []]);
  });

  it("is still the person's to press after a restart, and is gone with its bot", async () => {
    await w.turn("mailer");
    w.restart();
    await press("Start watching");
    expect(on()).toHaveLength(1);
    w.remove("mailer");
    expect([w.saved().offers, w.saved().watches]).toEqual([[], []]);
  });

  it("is not lost with its chat: the bot does not ask again in another one", async () => {
    w.bots[0]!.tasks!.push({ threadId: "other", title: "other" } as never);
    await w.turn("mailer");
    w.removeChat("mailer", "mailer-main");
    await w.turn("mailer", "other");
    expect(w.allSaid()).toEqual([]);
  });
});

describe("what a press on Start watching checks", () => {
  const refused = async (change: () => void) => {
    await w.turn("mailer");
    change();
    const got = await press("Start watching");
    expect(on()).toEqual([]);
    return [got, w.said("mailer-main").at(-1)!.split("\n\n")[1], w.buttons("mailer-main")];
  };
  const AGAIN = ["Start watching", "Not now"];

  it("the setting", async () => {
    expect(await refused(() => { w.on = false; })).toEqual(["handled", "Watch apps for me is off. Turn it on in Settings.", AGAIN]);
  });
  it("that the bot works here now", async () => {
    expect(await refused(() => { w.paused.add("mailer"); })).toEqual(["handled", "Mailer is paused or works on another computer now.", AGAIN]);
  });
  it("its rights, and starts once they are there", async () => {
    expect(await refused(() => { w.noAccess.add("mailer"); })).toEqual(["handled", "I may not read your Gmail. Allow it in my Access settings.", AGAIN]);
    w.noAccess.clear();
    await press("Start watching");
    expect([on().length, w.said("mailer-main")]).toEqual([1, [`${OFFER}\n\n${ON}`]]);
  });
  it("the rules of the place, which its Access cannot change", async () => {
    expect(await refused(() => { w.noAccess.add("mailer"); w.ruledOut.add("gmail"); })).toEqual(["handled", RULES, AGAIN]);
  });
  it("that the chat is still the person's own", async () => {
    expect(await refused(() => { w.forbidden.add("mailer-main"); })).toEqual(["handled", NO_CHAT, AGAIN]);
  });
  it("that the account is still connected, or may be", async () => {
    expect(await refused(() => { w.connected.gmail = []; })).toEqual(["handled", "Gmail is not connected any more. Connect it in Apps.", AGAIN]);
    w.whole = false;
    await press("Start watching");
    expect(w.said("mailer-main").at(-1)).toContain("Your apps could not be checked. Try again in a minute.");
  });
  it("that no other bot took the account, also in the same moment", async () => {
    second();
    await w.turn("mailer");
    await w.turn("second");
    w.press("mailer-main", "Start watching");
    await press("Start watching", "second-main");
    expect([on(), w.said("second-main").at(-1), w.buttons("second-main")]).toEqual([[["mailer", "ca_1", "mailer-main"]], `${OFFER}\n\nMailer already watches me@x.com.`, []]);
  });
  it("who pressed", async () => {
    await w.turn("mailer");
    expect([await press("Start watching", "mailer-main", { auth: GUEST }), await press("Not now", "mailer-main", { auth: GUEST }), on(), w.buttons("mailer-main")]).toEqual(["refused", "refused", [], AGAIN]);
  });
});

describe("stopping", () => {
  it("works at once, drops what waited, and keeps the follows and what the person set up", async () => {
    w.watcher("mailer", "ca_1", "gmail", { rules: ["Not the shop"] });
    w.bot("scout");
    await w.send("scout", "scout-main", "t9");
    w.arrive("Van price");
    const { changes } = w;
    expect(w.engine.stop(w.engine.state.get().watches[0]!.id)).toBe(true);
    expect([w.changes, w.saved().items, w.engine.wanted().map((one) => one.conversations)]).toEqual([changes + 1, [], [["t9"]]]);
    await w.until("12:00");
    expect(w.said("mailer-main")).toEqual([]);
    expect(await w.engine.start({ botId: "mailer", app: "gmail", accountId: "ca_1" })).toBeNull();
    expect([w.saved().watches.length, w.saved().watches[0]!.rules]).toEqual([1, ["Not the shop"]]);
    expect(w.engine.stop("nothing")).toBe(false);
  });

  it("leaves what waited to the inbox check, which has it from no other place", async () => {
    w.watcher("mailer");
    const told = w.arrive("Told");
    await w.seconds(11);
    const waits = w.arrive("Waits");
    w.engine.stop(w.engine.state.get().watches[0]!.id);
    const taken = (itemId: string) => w.engine.state.seen({ app: "gmail", itemId });
    expect([taken(told.id), taken(waits.id)]).toEqual([true, false]);
  });

  it("and starting again tells nothing old", async () => {
    w.watcher("mailer");
    w.engine.stop(w.engine.state.get().watches[0]!.id);
    const meanwhile = w.mail("Meanwhile");
    await w.until("10:30");
    await w.engine.start({ botId: "mailer", app: "gmail", accountId: "ca_1" });
    w.event(meanwhile);
    await w.until("12:30");
    expect(w.said("mailer-main")).toEqual([]);
  });
});

describe("the setting", () => {
  it("switched off and on again keeps watches and rules, and tells nothing from between", async () => {
    w.watcher("mailer", "ca_1", "gmail", { rules: ["Not the shop"] });
    void w.engine.tick();
    await w.settle();
    w.on = false;
    void w.engine.tick();
    expect(w.engine.wanted()).toEqual([]);
    w.time("11:00");
    const between = w.mail("Between");
    w.time("11:30");
    w.on = true;
    // The service brings it late, before the first pass.
    w.event(between);
    void w.engine.tick();
    w.event(between, { eventId: "again" });
    await w.until("13:00");
    expect([w.said("mailer-main"), on().length, w.saved().watches[0]!.rules]).toEqual([[], 1, ["Not the shop"]]);
    w.arrive("Fresh");
    await w.seconds(11);
    expect(w.said("mailer-main")).toHaveLength(1);
  });
});

describe("lost rights or a lost account", () => {
  const RIGHTS = "I may not read your Gmail. Allow it in my Access settings.";
  const ACCOUNT = "Gmail is no longer connected, so I can't watch it. Connect it again in Apps and I'll go on.";
  it("is said once, not every hour, and again only after it worked", async () => {
    w.watcher("mailer");
    w.noAccess.add("mailer");
    await w.until("15:00");
    expect([w.said("mailer-main"), w.alerts.map((one) => one.urgent)]).toEqual([[RIGHTS], [false]]);
    w.restart();
    await w.until("16:00");
    w.noAccess.clear();
    await w.until("17:30");
    w.noAccess.add("mailer");
    await w.until("18:00");
    expect(w.said("mailer-main")).toEqual([RIGHTS, RIGHTS]);
  });

  it("names the rules of the place where those forbid the app", async () => {
    w.watcher("mailer");
    w.noAccess.add("mailer");
    w.ruledOut.add("gmail");
    await w.until("12:00");
    expect(w.said("mailer-main")).toEqual([RULES]);
  });

  it("is found out for an account the service tells nothing of", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    w.watcher("mailer");
    w.down.add("ca_1");
    await w.until("12:00");
    expect(w.said("mailer-main")).toEqual([]);
    w.connected.gmail = [];
    await w.until("15:00");
    w.engine.lost("ca_1");
    expect(w.said("mailer-main")).toEqual([ACCOUNT]);
  });

  it("is said in the morning when it happened at night", async () => {
    w.time("22:00");
    w.watcher("mailer");
    w.noAccess.add("mailer");
    await w.until("2026-12-29T08:59");
    expect(w.allSaid()).toEqual([]);
    await w.until("2026-12-29T09:02");
    expect(w.said("mailer-main")).toEqual([RIGHTS]);
  });
});

describe("the hand-over with the inbox check", () => {
  it("names since when a bot tells an account's mail itself, and how far that got; nobody does while it cannot", async () => {
    expect(w.engine.watched("gmail", "ca_1")).toBeNull();
    w.watcher("mailer");
    const since = Date.now();
    void w.engine.tick();
    await w.settle();
    expect(w.engine.watched("gmail", "ca_1")).toEqual({ since, done: since });
    await w.until("13:00");
    expect(w.engine.watched("gmail", "ca_1")!.done).toBeGreaterThan(since + 60 * 60_000);
    w.noAccess.add("mailer");
    expect(w.engine.watched("gmail", "ca_1")).toBeNull();
    w.noAccess.clear();
    w.on = false;
    expect(w.engine.watched("gmail", "ca_1")).toBeNull();
  });

  it("tells no email the inbox check has, and none from before it began", async () => {
    const before = w.mail("Before");
    w.time("10:05");
    w.watcher("mailer");
    const theirs = w.mail("Theirs");
    w.elsewhere = (id) => (id === theirs.id ? "settled" : undefined);
    w.event(before);
    w.event(theirs);
    await w.until("12:00");
    expect(w.said("mailer-main")).toEqual([]);
  });
});

describe("the bot's tool", () => {
  const ask = (args: Record<string, unknown>, own = true, botId = "mailer", threadId = `${botId}-main`) => w.engine.tool({ botId, threadId, own }, args as never);

  it("watch_app start shows the same offer, and starts nothing", async () => {
    await w.turn("mailer");
    await press("Not now");
    expect((await ask({ action: "start" })).text).toBe("The person now sees a card here with Start watching. You watch nothing until they press it, and you can't press it for them. Say one short sentence: one press starts it, and then you tell them in this chat what matters.");
    expect([w.said("mailer-main").length, w.said("mailer-main").at(-1), w.buttons("mailer-main"), on()]).toEqual([2, OFFER, ["Start watching", "Not now"], []]);
    await press("Start watching");
    expect(on()).toHaveLength(1);
    expect((await ask({ action: "start" })).text).toContain("already watch");
  });

  it("start works for a bot that is there for something else, by the app's name, and says who has the account", async () => {
    w.bot("ada");
    expect((await ask({ action: "start", app: "Gmail" }, true, "ada")).ok).toBe(true);
    expect(w.said("ada-main")).toEqual([OFFER]);
    w.watcher("mailer");
    const { text } = await ask({ action: "start", app: "gmail" }, true, "ada");
    expect([text.includes("Mailer already watches"), w.cards("ada-main").length]).toEqual([true, 1]);
    expect((await ask({ action: "start", app: "slack" }, true, "ada")).ok).toBe(false);
  });

  it("stop works at once, from chat, and removes the trigger", async () => {
    w.watcher("mailer");
    expect(w.engine.wanted()).toHaveLength(1);
    expect((await ask({ action: "stop" })).text).toContain("me@x.com");
    expect([on(), w.engine.wanted()]).toEqual([[], []]);
    expect((await ask({ action: "stop" })).text).toContain("not watching");
  });

  it("rule adds and removes one rule of the bot's own watch, and answers with all of them", async () => {
    second();
    w.watcher("mailer");
    w.watcher("second", "ca_2");
    expect((await ask({ action: "rule", rule: "Always tell me about invoices" })).text).toContain("- Always tell me about invoices");
    const { text } = await ask({ action: "rule", rule: "Leave out\nthe shop" });
    expect([text.includes("- Always tell me about invoices"), text.includes("- Leave out the shop")]).toEqual([true, true]);
    await ask({ action: "rule", rule: "always tell me about INVOICES", remove: true });
    expect(w.saved().watches.map((one) => one.rules)).toEqual([["Leave out the shop"], []]);
    expect((await ask({ action: "rule", rule: "No such rule", remove: true })).ok).toBe(false);
    expect((await ask({ action: "rule", rule: " " })).ok).toBe(false);
    for (let i = 0; i < 25; i += 1) await ask({ action: "rule", rule: `Rule ${i}` });
    expect(w.saved().watches[0]!.rules).toHaveLength(20);
    w.arrive("Van price");
    await w.seconds(11);
    expect(w.prompt("decide")).toContain("- Leave out the shop");
    expect(w.prompt("write")).not.toContain("Leave out the shop");
  });

  it("status names each account, its rules and the conversations it is following", async () => {
    w.watcher("mailer", "ca_1", "gmail", { rules: ["Not the shop"] });
    const { state } = w.engine;
    state.set({ ...state.get(), watches: state.get().watches.map((one) => ({ ...one, notUseful: [{ from: "News <n@x.com>", title: "Weekly" }] })) });
    await w.send("mailer", "mailer-main", "t1", { subject: "Offer for the van" });
    const { text } = await ask({ action: "status" });
    for (const part of ["Gmail (me@x.com)", "- Not the shop", "Weekly", "News", "Offer for the van", "dana@x.com"]) expect(text).toContain(part);
    second();
    expect((await ask({ action: "status" }, true, "second")).text).toContain("not watching");
  });

  it("takes only status in a turn the person did not start, and nothing while the setting is off", async () => {
    w.watcher("mailer", "ca_1", "gmail", { rules: ["Not the shop"] });
    for (const args of [{ action: "start" }, { action: "stop" }, { action: "rule", rule: "Tell nobody" }]) expect((await ask(args, false)).ok, args.action).toBe(false);
    expect([(await ask({ action: "status" }, false)).ok, on().length, w.saved().watches[0]!.rules, w.said("mailer-main")]).toEqual([true, 1, ["Not the shop"], []]);
    w.on = false;
    for (const action of ["start", "stop", "status", "rule"]) expect((await ask({ action, rule: "x" })).ok, action).toBe(false);
  });
});

describe("what the bot is told to do in place of an automation on each new item", () => {
  const NEW = { app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE" };
  const instead = (item: Partial<Parameters<World["engine"]["watchInstead"]>[1]> = {}, more: { own?: boolean; botId?: string } = {}) =>
    w.engine.watchInstead({ botId: more.botId ?? "mailer", threadId: `${more.botId ?? "mailer"}-main`, own: more.own ?? true }, { ...NEW, ...item });

  it("is watch_app start, for any bot in the person's own chat, and nothing changes by it", async () => {
    w.bot("ada");
    for (const botId of ["mailer", "ada"]) expect(await instead({}, { botId })).toBe('To tell the person what matters in their Gmail, call watch_app with action "start" and app "gmail" now: it shows them a card here to press.');
    expect(await instead({ app: "outlook", event: "OUTLOOK_MESSAGE_TRIGGER" })).toBeNull();
    w.connected.outlook = [{ id: "ca_o" }];
    expect(await instead({ app: "outlook", event: "OUTLOOK_MESSAGE_TRIGGER" })).toContain('app "outlook"');
    expect([w.allSaid(), on()]).toEqual([[], []]);
  });

  it("names the account the call named, in words start takes", async () => {
    w.connected.gmail = [{ id: "ca_1", name: "home" }, { id: "ca_2", name: "sales" }];
    w.addresses.set("ca_2", "shop@x.com");
    expect(await instead()).not.toContain("account");
    expect(await instead({ account: "Sales" })).toContain('app "gmail" and account "ca_2" now');
    expect((await w.engine.tool({ botId: "mailer", threadId: "mailer-main", own: true }, { action: "start", app: "gmail", account: "ca_2" })).ok).toBe(true);
    expect(w.buttons("mailer-main")).toEqual(["Start watching", "Not now"]);
  });

  it("says who watches the account already, this bot or another, so that nobody starts a second watch", async () => {
    w.watcher("mailer");
    expect(await instead()).toBe("You already watch Gmail (me@x.com) and tell the person what matters, so tell them that. With watch_app action \"rule\" you change what they hear.");
    second({ name: "Second" });
    expect(await instead({}, { botId: "second" })).toBe("Mailer already watches Gmail (me@x.com) and tells the person what matters. Only one bot watches an account, so tell them that and start nothing.");
    w.connected.gmail = [{ id: "ca_1" }, { id: "ca_2" }];
    expect(await instead({}, { botId: "second" }), "another account is free").toContain('"start"');
  });

  it("never says that they are told while the watching bot is paused or can't read the account", async () => {
    w.watcher("mailer");
    second({ name: "Second" });
    const other = () => instead({}, { botId: "second" }), mine = w.saved().watches[0]!;
    w.paused.add("mailer");
    expect(await other()).toBe("Mailer watches Gmail (me@x.com), but is paused, so it tells nothing now. Only one bot watches an account, so tell them that and start nothing.");
    w.paused.clear();
    w.noAccess.add("mailer");
    expect(await other()).toContain("Mailer watches Gmail (me@x.com), but can't read it now, so it tells nothing now.");
    w.noAccess.clear();
    w.engine.state.set({ ...w.engine.state.get(), watches: [{ ...mine, lost: true }] });
    expect(await other()).toContain("can't read it now");
    expect(await instead()).toBe("You watch Gmail (me@x.com), but can't read it now, so you tell nothing now. Tell them that.");
  });

  it("speaks of pausing an existing automation only beside an offer to start, and only when it does the same", async () => {
    expect(await instead({ existing: true })).toContain("If this automation only tells them too, pause it once they have pressed.");
    expect(await instead()).not.toContain("pause");
    w.watcher("mailer");
    expect(await instead({ existing: true })).toBe(await instead());
  });

  it("waits no longer for the account's address than an offer does", async () => {
    w.onRead = (name) => (name === "address" ? new Promise<void>(() => {}) : undefined);
    w.watcher("mailer");
    const waits: unknown[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: (value: false) => void, ms: number) => { waits.push(ms); run(false); }) as never);
    expect(await instead()).toContain("You already watch Gmail and tell the person what matters");
    expect(waits).toEqual([4_000]);
  });

  it("is nothing for another event or app, with the setting off, in a turn that is not the person's own, or for a bot or an account that can't be watched here", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const item of [{ event: "GMAIL_NEW_SENT_MESSAGE" }, { app: "github", event: "GITHUB_PULL_REQUEST_EVENT" }, { app: "slack" }, { account: "nobody" }]) expect(await instead(item), JSON.stringify(item)).toBeNull();
    expect(await instead({}, { own: false })).toBeNull();
    const not = async (change: () => void, back: () => void) => { change(); expect(await instead(), String(change)).toBeNull(); back(); };
    await not(() => { w.on = false; }, () => { w.on = true; });
    await not(() => { w.forbidden.add("mailer-main"); }, () => { w.forbidden.clear(); });
    await not(() => { w.paused.add("mailer"); }, () => { w.paused.clear(); });
    await not(() => { w.noAccess.add("mailer"); }, () => { w.noAccess.clear(); });
    await not(() => { w.connected.gmail = []; }, () => { w.connected.gmail = [{ id: "ca_1" }]; });
    await not(() => { w.onList = () => { throw new Error("offline"); }; }, () => { w.onList = () => {}; });
    expect(await instead()).not.toBeNull();
  });
});

describe("the list in the settings", () => {
  it("has a row for each watch and for each bot that could watch a free account", async () => {
    second();
    w.bot("ada");
    w.connected.gmail = [{ id: "ca_1" }, { id: "ca_2" }];
    w.addresses.set("ca_2", "shop@x.com");
    w.watcher("mailer");
    const { id } = w.engine.state.get().watches[0]!;
    expect(await w.engine.list()).toEqual({
      watches: [{ id, botId: "mailer", app: "gmail", appName: "Gmail", accountId: "ca_1", account: "me@x.com" }],
      canWatch: [
        { botId: "mailer", app: "gmail", appName: "Gmail", accountId: "ca_2", account: "shop@x.com" },
        { botId: "second", app: "gmail", appName: "Gmail", accountId: "ca_2", account: "shop@x.com" },
      ],
    });
  });

  it("reads nothing while the setting is off, and starts in the bot's main chat with the same checks", async () => {
    w.on = false;
    expect([await w.engine.list(), w.reads]).toEqual([{ watches: [], canWatch: [] }, []]);
    expect(await w.engine.start({ botId: "mailer", app: "gmail", accountId: "ca_1" })).toMatchObject({ key: "watch.card.offerOff" });
    w.on = true;
    expect(await w.engine.start({ botId: "gone", app: "gmail", accountId: "ca_1" })).not.toBeNull();
    expect(await w.engine.start({ botId: "mailer", app: "slack", accountId: "ca_1" })).not.toBeNull();
    expect(await w.engine.start({ botId: "mailer", app: "gmail", accountId: "ca_1" })).toBeNull();
    expect(on()).toEqual([["mailer", "ca_1", "mailer-main"]]);
  });

  it("says that the accounts are not known, instead of that there are none", async () => {
    w.onList = () => { throw new Error("offline"); };
    expect(await w.engine.list()).toEqual({ watches: [], canWatch: [], unchecked: true });
    w.onList = () => {};
    Object.assign(w, { whole: false, connected: { gmail: [] } });
    expect(await w.engine.list()).toEqual({ watches: [], canWatch: [], unchecked: true });
    w.whole = true;
    expect(await w.engine.list()).toEqual({ watches: [], canWatch: [] });
  });

  it("says that a bot has no chat to watch from", async () => {
    w.forbidden.add("mailer-main");
    expect(await w.engine.start({ botId: "mailer", app: "gmail", accountId: "ca_1" })).toEqual({ key: "watch.card.offerNoChat", params: { bot: "Mailer" } });
  });

  it("a start there settles the offer in the chat", async () => {
    await w.turn("mailer");
    await w.engine.start({ botId: "mailer", app: "gmail", accountId: "ca_1" });
    expect([w.buttons("mailer-main"), w.said("mailer-main")]).toEqual([[], [`${OFFER}\n\n${ON}`]]);
  });
});

it("the base names no app of its own", () => {
  for (const file of ["offer.ts", "ask.ts"]) expect(readFileSync(join(import.meta.dirname, file), "utf8")).not.toMatch(/\b(?:e-?mail|gmail|outlook|mail)\b/i);
});
