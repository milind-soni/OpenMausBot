// One move at a time has a bot, end to end: a move to My Cloud that stopped, and the same bot on its way to a server of the
// person's own, or the other way round, with "Try again" pressed in between. Whatever is pressed and in which order, the
// bot is live in one place at the end and never in two. And what a move to My Cloud that stopped had made there already:
// it becomes the line of this computer, unless a person put the bot there. Main's own wiring (scripts/testing/cloud-send-fixture.ts); no network.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createOwnPlaces } from "../electron/own-places.mjs";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { PLAIN_GIT, repository, run } from "./move-code/testing.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Bot = { id: string; name: string; hidden?: boolean; movedTo?: { state: string; team: { id: string } } };
type Move = { phase: string; stopped?: boolean; bots: Bot[] };
let fx: CloudSendFixture, garage: Awaited<ReturnType<CloudSendFixture["addServer"]>>, own: ReturnType<typeof createOwnPlaces>, key: string;
beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-twice-${randomBytes(8).toString("hex")}`, env: { ...PLAIN_GIT, OMB_ENVIRONMENT_LABEL: "MacBook Air" } });
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, botMoves: true } };
  garage = await fx.addServer("Garage", { env: PLAIN_GIT });
  let seen: unknown = null;
  own = createOwnPlaces({
    environments: () => [garage.place], fetch: ((url: string, init: RequestInit = {}) => fetch(url, { ...init, headers: { ...init.headers as Record<string, string>, authorization: `Bearer ${garage.token}` } })) as typeof fetch,
    local: async (route: string, init: RequestInit = {}) => { const said = await fx.local(init.method ?? "GET", route, init.body ? JSON.parse(String(init.body)) : undefined); return Response.json(said.body, { status: said.status }); },
    seen: { read: () => seen, write: (value: unknown) => { seen = value; } }, rows: () => ({ bots: [], sections: [], newBot: false }), account: () => "person", switchedOn: () => true, focused: () => true, changed: () => {},
  } as never);
  fx.ownPlaces = () => own;
  await garageReady();
}, hostTimeout(120_000));
afterAll(async () => { own?.close(); await fx?.close(); });

async function garageReady() {
  for (let tries = 0; tries < 300; tries++) {
    own.look();
    await own.settled();
    const { places } = await fx.call<{ places: Array<{ key: string; name: string; state: string }> }>("place-move:state", "local");
    const found = places.find((place) => place.name === "Garage" && place.state === "ready");
    if (found) { key = found.key; return; }
    await sleep(100);
  }
  throw new Error("the server is not ready to take a bot");
}
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const live = (bot: Bot | undefined) => Boolean(bot && !bot.movedTo && !bot.hidden);
const where = async (id: string) => (await Promise.all(([["here", fx.local], ["cloud", fx.onCloud], ["garage", garage.as]] as const).map(async ([name, side]) => (live(await botOn(side, id)) ? name : "")))).filter(Boolean).join("+");
const journal = () => join(dirname(fx.journalFile), "bot-moves.json");
const moves = () => (existsSync(journal()) ? (JSON.parse(readFileSync(journal(), "utf8")) as { moves: Move[] }).moves : []);
const cloudMove = (id: string) => moves().find((move) => move.bots.some((bot) => bot.id === id));
const placeView = (id: string) => fx.placeMove.views().find((view) => view.bot.id === id);
const again = () => fx.call("cloud-send:bot-move-retry", "local");
const toCloud = (bots: Bot[], code = true) => fx.call("cloud-send:move-bots", "local", bots.map((bot) => bot.id), { folder: false, ...(code ? { code } : {}) });
const toGarage = (bot: Bot) => fx.call("place-move:start", "local", bot.id, key);
const ends = (read: () => unknown, wanted: string) => expect.poll(read, { timeout: 120_000, interval: 50 }).toBe(wanted);
/** Every run that is under way has gone as far as it can: nothing comes after what is read next. */
async function quiet() {
  await fx.placeMove.kick();
  await expect.poll(() => moves().filter((move) => move.phase !== "done" && !move.stopped).length + fx.placeMove.views().filter((view) => !["done", "refused"].includes(view.state)).length, { timeout: 120_000, interval: 50 }).toBe(0);
}

/** A bot that works in a project; `stuck` stands in the way of its code, and of a move that promised it. */
async function working(name: string) {
  const src = repository(join(fx.root, "projects", name.toLowerCase())), merge = join(src, ".git", "MERGE_HEAD");
  const bot = (await fx.local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { cwd: src, soul: `You are ${name}.` })).status).toBe(200);
  return { bot, stuck: () => writeFileSync(merge, `${run(src, "rev-parse", "HEAD").trim()}\n`), free: () => rmSync(merge) };
}
/** These bots' choice for My Cloud, stopped before anything was copied, with nothing left in its way. */
async function stoppedChoice(...names: string[]) {
  const all = await Promise.all(names.map(working));
  await fx.call("cloud-send:move-code", "local", all.map(({ bot }) => bot.id));
  for (const { stuck } of all) stuck();
  await toCloud(all.map(({ bot }) => bot));
  await expect.poll(() => cloudMove(all[0]!.bot.id)?.stopped, { timeout: 60_000, interval: 50 }).toBe(true);
  for (const { free } of all) free();
  return all.map(({ bot }) => bot);
}
const nowhereTwice = async (bot: Bot, at: string) => {
  await quiet();
  expect(await where(bot.id)).toBe(at);
};

it("Try again pressed twice while the bot is held for the server: it goes there alone, and nothing of it is on My Cloud", async () => {
  const [bot] = await stoppedChoice("Ib") as [Bot];
  expect(await fx.call("cloud-send:bot-move-state", "local"), "the page offers its Move to again").toMatchObject({ moving: [] });
  await toGarage(bot);
  await ends(async () => (await botOn(fx.local, bot.id))?.movedTo?.state ?? "", "moving");
  await Promise.all([again(), again()]);
  await again();
  await ends(() => placeView(bot.id)?.state, "done");
  await nowhereTwice(bot, "garage");
  expect([await botOn(fx.onCloud, bot.id), cloudMove(bot.id)]).toEqual([undefined, undefined]);
}, hostTimeout(240_000));

it("Try again pressed as the move to the server begins, and once it is over: the same", async () => {
  const [bot] = await stoppedChoice("Ia") as [Bot];
  await toGarage(bot);
  await again();
  await ends(() => placeView(bot.id)?.state, "done");
  await again();
  await nowhereTwice(bot, "garage");
  expect(await botOn(fx.onCloud, bot.id)).toBeUndefined();
}, hostTimeout(240_000));

it("Try again pressed first: the bot goes to My Cloud, and no move to the server begins meanwhile", async () => {
  const [bot] = await stoppedChoice("Una") as [Bot];
  await Promise.all([again(), again()]);
  await expect.poll(() => cloudMove(bot.id)?.stopped ?? false, { timeout: 30_000, interval: 5 }).toBe(false);
  await expect(toGarage(bot)).rejects.toThrow();
  await ends(() => cloudMove(bot.id)?.phase, "done");
  await nowhereTwice(bot, "cloud");
  expect([await botOn(garage.as, bot.id), placeView(bot.id)]).toEqual([undefined, undefined]);
}, hostTimeout(240_000));

it("the app killed in between, with the choice that stopped still in its journal: it goes on to the server alone", async () => {
  const [bot] = await stoppedChoice("Rae") as [Bot];
  const before = readFileSync(journal(), "utf8");
  await toGarage(bot);
  await ends(async () => (await botOn(fx.local, bot.id))?.movedTo?.state ?? "", "moving");
  // As if it was killed after the move to the server was written down and before the choice let go of the bot.
  writeFileSync(journal(), before);
  await fx.relaunch();
  await garageReady();
  await again();
  await fx.oneHome.kick();
  await again();
  await expect.poll(async () => { await fx.placeMove.kick(); return placeView(bot.id)?.state; }, { timeout: 120_000, interval: 250 }).toBe("done");
  writeFileSync(journal(), before);
  await again();
  await nowhereTwice(bot, "garage");
  expect([await botOn(fx.onCloud, bot.id), cloudMove(bot.id)]).toEqual([undefined, undefined]);
}, hostTimeout(300_000));

it("one of two bots goes to the server: Try again is for the other, and moves only that one", async () => {
  const [ada, bo] = await stoppedChoice("Ada", "Bo") as [Bot, Bot];
  await toGarage(ada);
  await ends(() => placeView(ada.id)?.state, "done");
  expect(cloudMove(bo.id)?.bots.map((bot) => bot.id)).toEqual([bo.id]);
  await again();
  await ends(() => cloudMove(bo.id)?.phase, "done");
  await nowhereTwice(ada, "garage");
  expect(await where(bo.id)).toBe("cloud");
  expect(await botOn(fx.onCloud, ada.id)).toBeUndefined();
}, hostTimeout(240_000));

it("the other way round: a move to the server that stopped, then My Cloud, then Try again on the server's line", async () => {
  const { bot, stuck, free } = await working("Mir");
  expect(await fx.call("place-move:facts", "local", bot.id, key)).toMatchObject({ code: { goes: true } });
  stuck();
  await toGarage(bot);
  await ends(() => placeView(bot.id)?.state, "refused");
  free();
  await toCloud([bot], false);
  await Promise.all([fx.call("place-move:retry", "local"), fx.call("place-move:retry", "local")]);
  await ends(() => cloudMove(bot.id)?.phase, "done");
  await fx.call("place-move:retry", "local");
  await nowhereTwice(bot, "cloud");
  expect(await botOn(garage.as, bot.id)).toBeUndefined();
}, hostTimeout(240_000));

/** A bot whose move to My Cloud stopped after its copy there was made: its project can't go any more by then.
 * `stopping`: just before the try that stops it. */
async function halfway(name: string, stopping = () => {}) {
  const { bot, stuck, free } = await working(name);
  await fx.call("cloud-send:move-code", "local", [bot.id]);
  let making = false;
  const earlier = fx.intercept;
  fx.intercept = (url, init) => {
    if (!making && init.method === "POST" && /\/api\/cloud-send\/|\/api\/bots(?:\/|$)/u.test(url) && String(url).includes(fx.cloudBase)) { making = true; stuck(); }
    return earlier?.(url, init) ?? null;
  };
  await toCloud([bot]);
  await expect.poll(() => (cloudMove(bot.id) as { failing?: boolean } | undefined)?.failing, { timeout: 60_000, interval: 25 }).toBe(true);
  fx.intercept = earlier;
  expect(live(await botOn(fx.onCloud, bot.id)), "between two tries the copy is as it always was").toBe(true);
  stopping();
  await again();
  await expect.poll(() => cloudMove(bot.id)?.stopped, { timeout: 60_000, interval: 25 }).toBe(true);
  free();
  return bot;
}
const lineOf = async (bot: Bot) => { const there = await botOn(fx.onCloud, bot.id); return there ? { hidden: there.hidden === true, state: there.movedTo?.state ?? "", team: there.movedTo?.team.id.replace(/^computer-.+$/u, "computer") ?? "" } : null; };
const THIS_COMPUTER = { hidden: true, state: "moved", team: "computer" };

it("stopped after its copy was made: the copy becomes this computer's line, the bot goes to the server, and then to My Cloud", async () => {
  const bot = await halfway("Ott");
  await expect.poll(() => lineOf(bot), { timeout: 30_000, interval: 50 }).toEqual(THIS_COMPUTER);
  expect(await where(bot.id)).toBe("here");
  expect((await fx.onCloud("POST", `/api/bots/${bot.id}/messages`, { text: "Hello?" })).status, "the line takes no turn").toBe(409);
  await toGarage(bot);
  await ends(() => placeView(bot.id)?.state, "done");
  await nowhereTwice(bot, "garage");
  expect(await lineOf(bot)).toEqual(THIS_COMPUTER);
  await fx.call("place-move:start", "local", bot.id, "cloud");
  await expect.poll(() => { const view = placeView(bot.id); return view?.state === "refused" ? view.error : `${view?.to?.key} ${view?.state}`; }, { timeout: 120_000, interval: 50 }).toBe("cloud done");
  await nowhereTwice(bot, "cloud");
}, hostTimeout(300_000));

it("stopped after its copy was made, and tried again: it arrives on My Cloud, live there alone", async () => {
  const bot = await halfway("Pia");
  await expect.poll(() => lineOf(bot), { timeout: 30_000, interval: 50 }).toEqual(THIS_COMPUTER);
  await again();
  await ends(() => cloudMove(bot.id)?.phase, "done");
  await nowhereTwice(bot, "cloud");
}, hostTimeout(240_000));

it("My Cloud away as the move stops, and the app opened again: the copy becomes the line once My Cloud answers, and not of a bot that got there", async () => {
  const away = () => { fx.intercept = (url) => { if (url.startsWith(fx.cloudBase)) throw new TypeError("fetch failed"); return null; }; };
  /** Everything of a try but what makes the line: My Cloud goes as the move stops. */
  const going = () => { fx.intercept = (url, init) => { if (url.startsWith(fx.cloudBase) && /\/api\/bot-moves\/[\w-]+$/u.test(url) && (init.method ?? "GET") === "GET") throw new TypeError("fetch failed"); return null; }; };
  const bot = await halfway("Quin", going), other = await halfway("Rio", going);
  away();
  await toGarage(bot);
  await ends(() => placeView(bot.id)?.state, "done");
  await fx.relaunch();
  await garageReady();
  await fx.oneHome.kick();
  fx.intercept = null;
  expect([live(await botOn(fx.onCloud, bot.id)), live(await botOn(fx.onCloud, other.id))], "nobody could tell My Cloud yet").toEqual([true, true]);
  // The other one goes there after all, before anything looks at what was left.
  await again();
  await ends(() => cloudMove(other.id)?.phase, "done");
  await fx.oneHome.kick();
  await expect.poll(() => lineOf(bot), { timeout: 60_000, interval: 50 }).toEqual(THIS_COMPUTER);
  await nowhereTwice(bot, "garage");
  await nowhereTwice(other, "cloud");
}, hostTimeout(400_000));

it("a bot a person copied to My Cloud, before the move or after it stopped, stays there as it is", async () => {
  const before = await working("Sol");
  expect((await fx.olderSend({ keys: [`bot:${before.bot.id}`] })).error).toBeUndefined();
  await garageReady();
  expect(live(await botOn(fx.onCloud, before.bot.id))).toBe(true);
  await fx.call("cloud-send:move-code", "local", [before.bot.id]);
  before.stuck();
  await toCloud([before.bot]);
  await expect.poll(() => cloudMove(before.bot.id)?.stopped, { timeout: 60_000, interval: 50 }).toBe(true);
  before.free();
  const after = await halfway("Tam");
  await expect.poll(() => lineOf(after), { timeout: 30_000, interval: 50 }).toEqual(THIS_COMPUTER);
  expect((await fx.olderSend({ keys: [`bot:${after.id}`] })).error).toBeUndefined();
  await garageReady();
  await fx.oneHome.kick();
  await quiet();
  expect([await where(before.bot.id), await where(after.id)]).toEqual(["here+cloud", "here+cloud"]);
}, hostTimeout(300_000));

/** The marks of the copies a stopped move left on My Cloud, as this app's file keeps them, by bot. */
const sendFile = () => join(fx.root, "cloud-send.json");
const marksIn = (kept: { clouds: Record<string, { halfway?: Record<string, { line?: true }> }> }) => Object.assign({}, ...Object.values(kept.clouds).map((cloud) => cloud.halfway ?? {})) as Record<string, { line?: true }>;
const atMyCloud = (bot: Bot, url: string) => url.startsWith(fx.cloudBase) && new URL(url).pathname === `/api/bot-moves/${bot.id}`;
/** A bot on the server whose copy on My Cloud, left by a move that stopped, is this computer's line by My Cloud's word,
 * which the app was closed before it could write down. */
async function unwritten(name: string) {
  const bot = await halfway(name);
  await expect.poll(() => lineOf(bot), { timeout: 30_000, interval: 50 }).toEqual(THIS_COMPUTER);
  await toGarage(bot);
  await ends(() => placeView(bot.id)?.state, "done");
  await quiet();
  const kept = JSON.parse(readFileSync(sendFile(), "utf8"));
  delete marksIn(kept)[bot.id]!.line;
  await fx.relaunch();
  writeFileSync(sendFile(), JSON.stringify(kept));
  await fx.relaunch();
  await garageReady();
  return bot;
}

it("a leftover not written down as a line, one failed look at My Cloud, and the app killed as the bot arrives there: it is live on My Cloud alone", async () => {
  const bot = await unwritten("Vic");
  expect(marksIn(JSON.parse(readFileSync(sendFile(), "utf8")))[bot.id], "nobody wrote it down since").toEqual({ team: expect.any(String) });
  let failed = 0, killed = false;
  fx.intercept = (url, init) => {
    if (killed) throw new Error("the app is gone");
    if (atMyCloud(bot, url) && (init.method ?? "GET") === "GET" && !failed) { failed += 1; throw new TypeError("fetch failed"); }
    if (atMyCloud(bot, url) && String(init.body ?? "").includes("arrived")) queueMicrotask(() => { killed = true; });
    return null;
  };
  await fx.call("place-move:start", "local", bot.id, "cloud");
  await expect.poll(() => placeView(bot.id)?.state, { timeout: 60_000, interval: 50 }).toBe("failed");
  expect([placeView(bot.id)!.error, await where(bot.id), await lineOf(bot)], "nothing began").toEqual(["My Cloud can't be reached. The move goes on when it's back.", "garage", THIS_COMPUTER]);
  // What the move does by itself two minutes later.
  await fx.call("place-move:retry", "local", bot.id);
  await expect.poll(() => killed, { timeout: 120_000, interval: 20 }).toBe(true);
  await expect.poll(async () => live(await botOn(fx.onCloud, bot.id)), { timeout: 30_000, interval: 50 }).toBe(true);
  expect(failed).toBe(1);
  await fx.relaunch();
  fx.intercept = null;
  await garageReady();
  await fx.oneHome.kick();
  await expect.poll(async () => { await fx.call("place-move:retry", "local", bot.id); return placeView(bot.id)?.state ?? "done"; }, { timeout: 60_000, interval: 1_000 }).toBe("done").catch(async (error) => { throw new Error(`live: "${await where(bot.id)}"`, { cause: error }); });
  await nowhereTwice(bot, "cloud");
}, hostTimeout(400_000));

it("Move everything after a move that stopped half-way: the bot is live on My Cloud, not a line of the computer it left", async () => {
  const bot = await halfway("Uma");
  await expect.poll(() => lineOf(bot), { timeout: 30_000, interval: 50 }).toEqual(THIS_COMPUTER);
  expect(() => fx.call("cloud-send:move-everything", "local"), "an account that may move single bots only").toThrow("This computer has no My Cloud to keep its bots from.");
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } };
  // Stopped once more, just before its switch: the bot is live here alone, and its line there is as it was.
  let failed = false;
  fx.intercept = (url) => {
    const phase = existsSync(fx.journalFile) ? (JSON.parse(readFileSync(fx.journalFile, "utf8")) as { phase?: string } | null)?.phase : "";
    if (phase !== "final" || !new URL(url).pathname.startsWith("/api/cloud-send")) return null;
    failed = true;
    return new Response("{}", { status: 503 });
  };
  await fx.call("cloud-send:move-everything", "local");
  await expect.poll(async () => { await fx.oneHome.kick(); return failed; }, { timeout: 200_000, interval: 300 }).toBe(true);
  await expect.poll(() => where(bot.id), { timeout: 60_000, interval: 200 }).toBe("here");
  await expect.poll(() => lineOf(bot), { timeout: 60_000, interval: 200 }).toEqual(THIS_COMPUTER);
  fx.intercept = null;
  await fx.call("cloud-send:move-retry", "local");
  await expect.poll(async () => { await fx.oneHome.kick(); return existsSync(fx.journalFile) ? (JSON.parse(readFileSync(fx.journalFile, "utf8")) as { phase?: string }).phase : ""; }, { timeout: 200_000, interval: 500 }).toBe("done");
  expect(live(await botOn(fx.onCloud, bot.id))).toBe(true);
  expect((await fx.local("GET", "/api/move/freeze")).body.frozen).toBe(true);
}, hostTimeout(300_000));
