// A computer at home whose own app is moving its bots away, while this computer's app moves one of them: only one of the
// two takes the bot, decided by the home computer's own server (server/bot-moves.ts, `leaving`), so it never ends up live
// in two places. Two desktop apps with their servers, and My Cloud. Disposable homes; no network.
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ownPlaceKey } from "../electron/own-places.mjs";
import { launchCloudSendFixture, type CloudSendDesk, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendDesk["local"];
type Bot = { id: string; threadId: string; name: string; hidden?: boolean; busy?: boolean; activity?: string; movedTo?: { state: string; back?: boolean; team: { id: string } } };

let fx: CloudSendFixture, desk: CloudSendDesk, homeKey = "", release = "";
const sides = (): Array<[string, Side]> => [["laptop", fx.local], ["home", desk.local], ["cloud", fx.onCloud]];
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
/** Where the bot can work now: a computer whose bots all moved away keeps a stopped copy, which works nowhere. */
async function where(id: string) {
  const found = await Promise.all(sides().map(async ([name, side]) => {
    const bot = await botOn(side, id), stopped = (await side("GET", "/api/move/freeze")).body?.frozen === true;
    return bot && !bot.movedTo && !bot.hidden && !stopped ? name : "";
  }));
  return found.filter(Boolean).join("+") || "none";
}
const move = (id: string) => fx.placeMove.views().find((view: { bot: { id: string } }) => view.bot.id === id);
const state = (id: string) => move(id)?.state ?? "gone";
const write = async (side: Side, bot: Bot, text: string) => expect((await side("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId, sendId: randomUUID() })).status).toBe(202);
const idle = async (side: Side, bot: Bot) => { const now = await botOn(side, bot.id); return Boolean(now && now.activity !== "working" && !now.busy); };
async function made(side: Side, name: string) {
  const bot = (await side("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  await write(side, bot, `Hello ${name}.`);
  await expect.poll(() => idle(side, bot), { timeout: 60_000, interval: 100 }).toBe(true);
  return bot;
}
/** A bot of this computer's that lives on the home computer now, by a move of this computer's app. */
async function atHome(name: string) {
  const bot = await made(fx.local, name);
  await fx.call("place-move:start", "local", bot.id, homeKey);
  await expect.poll(() => where(bot.id), { timeout: 120_000, interval: 200 }).toBe("home");
  await expect.poll(() => state(bot.id), { timeout: 60_000 }).toBe("done");
  await fx.call("place-move:seen", "local", bot.id);
  return bot;
}
const keyOf = async (at: CloudSendDesk) => ownPlaceKey(((await (await fetch(`${at.base}/.well-known/openmausbot/environment`)).json()) as { environmentId: string }).environmentId);
const done = (open: boolean) => (open ? writeFileSync(release, "") : rmSync(release, { force: true }));

beforeAll(async () => {
  release = join(process.env.TMPDIR ?? "/tmp", `omb-leaving-${process.pid}`);
  writeFileSync(`${release}-calls.json`, JSON.stringify({ "SLOWLY": [{ name: "Bash", input: { command: "sleep" }, hold: true, release }] }));
  const engine = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = ${JSON.stringify(`${release}-calls.json`)}; process.env.FAKE_CLAUDE_MARKERS_LATEST = "1";`;
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-leaving-${Date.now()}`, env: { OMB_ENVIRONMENT_LABEL: "Work laptop" }, desktopEngine: engine, cloudEngine: engine, ownPlaces: true });
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, botMoves: true } };
  desk = await fx.addDesk({ label: "Mac mini", place: true });
  homeKey = await keyOf(desk);
  await fx.placesKnown();
}, hostTimeout(240_000));
afterEach((context) => { done(true); fx.intercept = null; if (context.task.result?.state === "fail") console.log(fx.logs().slice(-6000)); });
afterAll(async () => { await fx?.close(); for (const end of ["", "-calls.json"]) rmSync(`${release}${end}`, { force: true }); });

it("its app moves one bot to My Cloud: the copy is there already, and this computer can't take that bot too", async () => {
  const bot = await atHome("Scout");
  done(false);
  await write(desk.local, bot, "SLOWLY: take your time.");
  await desk.call("cloud-send:move-bots", [bot.id]);
  await expect.poll(async () => Boolean(await botOn(fx.onCloud, bot.id)), { timeout: 120_000, interval: 200 }).toBe(true);
  await fx.call("place-move:start", "local", bot.id, "computer");
  await expect.poll(() => state(bot.id), { timeout: 60_000, interval: 200 }).toBe("refused");
  expect(move(bot.id)?.error).toBe("Scout is already moving to My Cloud.");
  done(true);
  await expect.poll(() => where(bot.id), { timeout: 120_000, interval: 200 }).toBe("cloud");
  // That move is over: another bot there moves again.
  const next = await atHome("Pixel");
  await fx.call("place-move:start", "local", next.id, "computer");
  await expect.poll(() => where(next.id), { timeout: 120_000, interval: 200 }).toBe("laptop");
}, hostTimeout(400_000));

it("it hears so only as it asks for the bot: the move is over at once, with that reason, and nothing is left held", async () => {
  const bot = await atHome("Sprout");
  let asked = 0;
  // Between the last look and the hold, the home computer's own app began.
  fx.intercept = (url, init) => (url === `${desk.base}/api/bot-moves/${bot.id}` && init.method === "POST" && String(init.body).includes('"place-moving"') && asked++ === 0
    ? new Response(JSON.stringify({ error: "Sprout is already moving to My Cloud.", leaving: "My Cloud" }), { status: 409, headers: { "content-type": "application/json" } }) : null);
  await fx.call("place-move:start", "local", bot.id, "computer");
  await expect.poll(() => state(bot.id), { timeout: 60_000, interval: 50 }).toSatisfy((now: string) => now === "refused" || now === "failed");
  expect([asked, state(bot.id), move(bot.id)?.error]).toEqual([1, "refused", "Sprout is already moving to My Cloud."]);
  expect(await where(bot.id)).toBe("home");
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  expect([asked, state(bot.id), (await desk.local("GET", `/api/bot-moves/${bot.id}`)).body?.movedTo ?? null], "nothing goes on by itself").toEqual([1, "refused", null]);
  // Try again asks once more, and that one goes.
  await fx.call("place-move:retry", "local");
  await expect.poll(() => where(bot.id), { timeout: 120_000, interval: 200 }).toBe("laptop");
}, hostTimeout(300_000));

it("this computer holds a bot first: the move of everything waits for it, and copies no second one", async () => {
  const bot = await atHome("Rover");
  let kicked = false;
  const seen = new Set<string>();
  // The first thing this computer reads there once it holds the bot: the home computer's own app starts just then.
  fx.intercept = (url) => {
    if (!kicked && url.startsWith(desk.base) && move(bot.id)?.step === "final") { kicked = true; desk.account.state = { ...desk.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } }; void desk.call("one-home:keep-set", false); }
    return null;
  };
  await fx.call("place-move:start", "local", bot.id, "computer");
  await expect.poll(async () => { if (await botOn(fx.onCloud, bot.id)) seen.add(await where(bot.id)); return where(bot.id); }, { timeout: 120_000, interval: 50 }).toBe("laptop");
  expect(kicked).toBe(true);
  expect([...seen]).toEqual([]);
  await expect.poll(() => desk.oneHome.view()?.phase, { timeout: 180_000, interval: 250 }).toBe("done");
  expect(await where(bot.id)).toBe("laptop");
}, hostTimeout(400_000));

it("its app sends everything to My Cloud: this computer can't take a bot from under it, nor bring one there", async () => {
  // A third computer, whose bots nobody has decided about yet.
  desk = await fx.addDesk({ label: "Studio Mac", place: true });
  desk.account.state = { ...desk.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } };
  homeKey = await keyOf(desk);
  await fx.placesKnown();
  const bot = await atHome("Otter"), slow = await made(desk.local, "Slow"), here = await made(fx.local, "Finch");
  done(false);
  await write(desk.local, slow, "SLOWLY: take your time.");
  // Everything was copied ahead, and the move waits for Slow to finish: My Cloud lists Otter already.
  void desk.oneHome.kick();
  await expect.poll(async () => Boolean(await botOn(fx.onCloud, bot.id)) && desk.oneHome.view()?.phase, { timeout: 120_000, interval: 200 }).toBe("wait");
  await fx.call("place-move:start", "local", bot.id, "computer");
  await expect.poll(() => state(bot.id), { timeout: 60_000, interval: 200 }).toBe("refused");
  expect(move(bot.id)?.error).toBe("Otter is already moving to My Cloud.");
  await fx.call("place-move:start", "local", here.id, homeKey);
  await expect.poll(() => state(here.id), { timeout: 60_000, interval: 200 }).toBe("refused");
  expect(move(here.id)?.error).toBe("Studio Mac is moving its bots to My Cloud, so nothing was moved.");
  done(true);
  await expect.poll(() => desk.oneHome.view()?.phase, { timeout: 180_000, interval: 250 }).toBe("done");
  expect([await where(bot.id), await where(here.id)]).toEqual(["cloud", "laptop"]);
}, hostTimeout(400_000));

