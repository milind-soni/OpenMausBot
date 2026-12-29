import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCloudSend } from "../../electron/cloud-send.mjs";
import { bot, json, reply, sides, summary } from "../../electron/cloud-send-sides.mjs";
import { createBotMoves } from "../bot-moves.ts";
import { moveItems, moveKindsRoute, type MoveKindsDeps } from "../cloud-send-kinds.ts";
import { restoredWatches } from "./moving.ts";
import { seenKey, type Moving } from "./state.ts";
import { at, world, type Mail, type World } from "./testing/world.ts";

// Two homes of one person with the same mailbox: what a bot watches and follows goes from one to the other and back.
let home: World, cloud: World;
beforeEach(() => {
  home = world(); cloud = world();
  for (const w of [home, cloud]) w.bot("scout", "claude", "offer");
});
afterEach(() => { cloud.end(); home.end(); });

const titles = (w: World, threadId = "scout-main") => w.said(threadId).filter((text) => text.startsWith("About ")).map((text) => text.split("\n")[0]!);
const over = (value: unknown): Moving => JSON.parse(JSON.stringify(value));
/** The mail lies in the one mailbox both homes read. No event tells of it. */
const mail = (subject: string, more: Partial<Mail> = {}) => { const one = home.mail(subject, more); cloud.mail(subject, { ...one, ...more }); return one; };
const chats = (from: World, to: World) => {
  for (const threadId of ["scout-main", "offer"]) for (const message of from.path(threadId)) if (!to.path(threadId).some(({ id, at: sentAt }) => id === message.id && sentAt === message.at)) to.store.appendMessage(threadId, message);
};
/** The app's real send of a move's last pass, between the two homes' own answers. One that is `old` knows nothing of what bots watch. */
async function sends(from: World, to: World, old?: World): Promise<void> {
  const kinds = (w: World) => ({
    dataDir: w.dir, store: { bots: w.bots, bot: (id: string) => w.bots.find((one) => one.id === id) }, owner: () => ({ person: "p", name: "Amit" }), claudeCodeSkills: () => [],
    routines: () => null, calls: () => null, webhooks: () => null, appEvents: () => null, appWatch: () => ({ ...w.engine, moves: (id: string) => w.engine.moves(id, w === from) }),
  }) as unknown as MoveKindsDeps;
  const scout = bot("scout", { soul: "s" });
  const says = (w: World) => summary([scout, ...(w === old ? [] : moveItems(kinds(w), new Set(["scout"])).filter((one) => one.kind === "app-watch"))], w === old ? {} : { appWatch: 1 });
  const kind = async (w: World, method: string, route: string, body?: unknown) => {
    let answer!: ReturnType<typeof reply>;
    await moveKindsRoute(kinds(w), { path: "/api/cloud-send/kind", method, url: new URL(route, "http://127.0.0.1"), auth: {}, req: {}, res: { setHeader() {} }, json: (_res: unknown, status: number, value: object) => { answer = reply(status, value); }, readBody: async () => over(body) } as never);
    return answer;
  };
  const { deps } = sides({ here: [scout], there: [scout], bots: { scout: { soul: "s" } }, onCall: (method, route, body) => (
    route.startsWith("/api/cloud-send/kind") ? kind(to, method, route, body) : route === "/api/bots?messages=0" ? reply(200, { bots: [{ id: "scout" }] })
    : method === "GET" && /^\/api\/cloud-send(\?|$)/u.test(route) ? reply(200, says(to)) : null) });
  const { local } = deps;
  deps.local = async (route: string, init?: { method?: string }) => {
    if (/^\/api\/cloud-send(\?move=1)?$/u.test(route)) return json(says(from));
    if (!route.startsWith("/api/cloud-send/kind")) return local(route, init);
    const { status, body } = await kind(from, "GET", route);
    return json(body, status);
  };
  expect((await createCloudSend(deps).send({ reason: "move", final: true })).result.failed).toEqual([]);
}
/** As every move does it: what the bot has is there, then off here, then on there. */
function move(from: World, to: World, botId = "scout"): void {
  const record = from.engine.moves(botId, true);
  if (record) expect(to.engine.park(botId, over(record))).toBe(true);
  chats(from, to);
  from.engine.leave(botId);
  expect(to.engine.arrive(botId)).toBe(true);
}
const DAY = 24 * 60 * 60_000;
const minutes = async (w: World, n: number) => { for (let i = 0; i < n; i += 1) { await w.pass(60_000); void w.engine.tick(); await w.settle(); } };

