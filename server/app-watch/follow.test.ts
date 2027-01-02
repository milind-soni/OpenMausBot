import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { at, ME, world, type World } from "./testing/world.ts";

let w: World;
beforeEach(() => {
  w = world();
  w.bot("scout", "claude", "offer");
});
afterEach(() => w.end());
const LINE = "I'll tell you when they answer.";

describe("an email a bot sent", () => {
  it("is followed in its chat, which says so once", async () => {
    await w.send("scout", "offer", "t1");
    await w.send("scout", "offer", "t2", { subject: "Second" });
    expect(w.said("offer")).toEqual([LINE]);
    expect(w.path("offer")[0]).toMatchObject({ kind: "activity", tool: { ok: true }, appFollow: { id: w.saved().followed[0]!.id } });
    expect(w.saved().followed).toMatchObject([
      { botId: "scout", threadId: "offer", app: "gmail", accountId: "ca_1", subjectId: "t1", to: ["dana@x.com"], title: "Offer" }, { subjectId: "t2", title: "Second" },
    ]);
    expect([w.alerts, w.calls, w.changes]).toEqual([[], [], 2]);
  });

  it("again in the same conversation renews the follow, and its answer is awaited anew", async () => {
    await w.send("scout", "offer", "t1");
    const [first] = w.saved().followed;
    w.arrive("Re: Offer", { threadId: "t1" });
    await w.seconds(10);
    w.time("11:00");
    await w.send("scout", "scout-main", "t1", { subject: "Re: Offer" });
    expect(w.saved().followed).toEqual([{ id: first!.id, botId: "scout", threadId: "scout-main", app: "gmail", accountId: "ca_1", subjectId: "t1", itemId: expect.any(String), to: ["dana@x.com"], title: "Re: Offer", startedAt: at("11:00") }]);
  });

  it("that had to wait for its account does not undo a later one", async () => {
    w.accounts.set("work", null);
    await w.send("scout", "offer", "t1", { account: "work" });
    w.time("10:30");
    await w.send("scout", "offer", "t1", { subject: "Later" });
    w.accounts.set("work", "ca_1");
    await w.until("10:32");
    expect(w.saved().followed).toMatchObject([{ title: "Later", startedAt: at("10:30") }]);
  });

  it("to the person's own address alone is not followed", async () => {
    await w.send("scout", "offer", "t1", { to: [ME] });
    await w.send("scout", "offer", "t2", { to: ["me+crm@x.com"] });
    expect([w.said("offer"), w.saved().followed, w.engine.wanted()]).toEqual([[], [], []]);
    await w.send("scout", "offer", "t3", { to: [ME, "dana@x.com"] });
    expect(w.saved().followed).toHaveLength(1);
  });

  it("from a room, a guest's or a team's chat, or by a bot that is gone, is not followed", async () => {
    w.forbidden.add("offer");
    await w.send("scout", "offer", "t1");
    w.engine.sent("nobody", "none", [{ app: "gmail", account: "ca_1", to: ["dana@x.com"], subject: "x", conversationId: "t2" }]);
    expect([w.said("offer"), w.engine.state.get().followed, w.changes]).toEqual([[], [], 0]);
  });

  it("is not followed by a bot that may not read there, and is still known as a bot's", async () => {
    w.noAccess.add("scout");
    await w.send("scout", "offer", "t1");
    expect([w.said("offer"), w.saved().followed, w.engine.wanted(), w.saved().botSent.length]).toEqual([[], [], [], 1]);
  });

  it("waits on disk for its account, keeps no Cloud awake meanwhile, and is given up after a day", async () => {
    w.accounts.set("work", null);
    await w.send("scout", "offer", "t1", { account: "work" });
    expect([w.engine.working(), w.saved().sent.length, w.saved().followed]).toEqual([false, 1, []]);
    await w.until("2026-12-29T10:01");
    expect(w.saved().sent).toEqual([]);
    w.accounts.set("work", "ca_1");
    await w.until("2026-12-29T10:03");
    expect(w.saved().followed).toEqual([]);
  });

  it("just before a stop is followed after it, from when it was sent, and said once", async () => {
    w.accounts.set("work", null);
    await w.send("scout", "offer", "t1", { account: "work" });
    w.restart();
    w.accounts.set("work", "ca_1");
    await w.until("10:02");
    w.restart();
    await w.until("10:04");
    expect(w.saved()).toMatchObject({ sent: [], followed: [{ subjectId: "t1", accountId: "ca_1", to: ["dana@x.com"], title: "Offer", startedAt: at("10:00") }], botSent: [{ at: at("10:00") }] });
    expect(w.said("offer")).toEqual([LINE]);
  });

  it("from a chat that was not the owner's own when it was sent is not followed later either", async () => {
    w.accounts.set("work", null);
    w.forbidden.add("offer");
    await w.send("scout", "offer", "t1", { account: "work" });
    w.forbidden.clear();
    w.accounts.set("work", "ca_1");
    await w.until("10:02");
    expect([w.saved().sent, w.saved().followed, w.saved().botSent.length, w.said("offer")]).toEqual([[], [], 1, []]);
  });

  it("that waits is forgotten with its chat, its bot, its app, or once the setting is off", async () => {
    w.accounts.set("work", null);
    for (const forget of [() => { w.engine.forgetThread("offer"); }, () => { w.engine.forgetBot("scout"); }, () => { w.engine.forgetAccount("gmail"); }, () => { w.on = false; void w.engine.tick(); }]) {
      await w.send("scout", "offer", "t1", { account: "work" });
      expect(w.saved().sent).toHaveLength(1);
      forget();
      expect(w.saved().sent).toEqual([]);
    }
  });

  it("that cannot be saved keeps a Cloud awake for ten minutes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    w.unwritable();
    await w.send("scout", "offer", "t1");
    expect(w.engine.working()).toBe(true);
    await w.until("10:11");
    expect(w.engine.working()).toBe(false);
  });

  it("is saved once, also when the service cannot be told of it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let told = 0;
    w.changed = () => { told += 1; throw new Error("not now"); };
    await w.send("scout", "offer", "t1");
    const saved = w.engine.state.get().botSent;
    await w.until("10:05");
    expect([saved.length, w.saved().botSent, told, w.said("offer")]).toEqual([1, saved, 1, [LINE]]);
  });

  it("does not break the bot's turn when it cannot be saved, and is followed once it can", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    w.unwritable();
    await w.send("scout", "offer", "t1");
    expect(w.said("offer")).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    await w.until("10:02");
    w.writable();
    await w.until("10:03");
    expect(w.said("offer")).toEqual([LINE]);
    expect(w.saved().followed).toMatchObject([{ subjectId: "t1", startedAt: at("10:00") }]);
  });
});

