// One move at a time has a bot: a move to My Cloud that stopped, or still waits, and the same bot on its way to another
// computer of the person's own, or the other way round. Whatever is pressed on either line, and through whichever way the
// second move began (the card in the chat, the bot's menu, Settings > Devices), the bot ends live in one place, and
// nothing of it was brought to the other one. Main's own wiring, two computers and My Cloud. Disposable homes; no network.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ownPlaceKey } from "../electron/own-places.mjs";
import { launchCloudSendFixture, type CloudSendDesk, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendDesk["local"];
type Bot = { id: string; threadId: string; name: string; hidden?: boolean; busy?: boolean; activity?: string; movedTo?: { state: string; back?: boolean; team: { id: string } } };
type Row = { card?: { requestId?: string; moveAsk?: { state: string } } };
type Entry = { phase: string; stopped?: boolean; bots: Bot[]; returning?: string[] };

let fx: CloudSendFixture, desk: CloudSendDesk, homeKey = "", release = "";
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const rows = async (side: Side, bot: Bot) => ((await side("GET", `/api/threads/${bot.threadId}/messages?limit=500`)).body?.messages ?? []) as Row[];
const idle = async (bot: Bot) => { const now = await botOn(fx.local, bot.id); return Boolean(now && now.activity !== "working" && !now.busy); };
const where = async (bot: Bot) => {
  const at: string[] = [];
  for (const [name, side] of [["laptop", fx.local], ["home", desk.local], ["cloud", fx.onCloud]] as Array<[string, Side]>) { const found = await botOn(side, bot.id); if (found && !found.movedTo && !found.hidden) at.push(name); }
  return at.join("+");
};
const write = async (bot: Bot, text: string) => expect((await fx.local("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId, sendId: randomUUID() })).status).toBe(202);
const journal = () => join(dirname(fx.journalFile), "bot-moves.json");
const cloudMove = (bot: Bot) => (existsSync(journal()) ? (JSON.parse(readFileSync(journal(), "utf8")) as { moves: Entry[] }).moves : []).find((move) => move.phase !== "done" && move.bots.some((entry) => entry.id === bot.id));
const placeView = (bot: Bot) => fx.placeMove.views().find((view) => view.bot.id === bot.id);
const again = () => fx.call("cloud-send:bot-move-retry", "local");
const toCloud = (bot: Bot) => fx.call("cloud-send:move-bots", "local", [bot.id]);
const toHome = (bot: Bot) => fx.call("place-move:start", "local", bot.id, homeKey);
const until = (read: () => unknown, wanted: unknown) => expect.poll(read, { timeout: 120_000, interval: 50 }).toBe(wanted);
/** Nothing more comes of either move: every run has gone as far as it can. */
async function ends(bot: Bot, at: string) {
  await until(() => where(bot), at);
  await again();
  await fx.call("place-move:retry", "local");
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  await fx.oneHome.kick();
  await fx.placeMove.kick();
  expect([await where(bot), cloudMove(bot)]).toEqual([at, undefined]);
}

async function made(name: string) {
  const bot = (await fx.local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  await write(bot, `Hello ${name}.`);
  await expect.poll(async () => await idle(bot) && (await rows(fx.local, bot)).length >= 2, { timeout: 60_000, interval: 100 }).toBe(true);
  return bot;
}
/** Its move to My Cloud fails on the way, and stops for good as the account can't be read. */
async function stops(bot: Bot, fails: (url: string, init?: RequestInit) => boolean = (url) => url.includes("/api/cloud-send")) {
  fx.intercept = (url, init) => (url.startsWith(fx.cloudBase) && fails(url, init) ? new Response("{}", { status: 503 }) : null);
  await toCloud(bot);
  await expect.poll(() => (cloudMove(bot) as { failing?: boolean } | undefined)?.failing, { timeout: 60_000, interval: 50 }).toBe(true);
  fx.account.state = { ...fx.account.state, status: "unavailable" };
  await expect.poll(async () => { await fx.oneHome.kick(); return cloudMove(bot)?.stopped; }, { timeout: 60_000, interval: 100 }).toBe(true);
  fx.account.state = { ...fx.account.state, status: "connected" };
  fx.intercept = null;
  return bot;
}
/** The person's Move on the card the bot puts up in its chat. */
async function byCard(bot: Bot) {
  await write(bot, "HOME-NOW: go to the Mac mini.");
  const card = async () => (await rows(fx.local, bot)).find((row) => row.card?.moveAsk)?.card;
  await expect.poll(async () => (await card())?.moveAsk?.state, { timeout: 60_000, interval: 50 }).toBe("asking");
  await until(() => idle(bot), true);
  await fx.call("place-move:ask", "local", { id: (await card())!.requestId!, botId: bot.id, bot: bot.name }, homeKey);
}

beforeAll(async () => {
  release = join(process.env.TMPDIR ?? "/tmp", `omb-one-at-a-time-${process.pid}`);
  writeFileSync(`${release}-calls.json`, JSON.stringify({ "you now run on": [], "HOME-NOW": [{ name: "ask_to_move", server: "agents", input: { to: "Mac mini", note: "Go on." } }], "HOLD-ON": [{ name: "Bash", input: { command: "sleep" }, hold: true, release }] }));
  const engine = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = ${JSON.stringify(`${release}-calls.json`)}; process.env.FAKE_CLAUDE_MARKERS_LATEST = "1";`;
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-one-${Date.now()}`, env: { OMB_ENVIRONMENT_LABEL: "Work laptop" }, desktopEngine: engine, cloudEngine: engine, ownPlaces: true });
  fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } };
  await fx.call("one-home:keep-set", "local", true);
  desk = await fx.addDesk({ label: "Mac mini", place: true });
  await desk.call("one-home:keep-set", true);
  homeKey = ownPlaceKey(((await (await fetch(`${desk.base}/.well-known/openmausbot/environment`)).json()) as { environmentId: string }).environmentId);
  await fx.placesKnown();
}, hostTimeout(240_000));
afterEach((context) => {
  fx.intercept = null;
  if (context.task.result?.state === "fail") console.log(fx.logs().slice(-6000));
});
afterAll(async () => { await fx?.close(); for (const end of ["", "-calls.json"]) rmSync(`${release}${end}`, { force: true }); });

it.each([["the card", "copy"], ["the card", "final"], ["the menu", "copy"], ["the menu", "final"]])("a move to My Cloud that stopped, then %s moves the bot home, and Try again on the old line during the %s step", async (by, step) => {
  const bot = await stops(await made(`${by === "the card" ? "Card" : "Menu"} ${step}`));
  let pressed = 0;
  fx.intercept = (url) => {
    if (url.startsWith(desk.base) && url.includes("/api/cloud-send/") && (step === "copy" || placeView(bot)?.step === "final") && pressed++ < 2) void again();
    return null;
  };
  await (by === "the card" ? byCard(bot) : toHome(bot));
  await expect.poll(() => pressed, { timeout: 60_000, interval: 20 }).toBeGreaterThan(0);
  await ends(bot, "home");
  expect(await botOn(fx.onCloud, bot.id)).toBeUndefined();
}, hostTimeout(300_000));

it("a move to My Cloud that waits for the bot to finish: Devices starts no other one, and the bot goes to My Cloud alone", async () => {
  const bot = await made("Waits");
  await write(bot, "HOLD-ON: work.");
  await until(() => idle(bot), false);
  await toCloud(bot);
  await until(() => cloudMove(bot)?.phase, "freeze");
  await expect(toHome(bot)).rejects.toThrow("Waits is already moving to My Cloud.");
  writeFileSync(release, "");
  await ends(bot, "cloud");
  expect([await botOn(desk.local, bot.id), placeView(bot)]).toEqual([undefined, undefined]);
}, hostTimeout(300_000));

it("while the bot is on its way home, a move to My Cloud doesn't begin", async () => {
  const bot = await made("Goes");
  fx.intercept = (url) => (url.startsWith(desk.base) && url.includes("/api/cloud-send/chats") ? new Response("{}", { status: 503 }) : null);
  await toHome(bot);
  await expect(toCloud(bot)).rejects.toThrow("Goes is already moving to Mac mini.");
  fx.intercept = null;
  await fx.call("place-move:retry", "local");
  await ends(bot, "home");
  expect(await botOn(fx.onCloud, bot.id)).toBeUndefined();
}, hostTimeout(300_000));

it("a move home that stopped, then My Cloud, and Try again on the old line: it goes to My Cloud alone", async () => {
  const bot = await made("Turns");
  fx.intercept = (url) => (url.startsWith(desk.base) && url.includes("/api/cloud-send/files?") ? Response.json({ files: [], space: { freeBytes: 0 } }) : null);
  await toHome(bot);
  await until(() => placeView(bot)?.state, "refused");
  let pressed = 0;
  fx.intercept = (url) => { if (url.startsWith(fx.cloudBase) && url.includes("/api/cloud-send") && pressed++ < 2) void fx.call("place-move:retry", "local"); return null; };
  await toCloud(bot);
  await expect.poll(() => pressed, { timeout: 60_000, interval: 20 }).toBeGreaterThan(0);
  await ends(bot, "cloud");
  expect(await botOn(desk.local, bot.id)).toBeUndefined();
}, hostTimeout(300_000));

it("a bot whose stopped move still holds its line on My Cloud goes home, and from there to My Cloud", async () => {
  const bot = await made("Lines");
  await toCloud(bot);
  await until(() => where(bot), "cloud");
  await expect.poll(async () => { await fx.call("place-move:start", "local", bot.id, "computer").catch(() => null); return where(bot); }, { timeout: 120_000, interval: 500 }).toBe("laptop");
  await until(() => placeView(bot)?.state, "done");
  // My Cloud takes neither the chats nor the end of its hold.
  await stops(bot, (url, init) => url.includes("/api/cloud-send/") || (init?.method === "DELETE" && url.includes("/api/bot-moves/")));
  expect(cloudMove(bot)?.returning).toEqual([bot.id]);
  expect((await botOn(fx.onCloud, bot.id))?.movedTo).toMatchObject({ back: true });
  await toHome(bot);
  await until(() => where(bot), "home");
  await expect.poll(async () => (await botOn(fx.onCloud, bot.id))?.movedTo?.back ?? false, { timeout: 60_000, interval: 100 }).toBe(false);
  await until(() => placeView(bot)?.state, "done");
  await fx.call("place-move:start", "local", bot.id, "cloud");
  await ends(bot, "cloud");
}, hostTimeout(400_000));

it("the app killed in between, with the move that stopped still in its journal: Try again after the restart leaves the bot to the move home", async () => {
  const bot = await stops(await made("Restart"));
  const before = readFileSync(journal(), "utf8");
  await toHome(bot);
  await until(async () => (await botOn(fx.local, bot.id))?.movedTo?.state, "moving");
  // As if it was killed after the move home was written down, and before the one that stopped let go of the bot.
  writeFileSync(journal(), before);
  await fx.relaunch({ kill: true });
  expect(cloudMove(bot)?.stopped).toBe(true);
  await again();
  await fx.placesKnown();
  await again();
  await expect.poll(async () => { await fx.placeMove.kick(); return where(bot); }, { timeout: 120_000, interval: 250 }).toBe("home");
  writeFileSync(journal(), before);
  await ends(bot, "home");
  expect(await botOn(fx.onCloud, bot.id)).toBeUndefined();
}, hostTimeout(300_000));
