// One bot moved to and from another computer of the person's own, end to end and by the real engine: this computer's
// server, a computer at home whose own desktop app runs it, and My Cloud (scripts/testing/cloud-send-fixture.ts), with
// main's own wiring for the move (scripts/testing/place-move-main.ts). The computer at home is switched off and on, and
// this app is killed, at each point of a move that could leave two live bots or none. Disposable homes; no network.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ownPlaceKey } from "../electron/own-places.mjs";
import { launchCloudSendFixture, type AddedServer, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { placeMoveMain, type PlaceMoveMain } from "../scripts/testing/place-move-main.ts";
import { failedTurns } from "./testing/failed-turns.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Bot = { id: string; threadId: string; name: string; hidden?: boolean; movedTo?: { state: string; team: { id: string; name: string }; back?: boolean } };

let fx: CloudSendFixture;
let home: AddedServer;
let homeKey = "", laptopEnv = "", clockFile = "";
let main: PlaceMoveMain;
const down = new Set<string>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const described = async (base: string) => (await (await fetch(`${base}/.well-known/openmausbot/environment`)).json()) as { environmentId: string; capabilities: { botMove?: number } };
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const rows = async (side: Side, threadId: string) => ((await side("GET", `/api/threads/${threadId}/messages?limit=500`)).body?.messages ?? []) as Array<{ id: string; role: string; text?: string }>;
const said = async (side: Side, threadId: string) => (await rows(side, threadId)).map((row) => row.text).join("\n");
const idle = async (side: Side) => (await side("GET", "/api/bots")).body.bots.every((entry: { activity?: string; busy?: boolean }) => entry.activity !== "working" && !entry.busy);
async function turn(side: Side, bot: Bot, text: string) {
  const before = (await rows(side, bot.threadId)).length;
  expect((await side("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(async () => await idle(side) && (await rows(side, bot.threadId)).length >= before + 2, { timeout: 60_000, interval: 100 }).toBe(true);
  expect(failedTurns((await rows(side, bot.threadId)).slice(before))).toEqual([]);
}
const sides = (): Array<[string, Side]> => [["laptop", fx.local], ["home", home.own!], ["cloud", fx.onCloud]];
/** Where the bot is live; a place that is switched off has no live bot anyone could write to. */
async function where(botId: string) {
  const found = await Promise.all(sides().map(async ([name, side]) => {
    const bot = await botOn(side, botId).catch(() => undefined);
    return bot && !bot.movedTo && !bot.hidden ? name : "";
  }));
  return found.filter(Boolean).join("+") || "none";
}
/** Where the bot is live, sampled the whole time `work` runs: never in two places. */
async function oneLive<T>(botId: string, work: () => Promise<T>): Promise<T> {
  const seen = new Set<string>();
  let on = true;
  const loop = (async () => { while (on) { seen.add(await where(botId)); await sleep(25); } })();
  try { return await work(); } finally { on = false; await loop; expect([...seen].filter((at) => at.includes("+")), "never live in two places").toEqual([]); }
}
const state = (botId: string) => main.view(botId)?.state ?? "gone";
const settled = (botId: string, states: string[]) => expect.poll(() => state(botId), { timeout: 120_000, interval: 50 }).toSatisfy((now: string) => states.includes(now));
async function finished(bot: Bot) {
  await settled(bot.id, ["done", "failed", "refused"]);
  expect(main.view(bot.id), main.logs().slice(-3000)).toMatchObject({ state: "done" });
  await main.page("place-move:seen", bot.id);
}
async function moveTo(bot: Bot, key: string) {
  expect(await main.page("place-move:start", bot.id, key)).toEqual({ started: true });
  await finished(bot);
}
async function made(name: string) {
  const bot = (await fx.local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  await turn(fx.local, bot, `Hello ${name}.`);
  mkdirSync(join(fx.desktopDataDir, "workspaces", bot.id), { recursive: true });
  writeFileSync(join(fx.desktopDataDir, "workspaces", bot.id, "notes.md"), `${name}'s notes.`);
  return bot;
}
const open = async () => { main = placeMoveMain(fx, { servers: [home], environmentId: laptopEnv, down }); await main.placesKnown(); };

/** Kills this app the moment its journal is about to say the bot reached `at`, and opens it again. */
async function killedAt(bot: Bot, at: (move: any) => boolean, during?: () => Promise<void>) {
  let dead = false;
  main.beforeJournalWrite = (value) => {
    const move = (value?.moves ?? []).find((entry: any) => entry.bot.id === bot.id);
    if (dead || (move && at(move))) { dead = true; throw new Error("killed"); }
  };
  return {
    async over() {
      await expect.poll(() => dead, { timeout: 120_000, interval: 25 }).toBe(true);
      main.close();
      await during?.();
      await open();
      void main.moves.kick();
    },
  };
}

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-home-${Date.now()}`, env: { OMB_ENVIRONMENT_LABEL: "Work laptop" } });
  clockFile = join(fx.root, "home-clock-ahead");
  writeFileSync(clockFile, "0");
  home = await fx.addServer("Mac mini", { computer: true, clock: clockFile });
  laptopEnv = (await described(fx.desktopBase)).environmentId;
  homeKey = ownPlaceKey((await described(home.base)).environmentId);
  await open();
}, hostTimeout(240_000));
afterAll(async () => { main?.close(); await fx?.close(); });
afterEach((context) => { down.clear(); if (context.task.result?.state === "fail") console.log(main.logs().slice(-4000), fx.logs().slice(-4000)); });

it("a computer at home is one of the places, and says it takes part in a move", async () => {
  expect((await described(home.base)).capabilities.botMove).toBe(2);
  expect(await main.page("place-move:state")).toMatchObject({ places: [{ key: homeKey, kind: "home-computer", name: "Mac mini", state: "ready" }], sources: [{ key: homeKey }, { key: "cloud", kind: "my-cloud" }] });
}, hostTimeout(30_000));

it("this computer to the computer at home, on to My Cloud, and back here: live in exactly one place, with everything it did on the way", async () => {
  const bot = await made("Rover");
  await oneLive(bot.id, () => moveTo(bot, homeKey));
  expect(await where(bot.id)).toBe("home");
  expect(readFileSync(join(home.dataDir, "workspaces", bot.id, "notes.md"), "utf8")).toBe("Rover's notes.");
  expect(await botOn(fx.local, bot.id)).toMatchObject({ hidden: true, movedTo: { state: "moved", team: { id: `place-${homeKey}`, name: "Mac mini" } } });
  await turn(home.own!, bot, "Written on the Mac mini.");
  writeFileSync(join(home.dataDir, "workspaces", bot.id, "notes.md"), "Gone on with on the Mac mini.");

  await oneLive(bot.id, () => moveTo(bot, "cloud"));
  expect(await where(bot.id)).toBe("cloud");
  expect(await said(fx.onCloud, bot.threadId)).toContain("Written on the Mac mini.");
  await turn(fx.onCloud, bot, "Written on My Cloud.");
  const folder = (side: string) => join(side, "workspaces", bot.id), notes = (side: string) => readdirSync(folder(side)).filter((name) => name.startsWith("notes")).map((name) => [name, readFileSync(join(folder(side), name), "utf8")]);
  writeFileSync(join(folder(join(fx.root, "cloud", ".openmausbot")), "notes.md"), "Gone on with on My Cloud.");

  await oneLive(bot.id, () => moveTo(bot, "computer"));
  expect(notes(fx.desktopDataDir), "nobody touched the one here since Rover left, two places ago").toEqual([["notes.md", "Gone on with on My Cloud."]]);
  expect(await where(bot.id)).toBe("laptop");
  const here = await said(fx.local, bot.threadId);
  expect(here).toContain("Written on the Mac mini.");
  expect(here).toContain("Written on My Cloud.");

  // Straight home and straight back.
  await oneLive(bot.id, () => moveTo(bot, homeKey));
  expect(await where(bot.id)).toBe("home");
  await turn(home.own!, bot, "A second visit.");
  await oneLive(bot.id, () => moveTo(bot, "computer"));
  expect(await where(bot.id)).toBe("laptop");
  expect(await said(fx.local, bot.threadId)).toContain("A second visit.");
  expect([notes(home.dataDir), notes(fx.desktopDataDir)]).toEqual([[["notes.md", "Gone on with on My Cloud."]], [["notes.md", "Gone on with on My Cloud."]]]);
}, hostTimeout(600_000));

it("this app is killed at each step, there and back: the move goes on and ends with one live bot", async () => {
  const steps: Array<[string, (move: any) => boolean]> = [
    ["freeze", (move) => move.phase === "freeze"], ["final", (move) => move.phase === "final"], ["check", (move) => move.phase === "check"],
    ["switch", (move) => move.phase === "switch" && !move.teamDone], ["switched on one side", (move) => move.teamDone === true], ["done", (move) => move.phase === "done"],
  ];
  const bot = await made("Phoenix");
  for (const [i, [name, at]] of steps.entries()) {
    const key = i % 2 === 0 ? homeKey : "computer";
    await oneLive(bot.id, async () => {
      const kill = await killedAt(bot, at);
      await main.page("place-move:start", bot.id, key);
      await kill.over();
      await finished(bot);
    });
    expect(await where(bot.id), `killed at ${name}`).toBe(i % 2 === 0 ? "home" : "laptop");
  }
}, hostTimeout(600_000));

it("the computer at home is switched off before it has the bot: the bot stays paused here, and working here again once cancelled", async () => {
  const bot = await made("Stayer");
  main.beforeJournalWrite = (value) => { if ((value?.moves ?? []).some((move: any) => move.bot.id === bot.id && move.phase === "check")) down.add(home.base); };
  await oneLive(bot.id, async () => {
    await main.page("place-move:start", bot.id, homeKey);
    await expect.poll(() => ["failed", "waiting"].includes(state(bot.id)), { timeout: 120_000, interval: 50 }).toBe(true);
    main.beforeJournalWrite = null;
    await expect.poll(() => where(bot.id), { timeout: 60_000 }).toBe("laptop");
    expect((await main.page("place-move:cancel", bot.id)).cancelled).toBe(true);
    down.clear();
    await settled(bot.id, ["gone"]);
  });
  expect(await where(bot.id)).toBe("laptop");
}, hostTimeout(400_000));

it("the computer at home goes off between the two switch steps: nothing is live twice, and it finishes when it is back on", async () => {
  // Going there, it says the bot is live there and then goes off before this computer's line says so.
  const bot = await made("Islander");
  let off: Promise<void> | null = null;
  main.beforeJournalWrite = (value) => { if (!off && (value?.moves ?? []).some((move: any) => move.bot.id === bot.id && move.teamDone === true)) off = home.stop(); };
  await main.page("place-move:start", bot.id, homeKey);
  await expect.poll(() => off !== null && state(bot.id) === "finishing", { timeout: 120_000, interval: 25 }).toBe(true);
  main.beforeJournalWrite = null;
  await off;
  expect(await where(bot.id), "not live here again: it lives there").toBe("none");
  expect(main.view(bot.id)).toMatchObject({ cancel: false });
  await home.start();
  await oneLive(bot.id, () => finished(bot));
  expect(await where(bot.id)).toBe("home");

  // Coming back, it has let go of the bot and goes off: this computer needs nothing more of it.
  off = null;
  main.beforeJournalWrite = (value) => { if (!off && (value?.moves ?? []).some((move: any) => move.bot.id === bot.id && move.teamDone === true)) off = home.stop(); };
  await main.page("place-move:start", bot.id, "computer");
  await settled(bot.id, ["done", "failed", "refused"]);
  main.beforeJournalWrite = null;
  await off;
  expect(main.view(bot.id)).toMatchObject({ state: "done" });
  expect(await where(bot.id)).toBe("laptop");
  await home.start();
  expect(await where(bot.id), "back on, it still says the bot moved").toBe("laptop");
  await main.page("place-move:seen", bot.id);
}, hostTimeout(600_000));

it("this computer sleeps half-way through carrying a bot off the computer at home: the bot goes on working there, and the move carries what it did meanwhile", async () => {
  const bot = await made("Sleeper");
  await moveTo(bot, homeKey);
  const kill = await killedAt(bot, (move) => move.phase === "check", async () => {
    expect(await botOn(home.own!, bot.id)).toMatchObject({ movedTo: { state: "moving", team: { id: "my-cloud" } } });
    writeFileSync(clockFile, String(31 * 60_000));
    await expect.poll(() => where(bot.id), { timeout: 60_000, interval: 100 }).toBe("home");
    await turn(home.own!, bot, "Worked while the laptop slept.");
  });
  await oneLive(bot.id, async () => {
    await main.page("place-move:start", bot.id, "cloud");
    await kill.over();
    await settled(bot.id, ["done", "failed", "refused"]);
    if (state(bot.id) === "failed") { await main.page("place-move:retry"); await settled(bot.id, ["done", "refused"]); }
  });
  expect(main.view(bot.id), main.logs().slice(-3000)).toMatchObject({ state: "done" });
  expect(await where(bot.id)).toBe("cloud");
  expect(await said(fx.onCloud, bot.threadId)).toContain("Worked while the laptop slept.");
  await main.page("place-move:seen", bot.id);
}, hostTimeout(600_000));

it("its own app is moving the same bot to My Cloud: another computer's move neither takes over that hold nor lets go of it", async () => {
  const bot = await made("Contested");
  await moveTo(bot, homeKey);
  expect((await home.own!("POST", `/api/bot-moves/${bot.id}`, { v: 1, state: "moving", team: { id: "my-cloud", name: "My Cloud" } })).status).toBe(200);
  await main.page("place-move:start", bot.id, "cloud");
  await settled(bot.id, ["failed", "refused"]);
  expect((await home.own!("GET", `/api/bot-moves/${bot.id}`)).body).toMatchObject({ holding: true, movedTo: { state: "moving", team: { id: "my-cloud" } } });
  expect((await botOn(fx.onCloud, bot.id))?.movedTo ?? "absent", "nothing is live on My Cloud").not.toBeUndefined();
  await main.page("place-move:cancel", bot.id);
  await settled(bot.id, ["gone"]);
  expect((await home.own!("GET", `/api/bot-moves/${bot.id}`)).body, "a cancelled move leaves that hold").toMatchObject({ holding: true });
  expect((await home.own!("DELETE", `/api/bot-moves/${bot.id}`)).status).toBe(200);
  expect(await where(bot.id)).toBe("home");
}, hostTimeout(400_000));
