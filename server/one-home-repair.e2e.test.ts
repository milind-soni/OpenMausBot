// A bot that came back from My Cloud and that an older app's move of everything left live nowhere: at the first start of a
// newer app it is live on My Cloud, or on this computer when its bots are home again. Main's own wiring
// (scripts/testing/cloud-send-fixture.ts); no network.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cameBackHelpers, type Bot, type Side } from "../scripts/testing/came-back.ts";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

let fx: CloudSendFixture;
const movable = () => ({ status: "ready", origin: fx.cloudBase, moves: true });
beforeEach(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-repair-${randomBytes(8).toString("hex")}`, env: { OMB_ENVIRONMENT_LABEL: "MacBook Air" } });
  fx.account.state = { ...fx.account.state, machine: movable() };
}, hostTimeout(90_000));
afterEach(async () => { await fx?.close(); });

const { botOn, journal, file, texts, says, cameBack, said, until, livesAt, expectWhole, routine, switches, olderApp } = cameBackHelpers(() => fx);
const change = (more: Record<string, unknown>) => writeFileSync(fx.journalFile, JSON.stringify({ ...journal(), ...more }));

/** An older app's whole move, and its journal as that app left it. */
async function leftBehind(...bots: Bot[]) {
  olderApp();
  await fx.call("cloud-send:move-everything", "local");
  await until("done");
  for (const bot of bots) expect(await livesAt(bot), "what the older app left").toEqual([]);
  fx.intercept = null;
  change({ version: "0.1.1", linesAt: undefined });
}
/** One try of the newer app, as each hour's. */
async function tryNow() { change({ retryAt: undefined }); await fx.oneHome.kick(); }
const garage = { id: "place-s0123abcd", name: "Garage server" };
async function step(side: Side, bot: Bot, body: Record<string, unknown>) {
  const answer = await side("POST", `/api/bot-moves/${bot.id}`, { v: 1, team: garage, ...body });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
}

it("it is live on My Cloud with what it did here, and what the person changed on My Cloud since stays theirs", async () => {
  const vic = await cameBack("Vic"), ada = await cameBack("Ada");
  for (const bot of [vic, ada]) await routine(bot, `${bot.name}'s morning`);
  await leftBehind(vic, ada);
  const routines = async () => (await fx.onCloud("GET", "/api/routines")).body.routines as Array<{ id: string; name: string; prompt: string; enabled: boolean }>;
  const morning = (await routines()).find((one) => one.name === "Ada's morning")!;
  expect((await fx.onCloud("PATCH", `/api/routines/${morning.id}`, { prompt: "Changed on My Cloud." })).status).toBe(200);
  expect((await fx.onCloud("PATCH", `/api/bots/${ada.id}`, { soul: "Changed on My Cloud." })).status).toBe(200);
  writeFileSync(file("cloud", ada, "notes.md"), "changed on My Cloud\n");
  await fx.relaunch();
  await tryNow();
  expect(journal()?.version, said()).toBe("0.1.120");
  expect(journal(), "the first try was enough").not.toHaveProperty("left");
  expect(journal()).not.toHaveProperty("lines");
  await expectWhole(vic);
  expect(await livesAt(ada)).toEqual(["My Cloud"]);
  expect((await botOn(fx.onCloud, ada.id))!.soul).toBe("Changed on My Cloud.");
  expect(readFileSync(file("cloud", ada, "notes.md"), "utf8")).toBe("changed on My Cloud\n");
  expect((await routines()).map((one) => [one.name, one.prompt, one.enabled]).sort()).toEqual([["Ada's morning", "Changed on My Cloud.", true], ["Vic's morning", "Say hello.", true]]);
  expect(await switches(fx.onCloud)).toHaveLength(2);
  await says(fx.onCloud, vic, "Are you there?");
}, hostTimeout(600_000));

it("what My Cloud can't take for a moment goes at the next try, before the bot is live there", async () => {
  const vic = await cameBack("Vic");
  await leftBehind(vic);
  let refused = 0;
  fx.intercept = (url, init) => (init.method === "PATCH" && new URL(url).pathname === `/api/bots/${vic.id}` ? (refused++, new Response("{}", { status: 503 })) : null);
  await fx.relaunch();
  await tryNow();
  expect(refused).toBeGreaterThan(0);
  expect(journal()?.version, said()).toBe("0.1.1");
  expect(await livesAt(vic), "not live yet without its settings").toEqual([]);
  fx.intercept = null;
  await tryNow();
  expect(journal()?.version, said()).toBe("0.1.120");
  expect(journal()).not.toHaveProperty("left");
  await expectWhole(vic);
}, hostTimeout(600_000));

