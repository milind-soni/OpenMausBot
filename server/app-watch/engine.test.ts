import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { askedAbout, at, ME, world, type World } from "./testing/world.ts";

const MINUTE = 60_000;
let w: World;
beforeEach(() => { w = world(); });
afterEach(() => w.end());
const quietLog = () => vi.spyOn(console, "warn").mockImplementation(() => {});
const titles = (threadId: string) => w.said(threadId).map((said) => said.split("\n")[0]);
/** The email bot, and Scout who sent Dana an offer in the conversation "t1". */
async function mailerAndScout() {
  w.watcher("mailer");
  w.bot("scout", "claude", "offer");
  w.say("offer", "Offer Dana three videos for $240");
  await w.send("scout", "offer", "t1");
  w.alerts.length = 0;
}

describe("new mail that matters", () => {
  it("becomes one message in the chat of the bot that watches, with the answer prepared and one urgent alert", async () => {
    w.watcher("mailer", "ca_1", "gmail", { rules: ["Every invoice matters"] });
    w.say("mailer-main", "I am selling the van this week");
    w.arrive("Van price", { body: "What is your best price?" });
    expect(w.allSaid()).toEqual([]);
    await w.seconds(10);
    expect(w.said("mailer-main")).toEqual(["About Van price\n\nWhat Van price means.\n\nThanks for Van price."]);
    expect(w.alerts).toEqual([{ bot: "mailer", threadId: "mailer-main", title: "About Van price", urgent: true }]);
    expect(w.cards("mailer-main")[0]).toMatchObject({ serverCard: true, watchCard: expect.any(String) });
    expect(w.bots[0]!.tasks![0]!.unread).toBe(true);
    expect(w.calls.map((call) => call.kind)).toEqual(["decide", "write"]);
    expect(w.prompt("decide")).toContain("Every invoice matters");
    for (const known of ["What is your best price?", "I am selling the van this week", "Memory of mailer", "Monday 2026-12-28T10:00+01:00", "English"]) expect(w.prompt("write")).toContain(known);
    expect(w.saved()).toMatchObject({ items: [] });
    expect(w.saved()).not.toHaveProperty("sending");
  });

  it("is saved as told before its alert goes out, after the message is there", async () => {
    w.watcher();
    w.arrive("Van price");
    await w.seconds(10);
    expect(w.order).toEqual(["message", "alert after 0 left"]);
  });

  it("is not told when the AI says it is nothing", async () => {
    w.watcher();
    w.verdict = () => "nothing";
    w.arrive("A receipt");
    await w.until("18:05");
    expect([w.allSaid(), w.alerts, w.saved().items]).toEqual([[], [], []]);
    expect(w.calls).toHaveLength(1);
  });

  it("does nothing while the setting is off: no reads, no AI, nothing to listen to", async () => {
    w.watcher();
    w.bot("scout");
    w.on = false;
    w.arrive("Van price");
    await w.send("scout", "scout-main", "t1");
    await w.until("13:05");
    expect([w.reads, w.calls, w.allSaid(), w.engine.wanted()]).toEqual([[], [], [], []]);
    expect([w.engine.nextWakeAt(), w.engine.working(), w.engine.watches("gmail", "ca_1")]).toEqual([null, false, false]);
  });

  it("drops what was waiting when the setting is switched off, and starts afresh when it is on again", async () => {
    w.watcher();
    w.arrive("Before");
    w.on = false;
    await w.engine.tick();
    expect(w.saved().items).toEqual([]);
    w.mail("Meanwhile");
    await w.until("12:00");
    w.on = true;
    await w.until("12:01");
    await w.until("14:00");
    expect(w.allSaid()).toEqual([]);
    expect(w.reads.filter((read) => read.includes("list since"))).toEqual(["ca_1 list since 2026-12-28T11:01:00.000Z"]);
  });
});

