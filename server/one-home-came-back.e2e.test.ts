// Move everything, with bots among them that lived on My Cloud before and came back: each left a line there that says it
// lives on this computer. Main's own wiring (scripts/testing/cloud-send-fixture.ts); no network.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Bot = { id: string; name: string; threadId: string; soul?: string; title?: string; hidden?: boolean; chiefOfStaff?: boolean; movedTo?: { state: string; back?: boolean; team: { id: string } } };
let fx: CloudSendFixture;
const movable = () => ({ status: "ready", origin: fx.cloudBase, moves: true });
// A fresh pair of homes for each test: a move of everything is one-way.
beforeEach(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-came-back-${randomBytes(8).toString("hex")}`, env: { OMB_ENVIRONMENT_LABEL: "MacBook Air" } });
  fx.account.state = { ...fx.account.state, machine: movable() };
}, hostTimeout(90_000));
afterEach(async () => { await fx?.close(); });

const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const journal = () => (existsSync(fx.journalFile) ? JSON.parse(readFileSync(fx.journalFile, "utf8")) as { phase: string; lines?: Array<{ id: string }>; version?: string } | null : null);
const file = (side: "desktop" | "cloud", bot: Bot, name: string) => join(fx.root, side, ".openmausbot", "workspaces", bot.id, name);
const texts = async (side: Side, bot: Bot) => ((await side("GET", `/api/threads/${bot.threadId}/messages?limit=500`)).body.messages as Array<{ role: string; text?: string }>).filter((row) => row.role === "user").map((row) => row.text);
async function says(side: Side, bot: Bot, text: string) {
  expect((await side("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(async () => { const seen = await botOn(side, bot.id) as Bot & { busy?: boolean; activity?: string }; return !seen.busy && seen.activity !== "working"; }, { timeout: 60_000, interval: 100 }).toBe(true);
}

/** A bot that worked on My Cloud for a while and came back here, where it went on. */
async function cameBack(name: string) {
  const bot = (await fx.local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { soul: `You are ${name}.` })).status).toBe(200);
  mkdirSync(file("desktop", bot, ""), { recursive: true });
  writeFileSync(file("desktop", bot, "notes.md"), "first\n");
  await fx.call("cloud-send:move-bots", "local", [bot.id]);
  await expect.poll(async () => (await botOn(fx.local, bot.id))?.movedTo?.state, { timeout: 120_000, interval: 100 }).toBe("moved");
  expect((await fx.onCloud("PATCH", `/api/bots/${bot.id}`, { soul: `You are ${name}, on My Cloud.`, title: "Reporter" })).status).toBe(200);
  await says(fx.onCloud, bot, "Said on My Cloud.");
  await fx.call("place-move:start", "local", bot.id, "computer");
  await expect.poll(() => fx.placeMove.views().find((view) => view.bot.id === bot.id)?.state, { timeout: 120_000, interval: 100 }).toBe("done");
  expect((await fx.local("PATCH", `/api/bots/${bot.id}`, { soul: `You are ${name}, back home.` })).status).toBe(200);
  await says(fx.local, bot, "Said here since.");
  writeFileSync(file("desktop", bot, "notes.md"), "newest, from here\n");
  return bot;
}

const said = () => `${JSON.stringify(journal())}\n${fx.logs().split("\n").filter((line) => line.startsWith("[main")).join("\n")}`;
async function until(phase: string) {
  for (let round = 0; round < 400 && journal()?.phase !== phase; round++) { await fx.oneHome.kick(); if (journal()?.phase !== phase) await new Promise((resolve) => setTimeout(resolve, 500)); }
  expect(journal()?.phase, said()).toBe(phase);
}
const frozen = async () => (await fx.local("GET", "/api/move/freeze")).body.frozen as boolean;
/** Where the bot takes turns: here unless frozen or gone, and on My Cloud unless it is a line or held there. */
async function livesAt(bot: Bot) {
  const [here, there] = [await botOn(fx.local, bot.id), await botOn(fx.onCloud, bot.id)];
  return [...(here && !here.movedTo && !(await frozen()) ? ["here"] : []), ...(there && !there.movedTo ? ["My Cloud"] : [])];
}
async function expectWhole(bot: Bot) {
  const there = (await botOn(fx.onCloud, bot.id))!;
  expect({ hidden: there.hidden === true, line: there.movedTo ?? null }, said()).toEqual({ hidden: false, line: null });
  expect(there).toMatchObject({ soul: `You are ${bot.name}, back home.`, title: "Reporter" });
  expect(await texts(fx.onCloud, bot)).toEqual(["Said on My Cloud.", "Said here since."]);
  expect(readFileSync(file("cloud", bot, "notes.md"), "utf8")).toBe("newest, from here\n");
}
const later = { type: "interval", everyMinutes: 1_440, anchorAt: Date.now() + 2 * 86_400_000 };
async function routine(bot: Bot, name: string) {
  const made = (await fx.local("POST", "/api/routines", { name, prompt: "Say hello.", botId: bot.id, schedule: later, durationMinutes: 15 }));
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
}
const switches = async (side: Side) => ((await side("GET", "/api/routines")).body.routines as Array<{ name: string; enabled: boolean }>).map((one) => [one.name, one.enabled]).sort();
/** An app from before this one: it sees no line on My Cloud, so its move writes into one that stays hidden. */
const olderApp = () => { fx.intercept = (url, init) => (new URL(url).pathname === "/api/bots" && (init.method ?? "GET") === "GET" ? Response.json({ bots: [] }) : null); };

it("a bot that came back from My Cloud is live there again after Move everything, wherever the app is killed, and never in both places", async () => {
  const vic = await cameBack("Vic"), ada = await cameBack("Ada"), kit = await cameBack("Kit");
  await routine(vic, "Vic's morning");
  // Ada was archived here since, and Kit is this computer's Chief.
  expect((await fx.local("PATCH", `/api/bots/${ada.id}`, { hidden: true })).status).toBe(200);
  expect((await fx.local("PATCH", `/api/bots/${kit.id}`, { chiefOfStaff: true })).status).toBe(200);
  const other = (await fx.local("POST", "/api/bots", { name: "Newt", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  const room = (await fx.local("POST", "/api/groups", { name: "Desk", memberIds: [vic.id, other.id] })).body;
  expect(await botOn(fx.onCloud, vic.id), "what it left on My Cloud").toMatchObject({ hidden: true, movedTo: { state: "moved" } });

  // Killed at each phase, and at each change of the lines the journal keeps: as they are held, and as each arrives.
  const at = new Set<string>(), seen: string[] = [];
  let killed = false;
  const dead = () => { throw new Error("the app was killed"); };
  fx.beforeJournalWrite = (value) => {
    // A killed app does nothing more: no write lands and nothing is asked until it opens again.
    if (killed) dead();
    const point = `${value?.phase} ${(value?.lines ?? []).length}`;
    if (at.has(point)) return;
    at.add(point);
    seen.push(point);
    killed = true;
    dead();
  };
  fx.intercept = () => (killed ? dead() : null);
  await fx.call("cloud-send:move-everything", "local").catch(() => {});
  for (let round = 0; round < 400 && journal()?.phase !== "done"; round++) {
    for (const bot of [vic, ada, kit]) expect((await livesAt(bot)).length, `${bot.name} lives in one place at most (${seen.at(-1)})`).toBeLessThanOrEqual(1);
    if (killed) { await fx.relaunch(); killed = false; }
    await fx.oneHome.kick();
    if (!killed && journal()?.phase !== "done") await new Promise((resolve) => setTimeout(resolve, 300));
  }
  fx.beforeJournalWrite = null;
  fx.intercept = null;
  expect(journal()?.phase, said()).toBe("done");
  expect(seen).toEqual(expect.arrayContaining(["copy 0", "copy 3", "wait 3", "freeze 3", "final 3", "check 3", "switch 3", "switch 2", "switch 1", "switch 0", "done 0"]));
  expect(await frozen()).toBe(true);
  await expectWhole(vic);
  await expectWhole(kit);
  expect(await switches(fx.onCloud)).toEqual([["Vic's morning", true]]);
  expect(await botOn(fx.onCloud, ada.id), "archived here, archived there").toMatchObject({ hidden: true, soul: "You are Ada, back home." });
  expect((await botOn(fx.onCloud, ada.id))!.movedTo).toBeUndefined();
  expect((await botOn(fx.onCloud, kit.id))!.chiefOfStaff, "the Chief here is the Chief there").toBe(true);
  const rooms = (await fx.onCloud("GET", "/api/bots")).body.groups as Array<{ name: string; memberIds: string[] }>;
  expect(rooms.find((one) => one.name === "Desk")?.memberIds.sort(), JSON.stringify(room)).toEqual([vic.id, other.id].sort());
  expect((await fx.check()).gaps).toMatchObject({ items: [], parts: [], files: [], conversations: [] });
  await says(fx.onCloud, vic, "Are you there?");
}, hostTimeout(900_000));

it("a move that stops before its switch leaves the bot live here and its line on My Cloud as it was, and a later one takes it", async () => {
  const vic = await cameBack("Vic");
  const line = (await botOn(fx.onCloud, vic.id))!.movedTo;
  let held = 0;
  // My Cloud answers nothing once this computer is frozen, until the person keeps the bots here.
  fx.intercept = (url) => {
    if (journal()?.phase !== "final" || !new URL(url).pathname.startsWith("/api/cloud-send")) return null;
    held = journal()?.lines?.length ?? 0;
    return new Response("{}", { status: 503 });
  };
  await fx.call("cloud-send:move-everything", "local");
  await expect.poll(async () => { await fx.oneHome.kick(); return held; }, { timeout: 200_000, interval: 300 }).toBe(1);
  await expect.poll(async () => await livesAt(vic), { timeout: 60_000, interval: 200 }).toEqual(["here"]);
  fx.intercept = null;
  await expect.poll(async () => (await botOn(fx.onCloud, vic.id))!.movedTo, { timeout: 30_000, interval: 200 }).toMatchObject({ state: "moved", team: line!.team });
  expect((await botOn(fx.onCloud, vic.id))!.movedTo!.back).toBeUndefined();
  await says(fx.local, vic, "Still here?");
  await fx.call("one-home:keep-set", "local", true);
  expect(await livesAt(vic)).toEqual(["here"]);
  await fx.call("one-home:keep-set", "local", false);
  await until("done");
  expect(await livesAt(vic)).toEqual(["My Cloud"]);
  expect(await texts(fx.onCloud, vic)).toEqual(["Said on My Cloud.", "Said here since.", "Still here?"]);
}, hostTimeout(600_000));

it("a bot an older app's move left live nowhere is live on My Cloud at the first start of a newer one, with what it did here", async () => {
  const vic = await cameBack("Vic");
  await routine(vic, "Vic's morning");
  olderApp();
  await fx.call("cloud-send:move-everything", "local");
  await until("done");
  expect(await livesAt(vic), "what the older app left").toEqual([]);
  fx.intercept = null;
  writeFileSync(fx.journalFile, JSON.stringify({ ...journal(), version: "0.1.1" }));
  await fx.relaunch();
  await expect.poll(async () => { await fx.oneHome.kick(); return journal()?.version; }, { timeout: 120_000, interval: 500 }).not.toBe("0.1.1");
  expect(journal()?.lines).toBeUndefined();
  expect(await livesAt(vic), said()).toEqual(["My Cloud"]);
  await expectWhole(vic);
  expect(await switches(fx.onCloud)).toEqual([["Vic's morning", true]]);
  await says(fx.onCloud, vic, "Are you there?");
}, hostTimeout(600_000));

it("a bot an older app's move left live nowhere is live here once this computer's bots come home", async () => {
  const vic = await cameBack("Vic");
  olderApp();
  await fx.call("cloud-send:move-everything", "local");
  await until("done");
  await fx.call("one-home:keep-set", "cloud", true);
  await until("back");
  await fx.relaunch({ kill: false });
  await fx.oneHome.kick();
  expect(await livesAt(vic), said()).toEqual(["here"]);
  expect((await botOn(fx.local, vic.id))!.hidden).not.toBe(true);
  await says(fx.local, vic, "Home?");
}, hostTimeout(600_000));

it("a bot that came back by way of a server of the person's own is live on My Cloud too, and one kept here as it switches comes home live", async () => {
  const vic = await cameBack("Vic"), garage = { id: "place-s0123abcd", name: "Garage server" };
  const from = (await botOn(fx.onCloud, vic.id))!.movedTo!.team.id;
  const step = async (side: Side, body: Record<string, unknown>) => { const said = await side("POST", `/api/bot-moves/${vic.id}`, { v: 1, team: garage, ...body }); expect(said.status, JSON.stringify(said.body)).toBe(200); };
  // As the two moves leave it: My Cloud's line names the server, and this computer's own record says the bot came from there.
  await step(fx.onCloud, { state: "repoint", from });
  for (const state of ["place-moving", "place-moved", "place-returning"]) await step(fx.local, { state });
  await step(fx.local, { state: "place-arrived", on: [] });
  expect(await livesAt(vic)).toEqual(["here"]);

  // The person keeps the bots here just as the move switches: My Cloud still holds the bot, and gives no answer.
  let refusing = true;
  fx.intercept = (_url, init) => (refusing && init.method === "POST" && String(init.body).includes("arrived") ? new Response("{}", { status: 503 }) : null);
  await fx.call("cloud-send:move-everything", "local");
  await until("switch");
  expect(await livesAt(vic), "until My Cloud answers").toEqual([]);
  refusing = false;
  await fx.call("one-home:keep-set", "local", true);
  await until("back");
  await fx.relaunch({ kill: false });
  await fx.oneHome.kick();
  expect(await livesAt(vic), said()).toContain("here");
  await says(fx.local, vic, "Home?");

  await fx.call("one-home:keep-set", "local", false);
  await until("done");
  expect(await livesAt(vic)).toEqual(["My Cloud"]);
  expect(await texts(fx.onCloud, vic)).toEqual(["Said on My Cloud.", "Said here since.", "Home?"]);
}, hostTimeout(600_000));