it("what My Cloud never takes doesn't keep the bot away for good: it is live after a few tries, and the done line names what stayed", async () => {
  const vic = await cameBack("Vic");
  await leftBehind(vic);
  change({ told: true });
  writeFileSync(file("desktop", vic, "report.md"), "made here since\n");
  fx.intercept = (url, init) => {
    const path = new URL(url).pathname;
    return (init.method === "PATCH" && path === `/api/bots/${vic.id}`) || (path === "/api/cloud-send/files" && (init.method ?? "GET") !== "GET") ? new Response("{}", { status: 503 }) : null;
  };
  await fx.relaunch();
  for (let round = 1; round < 3; round++) {
    await tryNow();
    expect(journal()?.version, said()).toBe("0.1.1");
    expect(await livesAt(vic)).toEqual([]);
  }
  await tryNow();
  expect(journal()?.version, said()).toBe("0.1.120");
  expect(await livesAt(vic)).toEqual(["My Cloud"]);
  expect((fx.oneHome.view() as { left?: unknown }).left).toEqual([
    { label: "Vic", error: "Some of its settings didn't reach My Cloud." }, { label: "Vic", error: expect.stringMatching(/file/u) }]);
  expect(await texts(fx.onCloud, vic)).toEqual(["Said on My Cloud.", "Said here since."]);
}, hostTimeout(600_000));

it("a repair whose check never ends doesn't keep the bot away for good either, also while moves are switched off, and while My Cloud is away it only waits", async () => {
  const vic = await cameBack("Vic");
  await leftBehind(vic);
  fx.account.state = { ...fx.account.state, machine: { ...movable(), moves: false } };
  const away = () => { throw new TypeError("fetch failed"); };
  fx.intercept = away;
  await fx.relaunch();
  for (let round = 0; round < 4; round++) await tryNow();
  expect(journal(), said()).toMatchObject({ version: "0.1.1" });
  expect(journal()).not.toHaveProperty("lineTries");
  expect(await livesAt(vic)).toEqual([]);

  fx.intercept = (url) => (new URL(url).pathname === "/api/cloud-send/manifest" ? new Response("{}", { status: 400 }) : null);
  for (let tries = 1; tries < 3; tries++) {
    await tryNow();
    expect(journal(), said()).toMatchObject({ version: "0.1.1", lineTries: tries });
    expect(await livesAt(vic)).toEqual([]);
  }
  await tryNow();
  expect(await livesAt(vic), said()).toEqual(["My Cloud"]);
  expect((fx.oneHome.view() as { left?: unknown }).left).toEqual([{ label: "Vic", error: "Some of it didn't reach My Cloud." }]);
  await expectWhole(vic);
}, hostTimeout(600_000));

it("it is live here once this computer's bots come home, also when an older app brought them", async () => {
  const vic = await cameBack("Vic");
  await leftBehind(vic);
  await fx.call("one-home:keep-set", "cloud", true);
  await until("back");
  // The older app's way home ends without showing the bot here.
  change({ switchBack: undefined, version: "0.1.1", linesAt: undefined });
  await fx.relaunch({ kill: false });
  await fx.oneHome.kick();
  expect(await livesAt(vic), said()).toEqual(["here"]);
  expect((await botOn(fx.local, vic.id))!.hidden).not.toBe(true);
  await says(fx.local, vic, "Home?");
}, hostTimeout(600_000));

/** The last time it came here by way of a server: My Cloud's line names that server, and so does this computer's record. */
async function byWayOfGarage(bot: Bot) {
  const from = (await botOn(fx.onCloud, bot.id))!.movedTo!.team.id;
  await step(fx.onCloud, bot, { state: "repoint", from });
  for (const state of ["place-moving", "place-moved", "place-returning"]) await step(fx.local, bot, { state });
  await step(fx.local, bot, { state: "place-arrived", on: [] });
}
/** The newer app's first start on a computer whose clock is `ms` ahead of My Cloud's, as it was at the move: so My Cloud's
 * answers seem `ms` old to it. */