describe("gathering", () => {
  it("events within 10 seconds share one decision call", async () => {
    w.watcher();
    w.arrive("One");
    await w.seconds(4);
    w.arrive("Two");
    await w.seconds(5);
    w.arrive("Three");
    expect(w.calls).toEqual([]);
    await w.seconds(1);
    expect(w.count("decide")).toBe(1);
    expect(askedAbout(w.prompt("decide"))).toEqual(["One", "Two", "Three"]);
    expect(titles("mailer-main")).toEqual(["About One", "About Two", "About Three"]);
    expect(w.alerts).toHaveLength(3);
  });

  it("a lost timer costs at most one tick", async () => {
    w.watcher();
    w.loseTimers = true;
    w.arrive("One");
    await w.engine.tick();
    expect(w.calls).toEqual([]);
    await w.until("10:01");
    expect(titles("mailer-main")).toEqual(["About One"]);
    w.loseTimers = false;
    w.arrive("Two");
    await w.seconds(10);
    expect(titles("mailer-main")).toHaveLength(2);
  });

  it("more than three that matter at once are one message that lists them, with one alert and no writing", async () => {
    w.watcher();
    for (const subject of ["One", "Two", "Three", "Four"]) w.arrive(subject);
    await w.seconds(10);
    expect(w.said("mailer-main")).toEqual(["Needs you now in Gmail: 4\n\nDana: One\n\nDana: Two\n\nDana: Three\n\nDana: Four"]);
    expect(w.alerts).toEqual([{ bot: "mailer", threadId: "mailer-main", title: "Needs you now in Gmail: 4", urgent: true }]);
    expect(w.count("write")).toBe(0);
  });

  it("keeps a Cloud awake from the first event until it is settled", async () => {
    w.watcher();
    expect(w.engine.working()).toBe(false);
    w.arrive("One");
    expect(w.engine.working()).toBe(true);
    const during: boolean[] = [];
    w.during = () => { during.push(w.engine.working()); };
    await w.seconds(10);
    expect([during, w.engine.working()]).toEqual([[true, true], false]);
  });

  it("asks at most ten at a time, and takes turns between the bots", async () => {
    w.watcher("mailer");
    w.watcher("second", "ca_2");
    w.verdict = () => "nothing";
    for (let i = 0; i < 25; i += 1) w.arrive(`Mail ${i}`);
    w.arrive("Other", {}, "ca_2");
    await w.seconds(10);
    expect(w.calls.map((call) => [call.botId, askedAbout(call.prompt).length])).toEqual([["mailer", 10], ["second", 1], ["mailer", 10], ["mailer", 5]]);
  });
});

describe("a reply to an email a bot sent", () => {
  it("is told at once in the chat that sent it, with no decision call, and the email bot stays silent", async () => {
    await mailerAndScout();
    w.arrive("Re: Offer", { threadId: "t1" });
    await w.seconds(10);
    expect(w.said("offer").at(-1)).toBe("About Re: Offer\n\nWhat Re: Offer means.\n\nThanks for Re: Offer.");
    expect(w.said("mailer-main")).toEqual([]);
    expect(w.calls.map((call) => [call.botId, call.kind])).toEqual([["scout", "write"]]);
    expect(w.prompt("write")).toContain("Offer Dana three videos for $240");
    expect(w.prompt("write")).toContain("dana@x.com");
    expect(w.alerts).toEqual([{ bot: "scout", threadId: "offer", title: "About Re: Offer", urgent: true }]);
    expect(w.saved().followed).toMatchObject([{ subjectId: "t1", answeredAt: expect.any(Number) }]);
  });

  it("goes on being told: a second reply is a second message", async () => {
    await mailerAndScout();
    w.arrive("Re: Offer", { threadId: "t1" });
    await w.seconds(20);
    w.arrive("Re: Offer, again", { threadId: "t1" });
    await w.seconds(10);
    expect(w.cards("offer")).toHaveLength(2);
  });

  it("is not an automatic answer, whether the event says so or only the headers read later", async () => {
    await mailerAndScout();
    const automatic = { threadId: "t1", headers: [{ name: "Auto-Submitted", value: "auto-replied" }] };
    w.arrive("I am away", automatic);
    w.event(w.mail("Away until Monday", automatic), { bare: true });
    await w.seconds(10);
    expect([w.cards("offer"), w.calls]).toEqual([[], []]);
    expect(w.saved().followed[0]).not.toHaveProperty("answeredAt");
  });
});

