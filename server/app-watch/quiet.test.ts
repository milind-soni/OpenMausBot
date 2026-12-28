import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { at, world, type World } from "./testing/world.ts";

let w: World;
/** A Friday, so that three working days end on Wednesday the 30th. */
beforeEach(async () => {
  w = world({ start: "2026-12-25T15:00" });
  w.bot("scout", "claude", "offer");
});
afterEach(() => w.end());
const WEDNESDAY = "2026-12-30T09:00";
const passTo = async (local: string) => {
  // Day by day in a few ticks, not a tick a minute.
  while (Date.now() + 60 * 60_000 < at(local)) { w.time(new Date(Date.now() + 2 * 60 * 60_000).toISOString().slice(0, 16)); await w.engine.tick(); await w.seconds(10); }
  await w.until(local);
};

describe("an email nobody answered", () => {
  it("sent on Friday is offered a follow-up on Wednesday at 9:00, once, with one AI call and no urgent alert", async () => {
    w.say("offer", "Offer Dana three videos for $240");
    await w.send("scout", "offer", "t1");
    expect(w.engine.nextWakeAt()).toBe(at(WEDNESDAY));
    await passTo("2026-12-30T08:59");
    expect(w.cards("offer")).toEqual([]);
    await w.until(WEDNESDAY);
    expect(w.said("offer").at(-1)).toBe("No answer yet from dana@x.com\n\ndana@x.com: Offer\n\nAny news on Offer?");
    expect(w.prompt("quiet")).toContain("Offer Dana three videos for $240");
    expect(w.prompt("quiet")).toContain("Memory of scout");
    expect([w.alerts, w.count("quiet"), w.calls.length]).toEqual([[{ bot: "scout", threadId: "offer", title: "No answer yet from dana@x.com", urgent: false }], 1, 1]);
    expect(w.engine.nextWakeAt()).toBeNull();
    await passTo("2027-01-08T10:00");
    await w.send("scout", "offer", "t1");
    await passTo("2027-01-20T10:00");
    expect(w.cards("offer")).toHaveLength(1);
  });

  it("keeps to the person's own 9:00 when their clock changes in between", async () => {
    w.time("2027-03-25T15:00");
    await w.send("scout", "offer", "t1");
    expect(w.engine.nextWakeAt()).toBe(Date.parse("2027-03-30T07:00:00Z"));
  });

  it("names at most five, the longest quiet first, and the others the next day", async () => {
    for (let i = 1; i <= 7; i += 1) {
      await w.send("scout", i % 2 ? "offer" : "scout-main", `t${i}`, { subject: `Offer ${i}`, to: [`p${i}@x.com`] });
      await w.seconds(60);
    }
    await passTo("2026-12-30T12:00");
    expect(w.cards("scout-main")).toEqual([]);
    const said = w.said("offer").at(-1)!;
    expect(said.split("\n")[0]).toBe("No answer yet from p1@x.com and 4 more");
    expect(said.match(/p\d@x\.com: Offer \d/g)).toEqual([1, 2, 3, 4, 5].map((i) => `p${i}@x.com: Offer ${i}`));
    expect(w.engine.nextWakeAt()).toBe(at("2026-12-31T09:00"));
    await passTo("2026-12-31T09:01");
    expect(w.said("scout-main").at(-1)!.match(/p\d@x\.com: Offer \d/g)).toEqual(["p6@x.com: Offer 6", "p7@x.com: Offer 7"]);
    expect([w.count("quiet"), w.alerts.length]).toEqual([2, 2]);
  });

  it("is one message for each bot", async () => {
    w.bot("other");
    await w.send("scout", "offer", "t1");
    await w.send("other", "other-main", "t2");
    await passTo("2026-12-30T09:01");
    expect([w.cards("offer").length, w.cards("other-main").length]).toEqual([1, 1]);
  });

  it("names who has not answered when the AI fails or has none", async () => {
    await w.send("scout", "offer", "t1");
    w.answer = () => { throw new Error("down"); };
    await passTo("2026-12-30T09:01");
    expect(w.said("offer").at(-1)).toBe("No answer yet from dana@x.com\n\ndana@x.com: Offer");
  });
});