describe("a bot moves with what it watches", () => {
  it("its rules and examples go along, and there it tells once what nobody told: what waited, what came on the way, and nothing of before", async () => {
    home.watcher("scout", "ca_1", "gmail", { rules: ["Never tell me about parking."] });
    home.engine.state.set({ ...home.engine.state.get(), watches: home.engine.state.get().watches.map((one) => ({ ...one, notUseful: [{ from: "Shop", title: "Sale" }] })) });
    await minutes(home, 1);
    const told = mail("Told at home");
    home.event(told);
    await home.seconds(10);
    expect(titles(home)).toEqual(["About Told at home"]);
    home.verdict = () => "roundup";
    home.event(mail("For the roundup"));
    await home.seconds(10);
    expect(home.saved().items).toMatchObject([{ stage: "roundup" }]);
    // No event: only the check finds it, and here none ran since.
    mail("On the way");
    move(home, cloud);
    expect(cloud.saved()).toMatchObject({ arriving: [], watches: [{ state: "on", rules: ["Never tell me about parking."], notUseful: [{ from: "Shop", title: "Sale" }] }] });
    expect(home.saved()).toMatchObject({ arriving: [], watches: [{ state: "stopped", rules: ["Never tell me about parking."] }], items: [] });
    expect([home.engine.wanted(), home.engine.switches(), cloud.engine.wanted().length, cloud.engine.switches()]).toEqual([[], [], 1, ["scout"]]);
    await cloud.until("18:30");
    void home.engine.tick();
    await home.settle();
    expect(titles(cloud).filter((one) => one === "About On the way")).toHaveLength(1);
    expect(cloud.allSaid().join("\n").split("For the roundup")).toHaveLength(2);
    expect(titles(cloud).filter((one) => one === "About Told at home"), "only the copied line").toHaveLength(1);
    expect(home.allSaid().join("\n")).not.toContain("On the way");
  });

  it("a follow goes with its times and the bot's own email, one whose account is not known yet too, and each answer is told once, there and after the way back", async () => {
    await home.send("scout", "offer", "t1");
    home.accounts.set("work", null);
    await home.send("scout", "offer", "t2", { account: "work", subject: "Unknown account" });
    const [before] = home.saved().followed;
    move(home, cloud);
    expect(cloud.saved()).toMatchObject({ followed: [before, { accountId: "work", subjectId: "t2" }], sent: [], botSent: expect.arrayContaining([expect.objectContaining({ key: seenKey({ app: "gmail", accountId: "ca_1", itemId: before!.itemId! }) })]) });
    expect(home.saved()).toMatchObject({ followed: [{ closed: true }], sent: [] });
    cloud.event(mail("Re: Offer", { threadId: "t1" }));
    await cloud.seconds(10);
    expect(titles(cloud, "offer")).toEqual(["About Re: Offer"]);
    // Made there, and answered on the way home.
    await cloud.send("scout", "offer", "t3", { subject: "New offer" });
    mail("Re: New offer", { threadId: "t3" });
    move(cloud, home);
    expect(home.saved().followed.filter((one) => !one.closed).map((one) => one.subjectId).sort()).toEqual(expect.arrayContaining(["t1", "t3"]));
    await minutes(home, 70);
    await minutes(cloud, 1);
    expect(titles(home, "offer")).toEqual(["About Re: Offer", "About Re: New offer"]);
    expect(titles(cloud, "offer")).toEqual(["About Re: Offer"]);
  });

  it("an answer that came before the service told the new home of its emails is told as soon as it does, once, and no other look is made for it", async () => {
    await home.send("scout", "offer", "t1");
    move(home, cloud);
    await cloud.settle();
    // The trigger there was still the old home's alone.
    const answer = mail("Re: Offer", { threadId: "t1" });
    await minutes(cloud, 2);
    expect(titles(cloud, "offer")).toEqual([]);
    const [watch] = cloud.engine.wanted(), looks = () => cloud.reads.filter((read) => read.includes(" list since ")).length;
    cloud.down.add("list");
    cloud.engine.listens(watch!);
    await cloud.settle();
    expect(looks()).toBe(1);
    // A look that failed is made again.
    cloud.down.clear();
    await minutes(cloud, 16);
    expect(titles(cloud, "offer")).toEqual(["About Re: Offer"]);
    cloud.event(answer);
    cloud.engine.listens(watch!);
    await minutes(cloud, 2);
    expect([titles(cloud, "offer"), looks()]).toEqual([["About Re: Offer"], 2]);
  });

  it("that look is still made when an earlier one has pages left", async () => {
    home.watcher("scout");
    await minutes(home, 1);
    for (let i = 0; i < 150; i += 1) mail(`Mail ${i}`, { at: at("10:30") + i * 1_000 });
    cloud.verdict = (title) => (title === "On the way" ? "now" : "roundup");
    cloud.time("11:05");
    move(home, cloud);
    await cloud.settle();
    expect(cloud.saved().checks[0]).toHaveProperty("page");
    mail("On the way");
    cloud.engine.listens(cloud.engine.wanted()[0]!);
    await minutes(cloud, 3);
    expect(titles(cloud)).toEqual(["About On the way"]);
  });

  it("that look is made once, also when the clock is set back before it", async () => {
    await home.send("scout", "offer", "t1");
    move(home, cloud);
    await cloud.settle();
    const [watch] = cloud.engine.wanted();
    cloud.paused.add("scout");
    cloud.engine.listens(watch!);
    await cloud.settle();
    vi.setSystemTime(Date.now() - 30 * 60_000);
    cloud.paused.clear();
    await minutes(cloud, 5);
    expect(cloud.reads.filter((read) => read.includes(" list since "))).toHaveLength(1);
  });

  it("news that went along untold and comes back untold is told at home", async () => {
    home.time("22:30");
    home.watcher("scout");
    await minutes(home, 1);
    home.verdict = cloud.verdict = () => "roundup";
    home.event(mail("In the morning"));
    await home.seconds(10);
    move(home, cloud);
    move(cloud, home);
    expect(home.saved()).toMatchObject({ gone: [], items: [{ happening: { title: "In the morning" } }] });
    expect(cloud.saved()).toMatchObject({ gone: [expect.any(String)], items: [] });
  });

  it("does not offer again what it offered, and an offer or a stopped watch switches nothing on", async () => {
    home.bots[0]!.description = "Reads my Gmail";
    cloud.bots[0]!.description = "Reads my Gmail";
    await home.turn("scout");
    expect(home.cards("scout-main")).toHaveLength(1);
    const record = home.engine.moves("scout", true)!;
    expect(record).toMatchObject({ enabled: false, offers: [{ botId: "scout" }] });
    // Nothing is on, so no move switches it on there.
    cloud.engine.park("scout", over(record));
    chats(home, cloud);
    await cloud.turn("scout");
    expect(cloud.cards("scout-main")).toHaveLength(1);
    expect([cloud.engine.switches(), cloud.engine.wanted()]).toEqual([[], []]);
    cloud.press("scout-main", "Start watching");
    await cloud.settle();
    expect(cloud.engine.switches()).toEqual(["scout"]);
  });

  it("Send on a card that came along says that it can't be sent from there", async () => {
    home.watcher("scout");
    home.arrive("Van price");
    await home.seconds(10);
    expect(home.buttons("scout-main")).toContain("Send");
    move(home, cloud);
    expect(cloud.press("scout-main", "Send").got).toBe("handled");
    await cloud.settle();
    expect(cloud.sends).toEqual([]);
    expect(cloud.small("scout-main")).toContain("This can't be sent from here any more.");
  });

  it("says once that its account is not there, and is off until it is", async () => {
    home.watcher("scout");
    await minutes(home, 1);
    cloud.connected = { gmail: [] };
    cloud.down.add("ca_1");
    move(home, cloud);
    await minutes(cloud, 130);
    expect(cloud.allSaid()).toHaveLength(1);
    expect(cloud.saved().watches).toMatchObject([{ lost: true }]);
  });

  it("says once that it may not use the account there", async () => {
    home.watcher("scout");
    cloud.noAccess.add("scout");
    move(home, cloud);
    await minutes(cloud, 5);
    expect(cloud.allSaid()).toHaveLength(1);
  });

  it("leaves an account a bot there watches to that bot, with the rules kept", async () => {
    home.watcher("scout", "ca_1", "gmail", { rules: ["Only contracts."] });
    await home.send("scout", "offer", "t1");
    cloud.watcher("mailer");
    move(home, cloud);
    expect(cloud.saved().watches).toMatchObject([{ botId: "mailer", state: "on" }, { botId: "scout", state: "stopped", rules: ["Only contracts."] }]);
    cloud.event(mail("Van price"));
    await cloud.seconds(10);
    cloud.event(mail("Re: Offer", { threadId: "t1" }));
    await cloud.seconds(10);
    expect([titles(cloud, "mailer-main"), titles(cloud), titles(cloud, "offer")]).toEqual([["About Van price"], [], ["About Re: Offer"]]);
  });

  it("the check of an account another bot reads there goes back to where the other home stopped", async () => {
    cloud.bot("other");
    await home.send("scout", "offer", "t1");
    await minutes(home, 1);
    mail("Re: Offer", { threadId: "t1" });
    home.time("14:00");
    await cloud.send("other", "other-main", "t9");
    await minutes(cloud, 1);
    move(home, cloud);
    await minutes(cloud, 70);
    expect(titles(cloud, "offer")).toEqual(["About Re: Offer"]);
  });

  it("takes nothing of another bot along, and takes in nothing of one", async () => {
    home.watcher("mailer");
    home.bot("other");
    await home.send("scout", "offer", "t1");
    await home.send("other", "other-main", "t2");
    home.arrive("For the mailer");
    home.arrive("Re: Offer", { threadId: "t1" });
    const record = over(home.engine.moves("scout", true));
    expect([record.watches, record.followed.map(({ botId }) => botId), record.items.map(({ happening }) => happening.title)]).toEqual([[], ["scout"], ["Re: Offer"]]);
    cloud.bot("mailer");
    cloud.engine.park("scout", { ...record, watches: over(home.engine.moves("mailer", true)).watches, followed: [...record.followed, { ...record.followed[0]!, id: "x", botId: "other" }, { ...record.followed[0]!, id: "y", app: "unknown" }] });
    cloud.engine.arrive("scout");
    expect([cloud.saved().watches, cloud.saved().followed.map(({ botId }) => botId)]).toEqual([[], ["scout"]]);
    expect(cloud.engine.park("scout", { enabled: true })).toBe(false);
  });
});