describe("what is read before the AI", () => {
  it("is told when a website's form sent it from another of the person's addresses, but not when the person did", async () => {
    w.aliases = ["sales@x.com"];
    w.watcher();
    for (const [i, bare] of [false, true].entries()) {
      w.arrive(`Web form ${i}`, { from: "Shop <sales@x.com>" });
      w.event(w.mail(`Offer ${i}`, { from: "sales@x.com", folder: "sent" }), { bare });
      await w.seconds(10);
    }
    expect(w.said("mailer-main").map((text) => text.split("\n")[0])).toEqual(["About Web form 0", "About Web form 1"]);
  });

  it("is the whole mail, and a newsletter whose event came without headers never reaches the AI", async () => {
    w.watcher();
    w.event(w.mail("Weekly news", { headers: [{ name: "List-Unsubscribe", value: "<x>" }] }), { bare: true });
    w.arrive("Receipts", { headers: [{ name: "Precedence", value: "bulk" }] });
    w.arrive("My own", { from: ME });
    await w.seconds(10);
    expect(w.calls).toEqual([]);
    expect(w.reads.filter((read) => read.endsWith(" mail"))).toHaveLength(2);
    expect([w.allSaid(), w.saved().items]).toEqual([[], []]);
    expect(w.saved().seen).toHaveLength(3);
  });

  it("is tried again for 30 minutes, and then the mail goes on with its preview", async () => {
    w.watcher();
    w.down.add("mail");
    w.arrive("Van price", { body: "Short preview" });
    await w.until("10:29");
    expect(w.calls).toEqual([]);
    expect(w.engine.working()).toBe(true);
    await w.until("10:32");
    expect(w.count("decide")).toBe(1);
    expect(w.prompt("decide")).toContain("Short preview");
    expect(titles("mailer-main")).toEqual(["About Van price"]);
  });

  it("holds up only the mail that cannot be read", async () => {
    w.watcher();
    let first = true;
    w.onRead = (name) => { if (name === "mail" && first) { first = false; throw new Error("once"); } };
    w.arrive("One");
    w.arrive("Two");
    await w.seconds(10);
    expect(titles("mailer-main")).toEqual(["About Two"]);
    await w.until("10:02");
    expect(titles("mailer-main")).toEqual(["About Two", "About One"]);
  });

  it("a mail the person deleted meanwhile is not told", async () => {
    w.watcher();
    w.delete(w.arrive("Van price"));
    await w.seconds(10);
    expect([w.calls, w.allSaid(), w.saved().items]).toEqual([[], [], []]);
  });
});

describe("a person who answered in between", () => {
  it("before the writing: hears nothing, and no message is written", async () => {
    await mailerAndScout();
    w.arrive("Re: Offer", { threadId: "t1" });
    await w.seconds(1);
    w.writes("t1");
    await w.seconds(10);
    expect([w.cards("offer"), w.calls, w.alerts]).toEqual([[], [], []]);
    expect(w.saved()).toMatchObject({ items: [], followed: [{ answeredAt: expect.any(Number) }] });
  });

  it("during the writing: hears nothing", async () => {
    await mailerAndScout();
    w.arrive("Re: Offer", { threadId: "t1" });
    w.during = () => { w.writes("t1"); };
    await w.seconds(10);
    expect(w.count("write")).toBe(1);
    expect([w.cards("offer"), w.alerts, w.saved().items]).toEqual([[], [], []]);
    expect(w.saved().followed[0]).toHaveProperty("answeredAt");
  });

  it("a draft in the conversation, or what they wrote before the mail came, is no answer", async () => {
    w.watcher();
    w.mail("Re: Van", { threadId: "t5", from: ME, folder: "sent" });
    await w.seconds(5);
    w.mail("Re: Van", { threadId: "t5", from: ME, folder: "drafts", at: Date.now() + MINUTE });
    w.arrive("Van price", { threadId: "t5" });
    await w.seconds(10);
    expect(titles("mailer-main")).toEqual(["About Van price"]);
  });

  it("is looked for on Outlook in its sent folder", async () => {
    w.watcher("mailer", "ca_9", "outlook");
    w.mail("Van price", { threadId: "c1", at: at("10:05") }, "ca_9");
    w.mail("Bike price", { threadId: "c2", at: at("10:06") }, "ca_9");
    await w.until("10:30");
    w.writes("c1", "ca_9");
    await w.until("11:02");
    expect(titles("mailer-main")).toEqual(["About Bike price"]);
  });

  it("a conversation that cannot be read waits with its verdict, without another decision", async () => {
    w.watcher();
    w.down.add("thread");
    w.arrive("Van price");
    await w.until("10:20");
    expect([w.count("decide"), w.count("write"), w.allSaid()]).toEqual([1, 0, []]);
    w.down.clear();
    await w.until("10:21");
    expect([w.count("decide"), titles("mailer-main")]).toEqual([1, ["About Van price"]]);
  });
});

