// An account whose sign-in ran out and that was connected again: the service gives it a new id.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { seenKey } from "./state.ts";
import { ME, world, type World } from "./testing/world.ts";

let w: World;
beforeEach(() => { w = world(); vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { w.end(); });

const titles = (threadId = "mailer-main") => w.said(threadId).map((text) => text.split("\n")[0]!).filter((one) => one.startsWith("About "));
const told = (subject: string) => w.allSaid().join("\n").split(`About ${subject}`).length - 1;
const LOST = "Gmail is no longer connected, so I can't watch it. Connect it again in Apps and I'll go on.";
const AGAIN = "Gmail is no longer connected, so I can't watch it. Once it is connected again in Apps, tell me to watch it.";
const watches = () => w.engine.state.get().watches.map(({ botId, accountId, state, lost }) => [botId, accountId, state, ...(lost ? ["lost"] : [])]);

/** The sign-in runs out. */
const expires = (id = "ca_1") => { w.expire(id); };
/** The same mailbox under a new id, with what came meanwhile. */
function connects(id = "ca_2", address = ME): void {
  w.connected.gmail = [...w.connected.gmail!, { id }];
  w.addresses.set(id, address);
}

describe("an account that is connected again", () => {
  it("goes on with its rules, and what came in between is told once", async () => {
    w.watcher("mailer", "ca_1", "gmail", { rules: ["Never tell me about parking."] });
    await w.seconds(5);
    w.arrive("Before", { id: "b" });
    await w.seconds(10);
    expires();
    await w.until("12:00");
    expect([w.said("mailer-main").slice(-1), watches()]).toEqual([[LOST], [["mailer", "ca_1", "on", "lost"]]]);
    connects();
    w.mail("Before", { id: "b", at: Date.now() - 119 * 60_000 }, "ca_2");
    w.mail("Meanwhile", {}, "ca_2");
    const changes = w.changes;
    await w.until("12:20");
    expect(w.engine.state.get().watches).toMatchObject([{ accountId: "ca_2", state: "on", rules: ["Never tell me about parking."], address: ME }]);
    expect(w.engine.state.get().watches[0]).not.toHaveProperty("lost");
    expect([told("Before"), told("Meanwhile")]).toEqual([1, 1]);
    // The service listens to the new one.
    expect([w.engine.wanted().map((one) => one.accountId), w.changes > changes]).toEqual([["ca_2"], true]);
    w.arrive("After", {}, "ca_2");
    await w.until("14:00");
    expect([told("Before"), told("Meanwhile"), told("After"), w.said("mailer-main").filter((one) => one === LOST).length]).toEqual([1, 1, 1, 1]);
  });

  it("tells what came before the service told of the new one as soon as it does, once", async () => {
    w.watcher();
    await w.until("10:02");
    expires();
    connects();
    await w.engine.goOn();
    expect(watches()).toEqual([["mailer", "ca_2", "on"]]);
    // No event: the service listened to neither.
    const missed = w.mail("Meanwhile", {}, "ca_2");
    await w.until("10:05");
    expect(told("Meanwhile")).toBe(0);
    w.engine.listens(w.engine.wanted()[0]!);
    await w.settle();
    await w.seconds(10);
    expect(told("Meanwhile")).toBe(1);
    w.event(missed, { accountId: "ca_2" });
    await w.until("11:30");
    expect(told("Meanwhile")).toBe(1);
  });

  it("brings the answer to an email a bot sent, once and in its chat, and Send on an older message goes out there", async () => {
    w.bot("scout", "claude", "offer");
    await w.send("scout", "offer", "t1");
    await w.send("scout", "offer", "t2", { subject: "Second" });
    await w.until("10:02");
    const answer = { id: "r2", threadId: "t2", at: Date.now() };
    w.mail("Re: Second", answer, "ca_2");
    w.arrive("Re: Second", answer);
    await w.seconds(10);
    expires();
    await w.until("11:20");
    connects();
    w.mail("Re: Offer", { threadId: "t1" }, "ca_2");
    await w.until("12:40");
    expect(titles("offer")).toEqual(["About Re: Second", "About Re: Offer"]);
    expect(w.engine.state.get().followed.map((one) => one.accountId)).toEqual(["ca_2", "ca_2"]);
    w.press("offer", "Send");
    await w.settle();
    expect(w.sends).toMatchObject([{ accountId: "ca_2", args: { thread_id: "t1" } }]);
  });

  it("keeps what waited for the morning", async () => {
    w.time("22:00");
    w.watcher();
    await w.seconds(5);
    w.verdict = () => "roundup";
    w.arrive("At night", { id: "n" });
    await w.seconds(10);
    expires();
    connects();
    w.mail("At night", { id: "n", at: Date.now() - 10_000 }, "ca_2");
    await w.engine.goOn();
    expect(w.engine.state.get()).toMatchObject({ items: [{ stage: "roundup", happening: { accountId: "ca_2" } }], seen: [seenKey({ app: "gmail", accountId: "ca_2", itemId: "n" })] });
    await w.until("2026-12-29T10:30");
    expect(w.allSaid().join("\n").split("At night")).toHaveLength(2);
  });

  it("is told of at most 30 days back", async () => {
    w.watcher();
    await w.until("10:01");
    expires();
    vi.setSystemTime(Date.now() + 40 * 24 * 60 * 60_000);
    connects();
    await w.engine.goOn();
    expect(w.engine.state.get().checks).toMatchObject([{ accountId: "ca_2", good: Date.now() - 30 * 24 * 60 * 60_000 }]);
  });

  it("tells and reads nothing of what came while the setting was off, also when it goes on before anything else", async () => {
    w.watcher();
    w.bot("scout", "claude", "offer");
    await w.send("scout", "offer", "t1");
    await w.until("11:20");
    w.on = false;
    await w.until("11:30");
    expires();
    connects();
    w.mail("While off", {}, "ca_2");
    w.mail("Re: Offer", { threadId: "t1" }, "ca_2");
    await w.until("12:30");
    w.on = true;
    w.reads.length = 0;
    await w.engine.goOn();
    expect(watches()).toEqual([["mailer", "ca_2", "on"]]);
    await w.until("15:00");
    expect([told("While off"), told("Re: Offer"), w.calls, w.reads.filter((read) => read === "ca_2 mail")]).toEqual([0, 0, [], []]);
    w.mail("After", {}, "ca_2");
    await w.until("16:10");
    expect(told("After")).toBe(1);
  });

  it("stays on when this bot watched the new one already, and had stopped the old one", async () => {
    w.connected.gmail = [{ id: "ca_1" }, { id: "ca_2" }];
    w.watcher("mailer", "ca_1", "gmail", { rules: ["Never tell me about parking."] });
    w.bots[0]!.tasks!.push({ threadId: "newer", title: "newer" } as never);
    await w.seconds(5);
    w.engine.stop("w-mailer-ca_1");
    expect(await w.engine.start({ botId: "mailer", app: "gmail", accountId: "ca_2", threadId: "newer" })).toBeNull();
    expires();
    await w.engine.goOn();
    expect(w.engine.state.get().watches).toMatchObject([{ accountId: "ca_2", threadId: "newer", state: "on", rules: ["Never tell me about parking."] }]);
    w.arrive("After", {}, "ca_2");
    await w.seconds(10);
    expect(told("After")).toBe(1);
  });

  it("stays on when the person started it while its address could not be read", async () => {
    w.watcher();
    await w.seconds(5);
    w.engine.stop("w-mailer-ca_1");
    expires();
    connects();
    w.down.add("address");
    expect(await w.engine.start({ botId: "mailer", app: "gmail", accountId: "ca_2" })).toBeNull();
    w.down.clear();
    await w.engine.goOn();
    expect(watches()).toEqual([["mailer", "ca_2", "on"]]);
  });

  it("goes on at once when the person looks at the list or presses Start watching", async () => {
    w.watcher();
    await w.until("11:20");
    expires();
    connects();
    expect((await w.engine.list()).watches).toMatchObject([{ accountId: "ca_2", account: ME }]);
    expires("ca_2");
    connects("ca_3");
    expect(await w.engine.start({ botId: "mailer", app: "gmail", accountId: "ca_3" })).toBeNull();
    expect(watches()).toEqual([["mailer", "ca_3", "on"]]);
  });

  it("moves nothing while it cannot be told", async () => {
    w.watcher();
    await w.seconds(5);
    expires();
    connects();
    w.whole = false;
    await w.engine.goOn();
    w.whole = true;
    w.down.add("ca_2");
    await w.engine.goOn();
    w.down.delete("ca_2");
    w.on = false;
    await w.engine.goOn();
    w.on = true;
    w.noAccess.add("mailer");
    await w.engine.goOn();
    expect(watches()).toEqual([["mailer", "ca_1", "on"]]);
    w.noAccess.clear();
    await w.engine.goOn();
    expect(watches()).toEqual([["mailer", "ca_2", "on"]]);
  });
});

describe("another account", () => {
  it("with another address moves nothing, also under the same name", async () => {
    w.connected.gmail = [{ id: "ca_1", name: "Work" }];
    w.watcher();
    await w.seconds(5);
    expires();
    connects("ca_2", "other@x.com");
    w.connected.gmail = [{ id: "ca_2", name: "Work" }];
    w.mail("Not theirs", {}, "ca_2");
    await w.until("13:00");
    expect([watches(), w.allSaid()]).toEqual([[["mailer", "ca_1", "on", "lost"]], [LOST]]);
  });

  it("is not guessed when two have the address", async () => {
    w.watcher();
    await w.seconds(5);
    expires();
    connects("ca_2");
    connects("ca_3");
    await w.engine.goOn();
    expect(watches()).toEqual([["mailer", "ca_1", "on"]]);
  });

  it("stays with the bot that watches it, which tells what waited", async () => {
    // Connected twice, before the first sign-in ran out.
    w.connected.gmail = [{ id: "ca_1" }, { id: "ca_2" }];
    w.watcher();
    w.watcher("second", "ca_2");
    w.verdict = () => "roundup";
    const waiting = { id: "w", at: Date.now() };
    w.mail("Waiting", waiting, "ca_2");
    w.arrive("Waiting", waiting);
    await w.seconds(10);
    expires();
    await w.engine.goOn();
    expect(watches()).toEqual([["mailer", "ca_2", "stopped"], ["second", "ca_2", "on"]]);
    await w.until("18:10");
    expect([w.said("mailer-main"), w.allSaid().join("\n").split("Waiting").length - 1]).toEqual([[], 1]);
  });
});

describe("an account whose address is not known", () => {
  /** As a file from before addresses were kept, of an account that is gone since. */
  function old(): void {
    w.watcher("mailer", "ca_1", "gmail", { rules: ["Never tell me about parking."], address: undefined });
    Object.assign(w.bots[0]!, { title: "Looks after my inbox" });
    expires();
    w.restart();
  }

  it("is not taken for the one that is connected now; the bot says so, and offers that one once", async () => {
    old();
    await w.until("11:10");
    expect(w.said("mailer-main")).toEqual([AGAIN]);
    connects();
    await w.until("12:00");
    expect(watches()).toEqual([["mailer", "ca_1", "on", "lost"]]);
    await w.turn("mailer");
    await w.turn("mailer");
    expect(w.buttons("mailer-main")).toEqual(["Start watching", "Not now"]);
    expect(w.cards("mailer-main")).toHaveLength(1);
    w.press("mailer-main", "Start watching");
    await w.settle();
    // One watch, with what the person had set up.
    expect(w.engine.state.get().watches).toMatchObject([{ accountId: "ca_2", state: "on", rules: ["Never tell me about parking."] }]);
    expect(watches()).toEqual([["mailer", "ca_2", "on"]]);
  });

  it("is not offered again after Not now", async () => {
    old();
    await w.until("11:10");
    connects();
    await w.turn("mailer");
    w.press("mailer-main", "Not now");
    await w.settle();
    await w.turn("mailer");
    expect(w.cards("mailer-main")).toHaveLength(1);
  });

  it("is learnt from the hourly check while the account works", async () => {
    w.watcher("mailer", "ca_1", "gmail", { address: undefined });
    w.bot("scout", "claude", "offer");
    await w.send("scout", "offer", "t1");
    await w.until("11:10");
    expect([w.saved().watches[0]!.address, w.saved().followed[0]!.address]).toEqual([ME, ME]);
  });
});