describe("a move that does not go through", () => {
  it("what was brought does nothing before it is switched on, and home goes on as it was", async () => {
    home.watcher("scout");
    await minutes(home, 1);
    cloud.engine.park("scout", over(home.engine.moves("scout", true)));
    expect([cloud.engine.wanted(), cloud.engine.switches()]).toEqual([[], []]);
    cloud.event(mail("Van price"));
    cloud.restart();
    await minutes(cloud, 130);
    await minutes(home, 70);
    expect([titles(home), cloud.allSaid(), cloud.reads]).toEqual([["About Van price"], [], []]);
  });

  it("switched on a second time, as after a stop right after the first, it tells nothing again", async () => {
    home.watcher("scout");
    await minutes(home, 1);
    home.event(mail("Van price"));
    const record = over(home.engine.moves("scout", true));
    home.engine.switchOff("scout");
    // What a computer keeps of My Cloud's for the way home, and sends with each try.
    for (let i = 0; i < 3; i += 1) {
      cloud.engine.arrive("scout", record);
      cloud.restart();
      await minutes(cloud, 2);
    }
    expect([titles(cloud), cloud.saved().items]).toEqual([["About Van price"], []]);
  });

  it("what an earlier try left there is dropped as the bot comes again", () => {
    home.watcher("scout");
    cloud.engine.park("scout", over(home.engine.moves("scout", true)));
    cloud.engine.unpark("scout");
    cloud.engine.arrive("scout");
    expect(cloud.engine.switches()).toEqual([]);
  });

  it("a message a stop left unfinished was told", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    home.watcher("scout");
    home.event(mail("Van price"));
    const { appendMessage } = home.store;
    home.store.appendMessage = (threadId, message) => { const row = appendMessage(threadId, message); home.unwritable(); return row; };
    await home.seconds(10);
    home.store.appendMessage = appendMessage;
    home.writable();
    home.restart();
    expect(home.saved()).toHaveProperty("sending");
    move(home, cloud);
    await minutes(cloud, 70);
    expect(titles(cloud)).toEqual(["About Van price"]);
  });

  it("where the setting was never chosen it is switched on by what was on at home, and by nothing else", async () => {
    home.watcher("scout");
    await minutes(home, 1);
    mail("On the way");
    const record = over(home.engine.moves("scout", true));
    cloud.on = cloud.chose = false;
    cloud.engine.arrive("scout", { ...record, watches: [], enabled: false });
    cloud.engine.state.set(restoredWatches(over(home.saved()), at("10:00")) as ReturnType<World["saved"]>);
    cloud.engine.arrive("scout");
    home.on = false;
    cloud.engine.arrive("scout", over(home.engine.moves("scout", true)));
    expect(cloud.on, "nothing on, a restored backup, and a home where it was off").toBe(false);
    cloud.engine.arrive("scout", record);
    expect(cloud.on).toBe(true);
    await minutes(cloud, 70);
    expect(titles(cloud)).toEqual(["About On the way"]);
  });

  it("an answer that came where the person has it off is told nowhere until it is on: there, or back at home, once", async () => {
    for (const goesHome of [true, false]) {
      const id = goesHome ? "t1" : "t2";
      cloud.on = false;
      await home.send("scout", "offer", id, { subject: id });
      await minutes(home, 1);
      move(home, cloud);
      await minutes(cloud, 5);
      mail(`Re: ${id}`, { threadId: id });
      await minutes(cloud, 70);
      expect(titles(cloud, "offer")).not.toContain(`About Re: ${id}`);
      if (goesHome) move(cloud, home); else cloud.on = true;
      const w = goesHome ? home : cloud;
      await minutes(w, 130);
      expect(titles(w, "offer").filter((one) => one === `About Re: ${id}`)).toHaveLength(1);
      // From here on it is as anywhere: what comes while it is off is not told later.
      if (goesHome) continue;
      cloud.on = false;
      await minutes(cloud, 2);
      mail("Re: later", { threadId: id });
      await minutes(cloud, 2);
      cloud.on = true;
      await minutes(cloud, 70);
      expect(titles(cloud, "offer")).not.toContain("About Re: later");
    }
  });

  it("goes no further back than 30 days, also when its first check there starts later", async () => {
    await home.send("scout", "offer", "t1");
    await minutes(home, 1);
    move(home, cloud);
    cloud.on = false;
    await minutes(cloud, 1);
    vi.setSystemTime(Date.now() + 40 * DAY);
    cloud.on = true;
    cloud.watcher("scout");
    cloud.reads.length = 0;
    const from = Date.now();
    await minutes(cloud, 1);
    expect(cloud.reads.filter((read) => read.includes("list since"))).toEqual([`ca_1 list since ${new Date(from + 60_000 - 30 * DAY - 10 * 60_000).toISOString()}`]);
  });

  it("does not go back at all where the setting was off from the start", async () => {
    home.on = false;
    home.watcher("scout");
    await minutes(home, 1);
    expect(home.saved().checks).toEqual([{ app: "gmail", accountId: "ca_1", began: 0, good: 0 }]);
    mail("While off");
    await minutes(home, 1);
    move(home, cloud);
    await minutes(cloud, 70);
    expect(cloud.allSaid()).toEqual([]);
    mail("After");
    await minutes(cloud, 70);
    expect(titles(cloud)).toEqual(["About After"]);
  });

  it("what came where the person switched it off after the move is told at home", async () => {
    await home.send("scout", "offer", "t1");
    move(home, cloud);
    await minutes(cloud, 2);
    cloud.on = false;
    await minutes(cloud, 2);
    mail("Re: Offer", { threadId: "t1" });
    await minutes(cloud, 70);
    move(cloud, home);
    await minutes(home, 70);
    expect([titles(cloud, "offer"), titles(home, "offer")]).toEqual([[], ["About Re: Offer"]]);
  });

  it("with the setting off there, nothing is read or told, and the rules stay", async () => {
    home.watcher("scout", "ca_1", "gmail", { rules: ["Only contracts."] });
    home.event(mail("Van price"));
    cloud.on = false;
    move(home, cloud);
    await minutes(cloud, 70);
    expect([cloud.allSaid(), cloud.reads, cloud.engine.wanted()]).toEqual([[], [], []]);
    expect(cloud.saved()).toMatchObject({ items: [], watches: [{ state: "on", rules: ["Only contracts."] }] });
  });
});