describe("when the AI fails", () => {
  it("a write that fails, is empty or is refused becomes a plain line, never nothing", async () => {
    const answers = [() => { throw new Error("down"); }, () => "", () => "Sure!", () => JSON.stringify({ title: "Code 482913", text: "x" })];
    await mailerAndScout();
    for (const [i, answer] of answers.entries()) {
      w.answer = (kind) => (kind === "write" ? answer() : undefined);
      w.arrive(`Hello ${i}`, { from: "Bo <bo@x.com>", body: "Your code is 482913" });
      await w.seconds(20);
    }
    w.answer = (kind) => (kind === "write" ? "" : undefined);
    w.arrive("Re: Offer", { threadId: "t1" });
    await w.seconds(20);
    expect(w.said("mailer-main")).toEqual([0, 1, 2, 3].map((i) => `New email from Bo: Hello ${i}`));
    expect(w.said("offer").at(-1)).toBe("Dana answered your email: Offer");
    expect(w.alerts.map((alert) => [alert.title, alert.urgent])).toEqual([...[0, 1, 2, 3].map((i) => [`New email from Bo: Hello ${i}`, true]), ["Dana answered your email: Offer", true]]);
  });

  it("a plain line leaves out a title that gives a code away", async () => {
    w.watcher();
    w.answer = (kind) => (kind === "write" ? "" : undefined);
    w.arrive("482913 is your code", { body: "Enter it to sign in" });
    await w.seconds(10);
    expect(w.said("mailer-main")).toEqual(["New email from Dana"]);
  });

  it("a decision without an answer is asked for once more, and then the mail goes to the roundup", async () => {
    w.watcher();
    w.answer = () => { throw new Error("down"); };
    w.arrive("Van price");
    await w.until("10:05");
    expect(w.count("decide")).toBe(2);
    await w.until("13:00");
    expect(w.said("mailer-main")).toEqual(["New in Gmail: 1\n\nDana: Van price"]);
    expect(w.alerts.map((alert) => alert.urgent)).toEqual([false]);
  });

  it("one bot's failing AI does not hold up another, nor is it asked again in the same pass", async () => {
    w.watcher("mailer");
    w.watcher("second", "ca_2");
    w.answer = (_kind, _prompt, botId) => { if (botId === "mailer") throw new Error("down"); return undefined; };
    for (let i = 0; i < 15; i += 1) w.arrive(`Mail ${i}`);
    w.arrive("Other", {}, "ca_2");
    await w.seconds(10);
    expect(titles("second-main")).toEqual(["About Other"]);
    expect(w.count("decide", "mailer")).toBe(1);
  });

  it("a bot whose AI cannot be asked at all still tells, in plain words", async () => {
    await mailerAndScout();
    w.mute.add("scout");
    w.mute.add("mailer");
    w.arrive("Re: Offer", { threadId: "t1" });
    w.arrive("Van price");
    await w.until("13:00");
    expect(w.said("offer").at(-1)).toBe("Dana answered your email: Offer");
    expect(w.said("mailer-main")).toEqual(["New in Gmail: 1\n\nDana: Van price"]);
  });
});

describe("what changes during the AI call", () => {
  const during = async (change: () => void, kind: "decide" | "write" = "write") => {
    w.watcher();
    w.arrive("Van price");
    let done = false;
    w.during = (one) => { if (one === kind && !done) { done = true; change(); } };
    await w.seconds(10);
  };

  it.each(["decide", "write"] as const)("the setting is switched off (%s): nothing is said", async (kind) => {
    let reads = 0;
    await during(() => { w.on = false; reads = w.reads.length; }, kind);
    await w.until("10:05");
    expect(w.reads).toHaveLength(reads);
    expect([w.allSaid(), w.alerts, w.calls.at(-1)!.kind]).toEqual([[], [], kind]);
  });

  it.each(["decide", "write"] as const)("the bot is deleted (%s): nothing is said and nothing is left", async (kind) => {
    await during(() => w.remove("mailer"), kind);
    await w.until("10:05");
    expect([w.allSaid(), w.alerts, w.saved().items, w.saved().watches]).toEqual([[], [], [], []]);
  });

  it("the bot's chat is deleted: nothing is said", async () => {
    await during(() => w.removeChat("mailer", "mailer-main"));
    await w.until("10:05");
    expect([w.allSaid(), w.alerts, w.saved().items]).toEqual([[], [], []]);
  });

  it.each(["decide", "write"] as const)("the bot moves to another AI account (%s): that answer is not used, and the new account is asked", async (kind) => {
    await during(() => { w.bots[0]!.modelSelection.instanceId = "codex"; }, kind);
    expect(w.allSaid()).toEqual([]);
    await w.until("10:01");
    expect(titles("mailer-main")).toEqual(["About Van price"]);
    expect(w.calls.slice(-2).map((call) => call.account)).toEqual(["codex", "codex"]);
  });

  it("the bot is paused, or its chat no longer allowed: the mail waits, and is told when it may be", async () => {
    await during(() => { w.paused.add("mailer"); });
    await w.until("10:05");
    expect([w.allSaid(), w.engine.working()]).toEqual([[], false]);
    w.paused.clear();
    w.forbidden.add("mailer-main");
    await w.until("10:10");
    expect(w.allSaid()).toEqual([]);
    w.forbidden.clear();
    await w.until("10:11");
    expect(titles("mailer-main")).toEqual(["About Van price"]);
  });

  it("the watch is stopped: nothing is said", async () => {
    await during(() => {
      const { state } = w.engine;
      state.set({ ...state.get(), watches: state.get().watches.map((one) => ({ ...one, state: "stopped" as const })) });
    });
    await w.until("10:05");
    expect([w.allSaid(), w.saved().items]).toEqual([[], []]);
  });

  it("in a chat with a model on another account nothing written on the bot's own appears, only the plain line", async () => {
    w.watcher();
    w.say("mailer-main", "A private line");
    w.bots[0]!.tasks![0]!.modelSelection = { instanceId: "codex", model: "m" };
    w.arrive("Van price");
    await w.seconds(10);
    expect(w.count("write")).toBe(0);
    expect(titles("mailer-main")).toEqual(["New email from Dana: Van price"]);
  });

  it("the chat moves to another account: the text written for it is not posted there", async () => {
    await during(() => { w.bots[0]!.tasks![0]!.modelSelection = { instanceId: "codex", model: "m" }; });
    expect(titles("mailer-main")).toEqual(["New email from Dana: Van price"]);
  });
});