it("a computer on a release whose holds never lapsed: no bot goes there or comes from there until it is updated", async () => {
  desk = await fx.addDesk({ label: "Old iMac", place: true });
  homeKey = await keyOf(desk);
  await fx.placesKnown();
  const bot = await atHome("Robin"), said = await (await fetch(`${desk.base}/.well-known/openmausbot/environment`)).json() as { capabilities: { botMove?: number } };
  expect(said.capabilities.botMove).toBe(2);
  // What such a release says of itself, asked by an app that read the new word a moment ago.
  const older = () => new Response(JSON.stringify({ ...said, capabilities: { ...said.capabilities, botMove: 1 } }), { headers: { "content-type": "application/json" } });
  fx.intercept = (url) => (url === `${desk.base}/.well-known/openmausbot/environment` ? older() : null);
  await fx.call("place-move:start", "local", bot.id, "computer");
  await expect.poll(() => state(bot.id), { timeout: 60_000, interval: 200 }).toBe("refused");
  expect(move(bot.id)?.error).toBe("Update Old iMac to move bots here.");
  expect(await where(bot.id)).toBe("home");
  // An app that starts now lists it with that reason, and begins nothing.
  await fx.relaunch();
  await fx.placesKnown();
  const listed = await fx.call<{ places: Array<{ key: string; state: string }> }>("place-move:state", "local");
  expect(listed.places.find((place) => place.key === homeKey)?.state).toBe("update");
  await expect(fx.call("place-move:start", "local", bot.id, "computer")).rejects.toThrow("Update Old iMac to move bots here.");
  await expect(fx.call("place-move:start", "local", (await made(fx.local, "Wren")).id, homeKey)).rejects.toThrow("Update Old iMac to move bots here.");
}, hostTimeout(300_000));
