// A card confirmed on one computer for a bot that lives on another, whose own desktop app is open too and looks at the
// same card all along: only the computer that was asked runs the move, and the bot goes on once. Two desktop apps with
// their servers, and My Cloud. Disposable homes; no network.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ownPlaceKey } from "../electron/own-places.mjs";
import { launchCloudSendFixture, type CloudSendDesk, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import type { MoveAskCard } from "../shared/move-ask.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ON = "Carrying on over here.";
type Side = CloudSendDesk["local"];
type Bot = { id: string; threadId: string; name: string; hidden?: boolean; busy?: boolean; activity?: string; movedTo?: { state: string; team: { id: string } } };
type Row = { role: string; kind: string; text?: string; card?: { requestId?: string; subtitle?: string; moveAsk?: MoveAskCard } };

let fx: CloudSendFixture, desk: CloudSendDesk, homeKey = "", laptopId = "", release = "", looks: NodeJS.Timeout | null = null;
const sides = (): Array<[string, Side]> => [["laptop", fx.local], ["home", desk.local], ["cloud", fx.onCloud]];
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const live = (bot: Bot | undefined) => Boolean(bot && !bot.movedTo && !bot.hidden);
const idle = async (side: Side, bot: Bot) => { const now = await botOn(side, bot.id); return Boolean(now && now.activity !== "working" && !now.busy); };
const rows = async (side: Side, bot: Bot) => ((await side("GET", `/api/threads/${bot.threadId}/messages?limit=500`)).body?.messages ?? []) as Row[];
const cards = async (side: Side, bot: Bot) => (await rows(side, bot)).filter((row) => row.card?.moveAsk);
const ask = async (side: Side, bot: Bot) => (await cards(side, bot)).at(-1)?.card?.moveAsk;
/** Where the bot is live, and on which places it went on by itself, once for each time. */
async function ended(bot: Bot) {
  const where: string[] = [], went: string[] = [];
  for (const [name, side] of sides()) {
    if (live(await botOn(side, bot.id))) where.push(name);
    if (live(await botOn(side, bot.id))) for (const row of await rows(side, bot)) if (row.role === "bot" && row.kind === "text" && row.text?.includes(ON)) went.push(name);
  }
  return { where, went };
}
const write = async (side: Side, bot: Bot, text: string) => expect((await side("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId, sendId: randomUUID() })).status).toBe(202);
/** A bot of the laptop's that lives on the home computer now, asked there to move; the laptop's person pressed Move. `first`: just before that. */
async function askedAtHome(name: string, text: string, key: string, first = () => {}) {
  const bot = (await fx.local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  await write(fx.local, bot, `Hello ${name}.`);
  await expect.poll(async () => await idle(fx.local, bot) && (await rows(fx.local, bot)).length >= 2, { timeout: 60_000, interval: 100 }).toBe(true);
  await fx.call("place-move:start", "local", bot.id, homeKey);
  await expect.poll(async () => live(await botOn(desk.local, bot.id)) && (await botOn(fx.local, bot.id))?.movedTo?.state === "moved", { timeout: 120_000, interval: 200 }).toBe(true);
  await write(desk.local, bot, text);
  await expect.poll(async () => (await cards(desk.local, bot)).length, { timeout: 60_000, interval: 50 }).toBe(1);
  const card = (await cards(desk.local, bot))[0]!;
  // The home computer's app looks at its cards the whole time, as it does at every change there.
  looks = setInterval(() => { void desk.oneHome.kick(); }, 150);
  first();
  const said = await fx.call("place-move:ask", "local", { id: card.card!.requestId!, botId: bot.id, bot: name }, key);
  expect(said).toEqual({ accepted: true });
  return bot;
}
/** The home computer's app wrote no card's move down as its own. */
const homeTookNone = () => { const file = join(dirname(desk.journalFile), "move-asks.json"); expect(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).asks : []).toEqual([]); };

beforeAll(async () => {
  release = join(process.env.TMPDIR ?? "/tmp", `omb-two-computers-${process.pid}`);
  const move = (to: string) => ({ name: "ask_to_move", server: "agents", input: { to, note: "Finish chapter five." } });
  const hold = { name: "Bash", input: { command: "sleep" }, hold: true, release };
  writeFileSync(`${release}-calls.json`, JSON.stringify({ "you now run on": [], "BACK-NOW": [move("this computer")], "CLOUD-SLOW": [move("my cloud"), hold] }));
  writeFileSync(`${release}-replies.json`, JSON.stringify({ "you now run on": ON }));
  const engine = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = ${JSON.stringify(`${release}-calls.json`)}; process.env.FAKE_CLAUDE_MARKER_REPLIES = ${JSON.stringify(`${release}-replies.json`)}; process.env.FAKE_CLAUDE_MARKERS_LATEST = "1";`;
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-two-${Date.now()}`, env: { OMB_ENVIRONMENT_LABEL: "Work laptop" }, desktopEngine: engine, cloudEngine: engine, ownPlaces: true });
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, botMoves: true } };
  desk = await fx.addDesk({ label: "Mac mini", place: true });
  const described = async (base: string) => ((await (await fetch(`${base}/.well-known/openmausbot/environment`)).json()) as { environmentId: string }).environmentId;
  homeKey = ownPlaceKey(await described(desk.base));
  laptopId = await described(fx.desktopBase);
  await fx.placesKnown();
}, hostTimeout(240_000));
afterEach((context) => {
  if (looks) clearInterval(looks);
  looks = null;
  fx.intercept = null;
  if (context.task.result?.state === "fail") console.log(fx.logs().slice(-6000));
});
afterAll(async () => { if (looks) clearInterval(looks); await fx?.close(); for (const end of ["", "-calls.json", "-replies.json"]) rmSync(`${release}${end}`, { force: true }); });