describe("the same mail more than once", () => {
  it("by event, by event again and in the hourly check is one message", async () => {
    w.watcher();
    const mail = w.arrive("Van price");
    w.event(mail);
    await w.seconds(10);
    w.event(mail);
    w.event(mail, { eventId: "another" });
    await w.until("12:30");
    expect(w.reads.filter((read) => read.includes("list since")).length).toBeGreaterThan(1);
    expect(titles("mailer-main")).toEqual(["About Van price"]);
    expect([w.alerts.length, w.calls.length]).toEqual([1, 2]);
  });
});

describe("a restart", () => {
  it("loses nothing that waits, is held for the morning or is in a roundup", async () => {
    w.watcher();
    w.verdict = (title) => (title === "Later" ? "roundup" : "now");
    w.time("20:59");
    w.arrive("Later");
    await w.seconds(10);
    w.time("21:30");
    w.arrive("Tonight");
    await w.seconds(10);
    w.arrive("Just now");
    w.restart();
    await w.until("2026-12-29T09:02");
    expect(w.said("mailer-main").sort()).toEqual([
      "About Just now\n\nWhat Just now means.\n\nThanks for Just now.", "About Tonight\n\nWhat Tonight means.\n\nThanks for Tonight.", "New in Gmail: 1\n\nDana: Later",
    ]);
    expect(w.alerts).toHaveLength(3);
  });

  it("in the middle of a batch tells the rest, and nothing twice", async () => {
    w.watcher();
    for (const subject of ["One", "Two", "Three"]) w.arrive(subject);
    // The second one's call never comes back.
    let writes = 0;
    const real = w.engine;
    w.onRead = (name) => (name === "thread" && w.cards("mailer-main").length === 1 && w.engine === real ? new Promise<void>(() => { writes += 1; }) : undefined);
    void w.seconds(10);
    await w.settle();
    expect([titles("mailer-main"), writes]).toEqual([["About One"], 1]);
    w.restart();
    await w.until("10:02");
    expect(titles("mailer-main")).toEqual(["About One", "About Two", "About Three"]);
    expect(w.alerts).toHaveLength(3);
  });

  it("between the message and its saving does not tell it twice", async () => {
    quietLog();
    w.watcher();
    w.arrive("Van price");
    const { appendMessage } = w.store;
    w.store.appendMessage = (threadId, message) => { const row = appendMessage(threadId, message); w.unwritable(); return row; };
    await w.seconds(10);
    w.store.appendMessage = appendMessage;
    expect(titles("mailer-main")).toEqual(["About Van price"]);
    expect(w.saved()).toMatchObject({ items: [{ stage: "waiting" }], sending: { threadId: "mailer-main" } });
    await w.until("10:03");
    w.writable();
    w.restart();
    await w.until("10:05");
    expect([titles("mailer-main"), w.alerts.length, w.saved().items]).toEqual([["About Van price"], 1, []]);
    expect(w.saved()).not.toHaveProperty("sending");
  });

  it.each([["a stop", true], ["a failed save", false]])("the alert that %s kept back goes out once, after the message is settled", async (_what, stops) => {
    quietLog();
    w.watcher();
    w.arrive("Van price");
    const { appendMessage } = w.store;
    w.store.appendMessage = (threadId, message) => { const row = appendMessage(threadId, message); w.unwritable(); return row; };
    await w.seconds(10);
    w.store.appendMessage = appendMessage;
    expect([titles("mailer-main"), w.alerts]).toEqual([["About Van price"], []]);
    w.writable();
    w.bots[0]!.tasks![0]!.unread = false;
    if (stops) w.restart();
    await w.until("10:05");
    expect(w.alerts).toEqual([{ bot: "mailer", threadId: "mailer-main", title: "About Van price", urgent: true }]);
    expect(w.order).toEqual(["message", "alert after 0 left"]);
    expect(w.bots[0]!.tasks![0]!.unread).toBe(true);
    w.restart();
    await w.until("10:07");
    expect([titles("mailer-main"), w.alerts.length]).toEqual([["About Van price"], 1]);
  });

  it("no alert goes out for a message whose chat is deleted, or once the setting is off", async () => {
    for (const change of [() => { w.removeChat("mailer", "mailer-main"); }, () => { w.on = false; }]) {
      quietLog();
      w.watcher();
      w.arrive("Van price");
      const { appendMessage } = w.store;
      w.store.appendMessage = (threadId, message) => { const row = appendMessage(threadId, message); w.unwritable(); return row; };
      await w.seconds(10);
      w.store.appendMessage = appendMessage;
      w.writable();
      change();
      w.restart();
      await w.until("10:05");
      expect([w.alerts, w.saved().items]).toEqual([[], []]);
      expect(w.saved()).not.toHaveProperty("sending");
      w.end();
      w = world();
    }
  });

  it.each(["patchTask", "wrote"] as const)("is one message and one alert, also when %s fails after it is settled", async (fails) => {
    quietLog();
    w.watcher();
    const broken = () => { throw new Error("disk full"); };
    if (fails === "wrote") w.wrote = broken;
    else w.store.patchTask = broken;
    w.arrive("Van price");
    await w.until("10:03");
    w.restart();
    await w.until("10:05");
    expect([titles("mailer-main"), w.alerts, w.saved().items]).toEqual([["About Van price"], [{ bot: "mailer", threadId: "mailer-main", title: "About Van price", urgent: true }], []]);
  });

  it("between saving that a message goes out and the message sends it", async () => {
    quietLog();
    w.watcher();
    w.arrive("Van price");
    const { appendMessage } = w.store;
    w.store.appendMessage = () => { throw new Error("stopped"); };
    await w.seconds(10);
    expect(w.saved()).toHaveProperty("sending");
    w.store.appendMessage = appendMessage;
    w.restart();
    await w.until("10:02");
    expect([titles("mailer-main"), w.alerts.length]).toEqual([["About Van price"], 1]);
  });
});