it("one email whose account cannot be looked up holds up neither the others nor the news", async () => {
  w.watcher("mailer");
  w.accounts.set("work", null);
  w.engine.sent("scout", "offer", [{ app: "gmail", account: "work", to: ["dana@x.com"], subject: "Lost", conversationId: "t0" }]);
  await w.send("scout", "offer", "t1");
  w.arrive("Van price");
  await w.seconds(10);
  expect(w.saved().followed).toMatchObject([{ subjectId: "t1" }]);
  expect(w.said("mailer-main")).toHaveLength(1);
});

describe("what the service is asked to watch", () => {
  it("is the whole account for a watch, and only the conversations with an id for a bot that sent", async () => {
    w.watcher("mailer");
    w.watcher("post", "ca_9", "outlook");
    await w.send("scout", "offer", "t1");
    await w.send("scout", "scout-main", "t2");
    await w.send("scout", "offer", undefined, { subject: "No id" });
    await w.send("mailer", "mailer-main", "t3");
    const one = { app: "gmail", accountId: "ca_1", event: "GMAIL_NEW_GMAIL_MESSAGE", config: {} };
    expect(w.engine.wanted()).toEqual([{ ...one, botId: "mailer", conversations: null }, { ...one, botId: "scout", conversations: ["t1", "t2"] }]);
    expect([w.engine.watched("gmail", "ca_1"), w.engine.watched("outlook", "ca_9"), w.engine.watched("gmail", "ca_9")].map((one) => one !== null)).toEqual([true, true, false]);
  });

  it("leaves out what is stopped, closed or of a deleted chat, and is complete right after a start", async () => {
    w.watcher("mailer");
    const { state } = w.engine;
    state.set({ ...state.get(), watches: [{ ...state.get().watches[0]!, state: "stopped" }] });
    await w.send("scout", "offer", "t1");
    await w.send("scout", "scout-main", "t2");
    w.restart();
    expect(w.engine.wanted()).toMatchObject([{ botId: "scout", conversations: ["t1", "t2"] }]);
    w.removeChat("scout", "offer");
    expect(w.engine.wanted()).toMatchObject([{ conversations: ["t2"] }]);
    state.set(state.get());
    const now = w.engine.state;
    now.set({ ...now.get(), followed: now.get().followed.map((one) => ({ ...one, closed: true as const })) });
    expect(w.engine.wanted()).toEqual([]);
  });
});