/** The home computer answers no read of a chat: the copy back stands still. */
const stall = () => { fx.intercept = (url) => (url.startsWith(desk.base) && url.includes("/api/cloud-send/chats") ? new Response("{}", { status: 503 }) : null); };

it("back to the laptop, with a copy that stalls and goes on: the home computer's app never takes it up", async () => {
  const bot = await askedAtHome("Golf", "BACK-NOW: come back to this computer.", "computer", stall);
  await expect.poll(async () => (await ask(desk.local, bot))?.state, { timeout: 60_000 }).toBe("moving");
  // The laptop's own word for itself is a computer by its name over there.
  expect(await ask(desk.local, bot)).toMatchObject({ by: laptopId, place: { kind: "home-computer", name: "Work laptop" } });
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect([(await ask(desk.local, bot))?.state, (await ended(bot)).where]).toEqual(["moving", ["home"]]);
  fx.intercept = null;
  await fx.call("place-move:retry", "local");
  await expect.poll(async () => (await ask(desk.local, bot))?.state, { timeout: 120_000, interval: 200 }).toBe("moved");
  await expect.poll(() => idle(fx.local, bot), { timeout: 60_000 }).toBe(true);
  expect(await ended(bot)).toEqual({ where: ["laptop"], went: ["laptop"] });
  expect(await ask(fx.local, bot)).toMatchObject({ state: "moved", wentOn: true, place: { key: "computer", kind: "this-computer" } });
  expect((await cards(desk.local, bot)).at(-1)!.card!.subtitle).toBe("Golf moved to Work laptop.");
  homeTookNone();
}, hostTimeout(300_000));

it("Cancel on the laptop while the copy stalls: the bot stays home, and neither computer has it go on", async () => {
  const bot = await askedAtHome("Hotel", "BACK-NOW: come back to this computer.", "computer", stall);
  await expect.poll(async () => (await ask(desk.local, bot))?.state, { timeout: 60_000 }).toBe("moving");
  await fx.call("place-move:cancel", "local", bot.id);
  fx.intercept = null;
  await expect.poll(async () => (await ask(desk.local, bot))?.state, { timeout: 120_000, interval: 200 }).toBe("cancelled");
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(await ended(bot)).toEqual({ where: ["home"], went: [] });
  expect((await ask(desk.local, bot))?.state).toBe("cancelled");
  homeTookNone();
}, hostTimeout(300_000));

it("on to My Cloud, confirmed on the laptop while the bot still answers: one move, and it goes on there once", async () => {
  rmSync(release, { force: true });
  const bot = await askedAtHome("India", "CLOUD-SLOW: go to my cloud.", "cloud");
  await expect.poll(async () => (await ask(desk.local, bot))?.state, { timeout: 60_000 }).toBe("waiting");
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect((await ask(desk.local, bot))?.state).toBe("waiting");
  writeFileSync(release, "");
  await expect.poll(async () => (await ask(desk.local, bot))?.state, { timeout: 180_000, interval: 200 }).toBe("moved");
  await expect.poll(() => idle(fx.onCloud, bot), { timeout: 60_000 }).toBe(true);
  expect(await ended(bot)).toEqual({ where: ["cloud"], went: ["cloud"] });
  homeTookNone();
}, hostTimeout(300_000));

it("back to the laptop, while the home computer's own app sends everything to My Cloud: one live bot, and the card that came along doesn't stay on its way", async () => {
  const bot = await askedAtHome("Juliet", "BACK-NOW: come back to this computer.", "computer", stall);
  await expect.poll(async () => (await ask(desk.local, bot))?.state, { timeout: 60_000 }).toBe("moving");
  desk.account.state = { ...desk.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } };
  await desk.call("one-home:keep-set", false);
  await expect.poll(async () => { await desk.oneHome.kick(); return desk.oneHome.view()?.phase; }, { timeout: 180_000, interval: 250 }).toBe("done");
  fx.intercept = null;
  await fx.call("place-move:retry", "local");
  await expect.poll(async () => (await ask(fx.onCloud, bot))?.state, { timeout: 120_000, interval: 200 }).toBe("asking");
  expect(await ask(fx.onCloud, bot)).toMatchObject({ error: "Juliet is already moving to My Cloud." });
  // The home computer keeps a stopped copy, which works nowhere.
  expect((await desk.local("GET", "/api/move/freeze")).body.frozen).toBe(true);
  expect(await ended(bot)).toEqual({ where: ["home", "cloud"], went: [] });
}, hostTimeout(400_000));