describe("switched off, as when another computer is home now", () => {
  const off = (ids = w.engine.switches().map(({ id }) => id)) => { for (const id of ids) w.engine.switchOff(id); };

  it("a watch is stopped, a follow closed, and nothing that waited or was under way is told later", async () => {
    quietLog();
    await mailerAndScout();
    w.verdict = () => "roundup";
    w.arrive("For the roundup");
    await w.seconds(10);
    w.verdict = () => "now";
    w.accounts.set("work", null);
    await w.send("scout", "offer", "t2", { account: "work" });
    w.arrive("Van price");
    w.arrive("Re: Offer", { threadId: "t1" });
    // Stopped between a message and what it settles.
    const { appendMessage } = w.store;
    w.store.appendMessage = (threadId, message) => { const row = appendMessage(threadId, message); w.unwritable(); return row; };
    await w.seconds(10);
    w.store.appendMessage = appendMessage;
    w.writable();
    w.restart();
    expect(w.saved()).toMatchObject({ items: [{ stage: "roundup" }, {}, {}], sent: [{}], sending: {} });
    const { alerts, changes } = w, said = w.allSaid(), told = alerts.length;
    expect(w.engine.switches().map(({ kind }) => kind)).toEqual(["app-watch", "app-follow", "app-follow"]);
    off();
    expect(w.saved()).toMatchObject({ watches: [{ state: "stopped" }], followed: [{ closed: true }], items: [], sent: [] });
    expect(w.saved()).not.toHaveProperty("sending");
    expect([w.engine.switches(), w.engine.wanted(), w.changes > changes]).toEqual([[], [], true]);
    w.accounts.set("work", "ca_1");
    w.arrive("Later");
    await w.until("2026-12-30T12:00");
    expect([w.allSaid(), w.alerts.length]).toEqual([said, told]);
  });

  it("only what is named: the other keeps what it waits for", async () => {
    await mailerAndScout();
    w.arrive("Van price");
    w.arrive("Re: Offer", { threadId: "t1" });
    off([w.saved().followed[0]!.id]);
    expect(w.saved()).toMatchObject({ watches: [{ state: "on" }], followed: [{ closed: true }], items: [{ happening: { title: "Van price" } }] });
    await w.seconds(10);
    expect([titles("mailer-main"), w.said("offer").length]).toEqual([["About Van price"], 1]);
  });

  it("an email that could not be saved is dropped too, and so is an account found lost at night", async () => {
    quietLog();
    w.watcher();
    w.bot("scout", "claude", "offer");
    w.time("23:30");
    w.engine.lost("ca_1");
    w.unwritable();
    await w.send("scout", "offer", "t1");
    w.writable();
    off();
    await w.until("2026-12-29T09:00");
    expect([w.allSaid(), w.saved().lost, w.saved().followed]).toEqual([[], [], []]);
  });

  it("does so with the setting off as well", () => {
    w.watcher();
    w.on = false;
    off();
    expect(w.saved().watches).toMatchObject([{ state: "stopped" }]);
  });
});