describe("a conversation that is not quiet", () => {
  it("an answer, told or found right before, ends it", async () => {
    await w.send("scout", "offer", "t1");
    await w.send("scout", "scout-main", "t2");
    w.time("2026-12-28T10:00");
    w.arrive("Re: Offer", { threadId: "t1" });
    await w.seconds(10);
    w.time("2026-12-30T08:58");
    w.mail("Re: Offer", { threadId: "t2" });
    await w.until("2026-12-30T09:05");
    expect([w.count("quiet"), w.said("offer").concat(w.said("scout-main")).filter((said) => said.startsWith("No answer"))]).toEqual([0, []]);
  });

  it("an automatic answer does not end it", async () => {
    await w.send("scout", "offer", "t1");
    w.arrive("I am away", { threadId: "t1", at: Date.now() + 1_000, headers: [{ name: "Auto-Submitted", value: "auto-replied" }] });
    await w.seconds(10);
    await passTo("2026-12-30T09:01");
    expect(w.cards("offer")).toHaveLength(1);
  });

  it("a new email by the bot, or by the person from the mail app, starts the three days again", async () => {
    await w.send("scout", "offer", "t1");
    await w.send("scout", "scout-main", "t2");
    w.time("2026-12-28T11:00");
    await w.send("scout", "offer", "t1");
    await w.seconds(60);
    w.writes("t2");
    await passTo("2026-12-30T18:00");
    expect(w.count("quiet")).toBe(0);
    await passTo("2026-12-31T09:01");
    expect(w.said("offer").at(-1)).toMatch(/^No answer yet from dana@x\.com and 1 more/);
  });

  it("one answered during the AI call is left out, and with none left there is no message", async () => {
    await w.send("scout", "offer", "t1");
    w.during = () => { w.mail("Re: Offer", { threadId: "t1", at: Date.now() }); };
    await passTo("2026-12-30T09:05");
    expect([w.count("quiet"), w.cards("offer")]).toEqual([1, []]);
  });

  it.each([
    ["the setting is switched off", () => { w.on = false; }],
    ["the bot is deleted", () => w.remove("scout")],
    ["the chat is deleted", () => w.removeChat("scout", "offer")],
    ["the bot is paused", () => { w.paused.add("scout"); }],
    ["the bot is on another account", () => { w.bots[0]!.modelSelection.instanceId = "codex"; }],
  ])("nothing is said when %s during the call", async (_what, change) => {
    await w.send("scout", "offer", "t1");
    w.during = () => change();
    await passTo("2026-12-30T09:05");
    expect([w.count("quiet"), w.cards("offer"), w.alerts]).toEqual([1, [], []]);
  });

  it("one that cannot be read is tried again later, and not every minute", async () => {
    await w.send("scout", "offer", "t1");
    w.down.add("thread");
    await passTo("2026-12-30T09:10");
    expect(w.cards("offer")).toEqual([]);
    expect(w.reads.filter((read) => read.endsWith("thread"))).toHaveLength(1);
    w.down.clear();
    await w.until("2026-12-30T09:31");
    expect(w.cards("offer")).toHaveLength(1);
  });

  it("one without a conversation id waits for a check that found no answer", async () => {
    await w.send("scout", "offer", undefined);
    w.down.add("list");
    await passTo("2026-12-30T09:05");
    expect(w.cards("offer")).toEqual([]);
    w.down.clear();
    await w.until("2026-12-30T10:05");
    expect(w.cards("offer")).toHaveLength(1);
  });

  it("after a restart it is not offered again, nor is another the same day", async () => {
    await w.send("scout", "offer", "t1");
    await passTo("2026-12-30T09:01");
    w.restart();
    await w.until("2026-12-30T10:00");
    expect(w.cards("offer")).toHaveLength(1);
  });
});