describe("a chat that is deleted", () => {
  it("ends its follows, and what a bot watched from it goes on in its main chat", async () => {
    w.watcher("mailer", "ca_1", "gmail", { rules: ["Never tell me about parking."] });
    w.bots.find((one) => one.id === "mailer")!.tasks!.unshift({ threadId: "side", title: "side" } as never, { threadId: "shared", title: "shared" } as never);
    w.forbidden.add("side");
    await w.send("mailer", "mailer-main", "t1");
    for (const on of [true, false]) {
      w.on = on;
      const [from, to] = on ? ["mailer-main", "shared"] : ["shared", "last"];
      if (!on) w.bots.find((one) => one.id === "mailer")!.tasks!.push({ threadId: "last", title: "last" } as never);
      w.removeChat("mailer", from!);
      expect(w.saved()).toMatchObject({ followed: [], watches: [{ threadId: to, state: "on", rules: ["Never tell me about parking."] }] });
    }
    w.on = true;
    w.arrive("Van price");
    await w.seconds(10);
    expect(w.said("last")).toEqual([expect.stringContaining("About Van price")]);
    w.remove("mailer");
    expect(w.saved().watches).toEqual([]);
  });
});

describe("an account that is no longer connected", () => {
  const LOST = "Gmail is no longer connected, so I can't watch it. Connect it again in Apps and I'll go on.";
  it("is said in the chat of the watch, with one ordinary alert", async () => {
    w.watcher("mailer");
    await w.send("scout", "offer", "t1");
    w.engine.lost("ca_1");
    expect([w.said("mailer-main"), w.said("offer")]).toEqual([[LOST], [LINE]]);
    expect(w.alerts).toEqual([{ bot: "mailer", threadId: "mailer-main", title: LOST, urgent: false }]);
  });

  it("or else in the newest chat that follows a conversation there", async () => {
    await w.send("scout", "offer", "t1");
    await w.seconds(5);
    await w.send("scout", "scout-main", "t2");
    w.engine.lost("ca_1");
    w.engine.lost("ca_other");
    expect([w.said("scout-main"), w.said("offer")]).toEqual([[LINE, LOST], [LINE]]);
  });

  it("is said at 9:00 when that was found out at night, unless it is connected again by then", async () => {
    w.watcher("mailer");
    w.watcher("second", "ca_2");
    w.time("23:00");
    w.engine.lost("ca_1");
    w.engine.lost("ca_2");
    w.down.add("ca_1");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    w.restart();
    expect(w.engine.nextWakeAt()).toBe(at("2026-12-29T09:00"));
    await w.until("2026-12-29T08:59");
    expect([w.allSaid(), w.alerts]).toEqual([[], []]);
    await w.until("2026-12-29T09:02");
    expect([w.said("mailer-main"), w.said("second-main"), w.alerts.length]).toEqual([[LOST], [], 1]);
  });

  it("is not said while the setting is off", async () => {
    w.watcher("mailer");
    w.on = false;
    w.engine.lost("ca_1");
    expect(w.allSaid()).toEqual([]);
  });

  it("is watched again by itself when it is back", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    w.watcher("mailer");
    w.down.add("ca_1");
    w.engine.lost("ca_1");
    w.mail("Meanwhile", { at: at("10:30") });
    await w.until("15:00");
    w.down.clear();
    await w.until("15:16");
    expect(w.said("mailer-main").at(-1)).toMatch(/^About Meanwhile/);
  });
});

describe("what is deleted", () => {
  it("is no longer asked of the service, which hears of it at once", async () => {
    w.watcher("mailer", "ca_1");
    w.watcher("second", "ca_2");
    await w.send("scout", "offer", "t1");
    await w.send("scout", "scout-main", "t2", { accountId: "ca_2" });
    const { changes } = w;
    w.engine.forgetAccount("gmail", "ca_1");
    expect([w.changes, w.engine.wanted().map((one) => [one.botId, one.accountId])]).toEqual([changes + 1, [["second", "ca_2"], ["scout", "ca_2"]]]);
    w.removeChat("scout", "scout-main");
    expect([w.changes, w.engine.wanted().map((one) => one.botId)]).toEqual([changes + 2, ["second"]]);
    w.engine.forgetAccount("gmail");
    expect([w.changes, w.engine.wanted(), w.saved().watches]).toEqual([changes + 3, [], []]);
  });

  it("an account's waiting mail is told by nobody, and nothing of it is said", async () => {
    w.watcher("mailer", "ca_1");
    w.arrive("Van price");
    w.engine.forgetAccount("gmail", "ca_1");
    w.engine.lost("ca_1");
    await w.until("10:05");
    expect([w.allSaid(), w.calls, w.saved().items, w.saved().checks]).toEqual([[], [], [], []]);
  });

  it("changes nothing when nothing of it was watched", async () => {
    w.engine.forgetAccount("slack");
    w.removeChat("scout", "offer");
    expect(w.changes).toBe(0);
  });
});
