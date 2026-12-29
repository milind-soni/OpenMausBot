import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { at, world, type World } from "./testing/world.ts";

let w: World;
beforeEach(() => { w = world(); });
afterEach(() => w.end());
const titles = (threadId = "mailer-main") => w.said(threadId).map((said) => said.split("\n")[0]);
const lists = () => w.reads.filter((read) => read.includes("list since")).map((read) => read.split("since ")[1]);

describe("the hourly check", () => {
  it("finds what no event told of, from when watching began and never earlier", async () => {
    w.mail("Old", { at: at("09:59") });
    w.watcher();
    w.mail("Missed", { at: at("10:20") });
    await w.until("10:59");
    expect(lists()).toEqual([]);
    await w.until("11:01");
    expect(titles()).toEqual(["About Missed"]);
    expect(lists()).toEqual(["2026-12-28T09:00:00.000Z"]);
  });

  it("goes back to the last good check and ten minutes more", async () => {
    w.watcher();
    await w.until("11:00");
    w.mail("Late to the list", { at: at("10:52") });
    await w.until("12:01");
    expect(titles()).toEqual(["About Late to the list"]);
    expect(lists()).toEqual(["2026-12-28T09:00:00.000Z", "2026-12-28T09:50:00.000Z"]);
  });

  it("that fails moves nothing and is made again after 15 minutes, while events still arrive", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    w.watcher();
    w.mail("Missed", { at: at("10:20") });
    w.down.add("list");
    await w.until("11:14");
    w.arrive("Event");
    await w.seconds(10);
    expect([lists(), titles()]).toEqual([["2026-12-28T09:00:00.000Z"], ["About Event"]]);
    await w.until("11:59");
    expect(lists()).toEqual(Array.from({ length: 4 }, () => "2026-12-28T09:00:00.000Z"));
    expect(warn).toHaveBeenCalledWith("app watch: checking gmail failed: Error");
    w.down.clear();
    await w.until("12:02");
    expect(titles()).toEqual(["About Event", "About Missed"]);
    expect(lists()).toHaveLength(5);
  });

  it("one account that fails does not stop another's", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    w.watcher();
    w.watcher("second", "ca_2");
    w.mail("Missed", { at: at("10:20") }, "ca_2");
    w.down.add("ca_1");
    await w.until("11:01");
    expect(titles("second-main")).toEqual(["About Missed"]);
  });

  it("takes the newest hundred, and goes on at the next tick from where it stopped", async () => {
    w.watcher();
    w.verdict = () => "roundup";
    for (let i = 0; i < 250; i += 1) w.mail(`Mail ${i}`, { at: at("10:10") + i * 1_000 });
    await w.until("11:00");
    const known = () => w.saved().items.map((item) => Number(item.happening.title.split(" ")[1]));
    expect([known().length, Math.min(...known())]).toEqual([100, 150]);
    expect(w.saved().checks[0]).toMatchObject({ good: at("10:00") });
    await w.until("11:03");
    expect(new Set(known()).size).toBe(250);
    expect(w.saved().checks).toEqual([{ app: "gmail", accountId: "ca_1", began: at("10:00"), good: at("11:00") }]);
    expect(lists()).toHaveLength(3);
  });

  it("ends also when more than fit came in the same second", async () => {
    w.watcher();
    w.verdict = () => "nothing";
    for (let i = 0; i < 150; i += 1) w.mail(`Mail ${i}`, { at: at("10:10") });
    await w.until("11:10");
    expect(w.saved().checks[0]).not.toHaveProperty("page");
    expect(lists().length).toBeLessThan(5);
  });

  it("finds a reply in a followed conversation, also in an account nobody watches, and reads no other mail there", async () => {
    w.bot("scout", "claude", "offer");
    await w.send("scout", "offer", "t1");
    w.mail("Re: Offer", { threadId: "t1", at: at("10:20") });
    w.mail("Private", { at: at("10:21") });
    await w.until("11:01");
    expect(w.said("offer").at(-1)).toMatch(/^About Re: Offer/);
    // The answer, and what the bot had written.
    expect([w.allSaid().join().includes("Private"), w.count("decide"), w.reads.filter((read) => read.endsWith(" mail")).length]).toEqual([false, 0, 2]);
  });

  it("finds a reply to an email whose conversation nobody named, by its subject and sender", async () => {
    w.watcher();
    w.bot("scout", "claude", "offer");
    await w.send("scout", "offer", undefined);
    w.mail("RE: Offer", { threadId: "t9", at: at("10:20") });
    await w.until("11:01");
    expect([w.cards("offer").length, w.cards("mailer-main").length]).toEqual([1, 0]);
  });

  it("covers what came while the server was stopped, or its bot paused", async () => {
    w.watcher();
    await w.until("11:00");
    w.paused.add("mailer");
    w.arrive("While paused", { at: at("11:30") });
    w.time("11:31");
    await w.until("12:30");
    expect(w.allSaid()).toEqual([]);
    w.paused.clear();
    await w.until("12:32");
    w.mail("While stopped", { at: at("12:33") });
    w.time("16:00");
    w.restart();
    await w.until("16:02");
    expect(titles()).toEqual(["About While paused", "About While stopped"]);
  });

  it("takes nothing for a paused bot when another's check reads the account, and reads it for that bot when it is back", async () => {
    w.watcher();
    w.bot("scout");
    await w.send("scout", "scout-main", "t1");
    w.paused.add("mailer");
    w.mail("While paused", { at: at("10:20") });
    await w.until("13:30");
    expect([w.saved().items, w.saved().seen]).toEqual([[], []]);
    w.paused.clear();
    await w.until("13:32");
    expect(titles()).toEqual(["About While paused"]);
    const read = lists().length;
    await w.until("14:20");
    expect([titles(), lists().length]).toEqual([["About While paused"], read]);
  });

  it("does not stop when the clock was set back", async () => {
    w.watcher();
    await w.until("12:00");
    w.time("10:30");
    w.mail("Now", { at: at("10:30") });
    await w.until("10:33");
    expect(titles()).toEqual(["About Now"]);
  });

  it("ends for an account nobody listens to any more", async () => {
    w.watcher();
    await w.until("11:00");
    w.remove("mailer");
    await w.until("13:00");
    expect([lists().length, w.saved().checks]).toEqual([1, []]);
  });

  it("saves nothing of a check that ends after the setting was switched off", async () => {
    w.watcher();
    w.mail("Missed", { at: at("10:20") });
    w.onRead = (name) => { if (name.startsWith("list")) w.on = false; };
    await w.until("11:05");
    expect([w.saved().items, w.saved().seen, w.allSaid()]).toEqual([[], [], []]);
  });
  it("of four accounts due together takes one read each, whatever is saved meanwhile", async () => {
    for (const id of ["1", "2", "3", "4"]) {
      w.watcher(`bot${id}`, `ca_${id}`);
      w.mail(`Missed ${id}`, { at: at("10:20") }, `ca_${id}`);
    }
    w.onRead = (name) => { if (name.startsWith("list")) w.arrive(`Event ${w.reads.length}`); };
    await w.until("11:01");
    expect(lists()).toHaveLength(4);
    expect(w.saved().checks.map((check) => check.good)).toEqual(Array.from({ length: 4 }, () => at("11:00")));
    for (const id of ["2", "3", "4"]) expect(titles(`bot${id}-main`)).toEqual([`About Missed ${id}`]);
  });
});
