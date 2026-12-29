// One move at a time has a bot, end to end: a move to My Cloud that stopped, and the same bot on its way to a server of the
// person's own, or the other way round, with "Try again" pressed in between. Whatever is pressed and in which order, the
// bot is live in one place at the end and never in two. Main's own wiring (scripts/testing/cloud-send-fixture.ts); no network.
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
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } };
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