async function repairWithClock(ms: number) {
  change({ doneAt: (journal() as { doneAt?: number }).doneAt! + ms });
  fx.intercept = (url) => (new URL(url).pathname === "/api/health" ? Response.json({}, { headers: { date: new Date(Date.now() - ms).toUTCString() } }) : null);
  await fx.relaunch();
  await tryNow();
  expect(journal()?.version, said()).toBe("0.1.120");
}

it("on a computer whose clock is behind, it is live on My Cloud all the same", async () => {
  const vic = await cameBack("Vic"), ada = await cameBack("Ada");
  await byWayOfGarage(ada);
  await leftBehind(vic, ada);
  await repairWithClock(-3_600_000);
  for (const bot of [vic, ada]) await expectWhole(bot);
}, hostTimeout(600_000));

it("on a computer whose clock is ahead, a bot that went on to a server since is not made live on My Cloud", async () => {
  const ada = await cameBack("Ada");
  await byWayOfGarage(ada);
  await leftBehind(ada);
  // My Cloud's answers say their time in whole seconds; no person moves a bot on this soon after a move.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  for (const state of ["place-returning", "place-arrived", "place-moving", "place-moved"]) await step(fx.onCloud, ada, { state, ...(state === "place-arrived" ? { on: [] } : {}) });
  await repairWithClock(3_600_000);
  expect((await botOn(fx.onCloud, ada.id))!.movedTo, "Ada lives on the server").toMatchObject({ state: "moved", team: garage });
}, hostTimeout(600_000));

it("a computer opened by hand keeps its bots: a line My Cloud still holds is not made live there", async () => {
  const vic = await cameBack("Vic");
  await leftBehind(vic);
  fx.intercept = (_url, init) => (init.method === "POST" && String(init.body).includes('"arrived"') ? new Response("{}", { status: 503 }) : null);
  await fx.relaunch();
  await tryNow();
  expect(journal()?.lines, "held, and its arrival refused").toHaveLength(1);
  fx.intercept = null;
  expect((await fx.local("DELETE", "/api/move/freeze")).status).toBe(200);
  expect(await livesAt(vic)).toEqual(["here"]);
  await tryNow();
  expect(await livesAt(vic), said()).toEqual(["here"]);
}, hostTimeout(600_000));

it("wherever the app is killed in the repair, no bot is live in two places, and each arrives whole", async () => {
  const vic = await cameBack("Vic"), ada = await cameBack("Ada");
  await leftBehind(vic, ada);
  await fx.relaunch();
  const at = new Set<string>();
  let killed = false;
  const dead = () => { throw new Error("the app was killed"); };
  const once = (point: string) => { if (at.has(point)) return false; at.add(point); return true; };
  fx.beforeJournalWrite = (value) => { if (killed) dead(); if (once(`journal ${(value?.lines ?? []).length} ${value?.linesAt} ${value?.version}`)) { killed = true; dead(); } };
  fx.intercept = (url, init) => {
    if (killed) dead();
    const { pathname } = new URL(url), state = /"state":"([\w-]+)"/u.exec(typeof init.body === "string" ? init.body : "")?.[1];
    if ((init.method ?? "GET") === "GET" || !pathname.startsWith("/api/bot")) return null;
    if (once(`before ${init.method} ${pathname} ${state}`)) { killed = true; dead(); }
    // The request lands, and the app is gone before its answer is used.
    if (once(`after ${init.method} ${pathname} ${state}`)) queueMicrotask(() => { killed = true; });
    return null;
  };
  for (let round = 0; round < 60 && journal()?.version !== "0.1.120"; round++) {
    if (killed) { await fx.relaunch(); killed = false; }
    change({ retryAt: undefined });
    await fx.oneHome.kick();
    for (const bot of [vic, ada]) expect((await livesAt(bot)).length, `${bot.name}: ${[...at].at(-1)}`).toBeLessThanOrEqual(1);
  }
  fx.beforeJournalWrite = null;
  fx.intercept = null;
  expect(journal()?.version, said()).toBe("0.1.120");
  expect(at.size, [...at].join(", ")).toBeGreaterThan(15);
  for (const bot of [vic, ada]) await expectWhole(bot);
  expect(readdirSync(file("cloud", vic, "")).filter((name) => name.startsWith("notes"))).toEqual(["notes.md"]);
}, hostTimeout(900_000));