describe("a file that cannot be written", () => {
  it("receive throws with nothing half done, and the same event is taken once it can", async () => {
    quietLog();
    w.watcher();
    const mail = w.mail("Van price");
    w.unwritable();
    expect(() => w.event(mail)).toThrow();
    expect(w.engine.state.get()).toMatchObject({ items: [], seen: [] });
    await w.until("10:02");
    expect([w.calls, w.allSaid()]).toEqual([[], []]);
    w.writable();
    w.event(mail);
    await w.seconds(10);
    expect(titles("mailer-main")).toEqual(["About Van price"]);
  });

  it("stops an AI call that could not be counted", async () => {
    quietLog();
    w.watcher();
    w.arrive("Van price");
    w.unwritable();
    await w.until("10:10");
    expect([w.calls, w.allSaid()]).toEqual([[], []]);
    w.writable();
    await w.until("10:11");
    expect(titles("mailer-main")).toEqual(["About Van price"]);
  });

  it("a bot or a chat can be deleted all the same, and what is left of it is cleaned later", async () => {
    quietLog();
    await mailerAndScout();
    w.bot("extra", "claude", "side");
    await w.send("extra", "side", "t2");
    w.arrive("Re: Offer", { threadId: "t1" });
    w.unwritable();
    expect(() => { w.remove("scout"); w.removeChat("extra", "side"); }).not.toThrow();
    expect(w.engine.wanted()).toHaveLength(1);
    w.writable();
    await w.until("10:02");
    expect(w.saved().followed).toEqual([]);
    // Nobody follows it any more, so it is ordinary mail for the email bot.
    expect(titles("mailer-main")).toEqual(["About Re: Offer"]);
  });
});

describe("a chat that cannot be read", () => {
  /** A message to the first bot is half done, and its chat cannot be read. */
  async function halfDone() {
    quietLog();
    w.watcher("mailer");
    w.watcher("second", "ca_2");
    w.arrive("Van price");
    const { appendMessage, messagesFor } = w.store;
    w.store.appendMessage = () => { throw new Error("stopped"); };
    await w.seconds(10);
    w.store.appendMessage = appendMessage;
    w.store.messagesFor = (threadId) => { if (threadId === "mailer-main") throw new Error("unreadable"); return messagesFor(threadId); };
    return () => { w.store.messagesFor = messagesFor; };
  }

  it("holds up nobody's work, and the unfinished message is never written over", async () => {
    const readable = await halfDone();
    const before = w.saved().sending;
    w.arrive("Other", {}, "ca_2");
    await w.until("10:03");
    expect(w.count("decide", "second")).toBeGreaterThan(0);
    expect([w.said("second-main"), w.saved().sending]).toEqual([[], before]);
    readable();
    await w.until("10:05");
    expect([titles("mailer-main"), titles("second-main"), w.alerts.length]).toEqual([["About Van price"], ["About Other"], 2]);
  });

  it("does not stop the clean-up once the setting is off", async () => {
    await halfDone();
    w.on = false;
    await w.until("10:02");
    expect(w.saved()).toMatchObject({ items: [], checks: [{ good: 0 }, { good: 0 }] });
  });
});

describe("one bot whose AI hangs", () => {
  it("does not hold up another bot, and never has two batches at once", async () => {
    w.watcher("mailer");
    w.watcher("second", "ca_2");
    let release = () => {};
    w.onCall = (kind, botId) => (kind === "decide" && botId === "mailer" && w.count("decide", "mailer") === 1 ? new Promise<void>((done) => { release = done; }) : undefined);
    w.arrive("Stuck");
    await w.seconds(10);
    expect(w.allSaid()).toEqual([]);
    w.arrive("Other", {}, "ca_2");
    w.arrive("Next");
    await w.seconds(10);
    expect(titles("second-main")).toEqual(["About Other"]);
    await w.until("10:03");
    expect([w.count("decide", "mailer"), w.engine.working(), w.said("mailer-main")]).toEqual([1, true, []]);
    release();
    await w.settle();
    expect(titles("mailer-main")).toEqual(["About Stuck", "About Next"]);
    expect(w.engine.working()).toBe(false);
  });
});