describe("a bot moved alone", () => {
  const CLOUD = { id: "my-cloud", name: "My Cloud" }, SERVER = { id: "place-s0a1b2c3d", name: "Mini" };
  /** The real moves of one home, on its own bots. */
  const movesOf = (w: World) => createBotMoves({
    store: { get bots() { return w.bots; }, bot: (id: string) => w.bots.find((one) => one.id === id) ?? null, patchBot: (id: string, patch: { movedTo?: object }) => {
      if ("movedTo" in patch) w.paused[patch.movedTo ? "add" : "delete"](id);
      return Object.assign(w.bots.find((one) => one.id === id)!, patch);
    } } as never,
    routines: () => null, webhooks: () => null, appEvents: () => null, waits: () => null, busy: () => false, appWatch: () => w.engine,
  });
  /** Watches all of an account, follows one email, and has news that waits. */
  async function busy(): Promise<ReturnType<typeof movesOf>> {
    home.watcher("scout");
    await home.send("scout", "offer", "t1");
    await minutes(home, 1);
    home.verdict = () => "roundup";
    home.event(mail("For the roundup"));
    await home.seconds(10);
    home.verdict = () => "now";
    return movesOf(home);
  }
  const comes = { "home from a place that does not take what it watches": async (moves: ReturnType<typeof movesOf>) => { await moves.hold("scout", CLOUD, { back: true }); await moves.arrived("scout", CLOUD, []); },
    "back as the place it went to ended": async (moves: ReturnType<typeof movesOf>) => { moves.back("scout", CLOUD); } };

  it.each(Object.entries(comes))("%s: it goes on where it stopped, told once", async (_way, back) => {
    const moves = await busy();
    await moves.hold("scout", CLOUD);
    moves.moved("scout", CLOUD);
    moves.moved("scout", CLOUD);
    expect(home.engine.switches()).toEqual([]);
    mail("While away");
    mail("Re: Offer", { threadId: "t1" });
    // Longer than an email is followed.
    vi.setSystemTime(Date.now() + 31 * 24 * 60 * 60_000);
    await minutes(home, 2);
    expect([titles(home), titles(home, "offer")]).toEqual([[], []]);
    vi.setSystemTime(Date.now() - 31 * 24 * 60 * 60_000);
    await back(moves);
    await back(moves);
    expect(home.saved()).toMatchObject({ arriving: [], watches: [{ state: "on" }], items: [{ stage: "roundup" }] });
    await home.until("18:30");
    expect([titles(home), titles(home, "offer")]).toEqual([["About While away"], ["About Re: Offer"]]);
    expect(home.allSaid().join("\n").split("For the roundup")).toHaveLength(2);
  });

  it("what the other place brings stands in for what waited here, and a try that stopped loses nothing", async () => {
    const moves = await busy();
    await moves.hold("scout", CLOUD);
    moves.moved("scout", CLOUD);
    await moves.hold("scout", CLOUD, { back: true });
    await moves.release("scout");
    expect(home.saved().arriving).toMatchObject([{ record: { enabled: true } }]);
    await moves.hold("scout", CLOUD, { back: true });
    home.engine.park("scout", { ...home.saved().arriving[0]!.record, took: true, enabled: false, watches: [], followed: [], items: [] });
    await moves.arrived("scout", CLOUD, []);
    expect([home.engine.switches(), home.saved().items]).toEqual([[], []]);
  });

  /** Away to `cloud`, and back once `there` is done. */
  async function away(old: World | undefined, there: () => Promise<void>, oldNow?: World): Promise<void> {
    const moves = movesOf(home);
    await moves.hold("scout", CLOUD);
    await sends(home, cloud, old);
    chats(home, cloud);
    moves.moved("scout", CLOUD);
    cloud.engine.arrive("scout");
    await there();
    await moves.hold("scout", CLOUD, { back: true });
    await sends(cloud, home, oldNow);
    // A last pass that failed is made again.
    await sends(cloud, home, oldNow);
    cloud.engine.switchOff("scout");
    await moves.arrived("scout", CLOUD, []);
  }

  it.each([["is updated meanwhile", false], ["is updated meanwhile, and the bot follows and stops more there", true], ["is still too old", null]] as const)("where the other home did not take what it watches and %s, it goes on at home, told once", async (_what, more) => {
    await busy();
    await away(cloud, async () => {
      mail("Re: Offer", { threadId: "t1" });
      if (!more) return;
      await cloud.send("scout", "offer", "t2", { subject: "Made there" });
      await cloud.send("scout", "scout-main", "t3", { subject: "Ended there" });
      cloud.unfollow("scout-main");
      cloud.restart();
    }, more === null ? cloud : undefined);
    if (more) mail("Re: Made there", { threadId: "t2" });
    expect(home.engine.switches()).toEqual(["scout"]);
    expect(home.saved()).toMatchObject({ arriving: [], watches: [{ state: "on" }] });
    await home.until("18:30");
    expect(titles(home, "offer")).toEqual(more ? expect.arrayContaining(["About Re: Offer", "About Re: Made there"]) : ["About Re: Offer"]);
    expect(titles(home, "offer")).toHaveLength(more ? 2 : 1);
    expect(home.allSaid().join("\n").split("For the roundup")).toHaveLength(2);
    expect(home.saved().followed.filter((one) => one.title === "Ended there" && !one.closed)).toEqual([]);
  });

  it("where the other home took it and the person ended all there, nothing comes back, also after a restart there", async () => {
    await home.send("scout", "offer", "t1");
    await away(undefined, async () => {
      expect(cloud.engine.switches()).toEqual(["scout"]);
      cloud.unfollow("offer");
      cloud.restart();
    });
    expect([home.engine.switches(), home.saved().arriving]).toEqual([[], []]);
    mail("Re: Offer", { threadId: "t1" });
    await minutes(home, 70);
    expect(titles(home, "offer")).toEqual([]);
    cloud.remove("scout");
    expect(cloud.saved().took, "nothing is kept of a bot that is gone").toEqual([]);
  });

  it("back after a season it reads the last thirty days, and after a day all of it", async () => {
    for (const [days, reads] of [[90, 30], [1, 1]] as const) {
      const w = world(), moves = movesOf(w), start = Date.now();
      w.bot("scout");
      w.watcher("scout");
      await minutes(w, 1);
      await moves.hold("scout", CLOUD);
      moves.moved("scout", CLOUD);
      const left = w.saved().arriving[0]!.record.checks[0]!.good;
      vi.setSystemTime(start + days * DAY);
      moves.back("scout", CLOUD);
      w.reads.length = 0;
      void w.engine.tick();
      await w.settle();
      const since = days === reads ? left : Date.now() - reads * DAY - 10 * 60_000;
      expect(w.reads).toContain(`ca_1 list since ${new Date(since).toISOString()}`);
      vi.setSystemTime(start);
      rmSync(w.dir, { recursive: true, force: true });
    }
  });

  it.each([["account", () => home.engine.forgetAccount("gmail", "ca_2")], ["chat", () => home.removeChat("scout", "offer")]] as const)("deleting the %s while it is away takes along what waits here of it, and nothing else", async (what, forget) => {
    const moves = await busy();
    await home.send("scout", "offer", "t2", { accountId: "ca_2", subject: "Second" });
    home.arrive("Re: Second", { threadId: "t2" }, "ca_2");
    await moves.hold("scout", CLOUD);
    moves.moved("scout", CLOUD);
    const waits = () => { const { watches, followed, items } = home.saved().arriving[0]!.record; return [...watches.map((one) => one.accountId), ...followed.map((one) => one.title), ...items.map((one) => one.happening.title)]; };
    expect(waits()).toEqual(["ca_1", "Offer", "Second", "For the roundup", "Re: Second"]);
    forget();
    expect(waits()).toEqual(what === "account" ? ["ca_1", "Offer", "For the roundup"] : ["ca_1", "For the roundup"]);
    moves.back("scout", CLOUD);
    expect(home.engine.switches()).toEqual(["scout"]);
  });

  it("nothing waits for a bot that goes into a team, and nothing old for one that watches nothing", async () => {
    const moves = await busy();
    await moves.hold("scout", { id: "team-acme", name: "Acme" });
    moves.moved("scout", { id: "team-acme", name: "Acme" });
    expect(home.saved()).toMatchObject({ arriving: [], watches: [{ state: "stopped" }], followed: [{ closed: true }], items: [] });
    home.engine.park("scout", { ...over(home.engine.moves("scout", true)), enabled: true });
    const again = movesOf(home);
    home.bots[0]!.movedTo = undefined as never;
    await again.hold("scout", CLOUD);
    again.moved("scout", CLOUD);
    expect(home.saved().arriving).toEqual([]);
  });

  it("gone on to a third place, it tells nothing again that the second may have told", async () => {
    const moves = await busy();
    await moves.hold("scout", CLOUD);
    moves.moved("scout", CLOUD);
    mail("Told on My Cloud");
    await minutes(home, 5);
    expect(moves.repoint("scout", CLOUD.id, SERVER)).toMatchObject({ movedTo: { team: SERVER } });
    mail("Told by nobody");
    await minutes(home, 20);
    await moves.hold("scout", SERVER, { back: true });
    await moves.arrived("scout", SERVER, []);
    await minutes(home, 70);
    expect([titles(home), home.saved().items]).toEqual([["About Told by nobody"], []]);
  });
});

describe("a restored backup", () => {
  it("opens with everything off, and the bots' way home switches it on, told once", async () => {
    home.watcher("scout");
    await home.send("scout", "offer", "t1");
    home.verdict = () => "roundup";
    home.event(mail("For the roundup"));
    await home.seconds(10);
    const restored = restoredWatches(over(home.saved()), at("10:00")) as ReturnType<World["saved"]>;
    expect(restored).toMatchObject({ watches: [{ state: "stopped" }], followed: [{ closed: true }], items: [], sent: [], lost: [], arriving: [{ botId: "scout" }] });
    cloud.engine.state.set(restored);
    chats(home, cloud);
    await minutes(cloud, 70);
    expect([cloud.engine.switches(), cloud.reads]).toEqual([[], []]);
    cloud.engine.arrive("scout");
    expect(cloud.saved()).toMatchObject({ watches: [{ state: "on" }], items: [{ stage: "roundup" }] });
    expect(cloud.saved().followed.filter((one) => !one.closed)).toHaveLength(1);
  });

  it("leaves one it cannot read as it is", () => {
    expect(restoredWatches({ version: 9 }, 0)).toEqual({ version: 9 });
  });
});