describe("what counts as an answer of the person", () => {
  const away = { from: ME, folder: "sent" as const, headers: [{ name: "Auto-Submitted", value: "auto-replied" }] };
  it("is not the automatic answer of their own account", async () => {
    w.watcher();
    w.arrive("Van price", { threadId: "t5" });
    await w.seconds(1);
    w.mail("Re: Van price", { threadId: "t5", ...away });
    await w.seconds(10);
    expect(titles("mailer-main")).toEqual(["About Van price"]);
  });

  it("is not a later email of a bot, also one from a chat that is not followed", async () => {
    await mailerAndScout();
    w.time("22:00");
    w.arrive("Re: Offer", { threadId: "t1" });
    w.arrive("Van price", { threadId: "t5" });
    await w.until("22:30");
    await w.send("scout", "offer", "t1");
    w.forbidden.add("scout-main");
    await w.send("scout", "scout-main", "t5");
    w.restart();
    await w.until("2026-12-29T09:01");
    expect(w.said("offer").at(-1)).toMatch(/^About Re: Offer/);
    expect(titles("mailer-main")).toEqual(["About Van price"]);
  });
});

describe("what waits for a bot that may not work", () => {
  it("is dropped at once when the bot may no longer use the account, and after 30 days while it is paused", async () => {
    w.watcher("mailer");
    w.watcher("second", "ca_2");
    w.arrive("One");
    w.arrive("Two", {}, "ca_2");
    w.noAccess.add("mailer");
    w.paused.add("second");
    await w.engine.tick();
    expect(w.saved().items.map((item) => item.happening.title)).toEqual(["Two"]);
    w.time("2027-01-28T10:00");
    await w.engine.tick();
    expect(w.saved().items).toEqual([]);
  });
});

it("a save that fails after one bot's message is not forgotten by another bot's decision", async () => {
  quietLog();
  w.watcher("ann");
  w.watcher("ben", "ca_2");
  let release = () => {};
  w.onCall = (kind, botId) => (botId === "ben" && kind === "decide" ? new Promise<void>((done) => { release = done; }) : undefined);
  w.verdict = (title) => (title === "For ben" ? "nothing" : "now");
  w.arrive("For ann");
  w.arrive("For ben", {}, "ca_2");
  const { appendMessage } = w.store;
  w.store.appendMessage = (threadId, message) => { const row = appendMessage(threadId, message); w.unwritable(); return row; };
  await w.seconds(10);
  w.store.appendMessage = appendMessage;
  w.writable();
  release();
  await w.settle();
  await w.until("10:05");
  expect([titles("ann-main"), w.alerts.length, w.saved().items]).toEqual([["About For ann"], 1, []]);
  expect(w.count("write", "ann")).toBe(1);
});

it("another account's list that hangs does not hold up a bot's news", async () => {
  w.watcher("mailer");
  w.watcher("second", "ca_2");
  w.onRead = (name) => (name.startsWith("list") ? new Promise<void>(() => {}) : undefined);
  await w.until("11:01");
  w.arrive("Urgent");
  await w.seconds(10);
  expect(titles("mailer-main")).toEqual(["About Urgent"]);
  w.arrive("Next");
  await w.seconds(10);
  expect(titles("mailer-main")).toEqual(["About Urgent", "About Next"]);
});

it("a mail whose message could not be settled is not told again by the bot that writes in its conversation next", async () => {
  quietLog();
  w.watcher("ann");
  w.watcher("ben", "ca_2");
  let release = () => {};
  w.onCall = (kind, botId) => (botId === "ben" && kind === "decide" ? new Promise<void>((done) => { release = done; }) : undefined);
  w.verdict = (title) => (title === "For ben" ? "nothing" : "now");
  w.arrive("For ann", { threadId: "t5" });
  w.arrive("For ben", {}, "ca_2");
  const { appendMessage } = w.store;
  w.store.appendMessage = (threadId, message) => { const row = appendMessage(threadId, message); w.unwritable(); return row; };
  await w.seconds(10);
  w.store.appendMessage = appendMessage;
  w.writable();
  await w.send("ben", "ben-main", "t5");
  release();
  await w.settle();
  await w.until("10:05");
  expect([w.cards("ann-main").length, w.cards("ben-main").length]).toEqual([1, 0]);
});
