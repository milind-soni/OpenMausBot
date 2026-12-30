// Move everything, with bots among them that lived on My Cloud before and came back: each left a line there that says it
// lives on this computer. Main's own wiring (scripts/testing/cloud-send-fixture.ts); no network.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cameBackHelpers, type Bot, type Side } from "../scripts/testing/came-back.ts";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

let fx: CloudSendFixture;
const movable = () => ({ status: "ready", origin: fx.cloudBase, moves: true });
// A fresh pair of homes for each test: a move of everything is one-way.
beforeEach(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-came-back-${randomBytes(8).toString("hex")}`, env: { OMB_ENVIRONMENT_LABEL: "MacBook Air" } });
  fx.account.state = { ...fx.account.state, machine: movable() };
}, hostTimeout(90_000));
afterEach(async () => { await fx?.close(); });

const { botOn, journal, texts, says, cameBack, said, until, frozen, livesAt, expectWhole, routine, switches, file } = cameBackHelpers(() => fx);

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
  // A file changed on My Cloud, and here once it was back: the newest takes its place there, never a name beside it.
  expect(readFileSync(file("cloud", vic, "plan.md"), "utf8")).toBe("newest plan, from here\n");
  expect(readdirSync(file("cloud", vic, "")).filter((name) => name.startsWith("plan"))).toEqual(["plan.md"]);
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

it("after a move of everything stopped, Copy my bots shows the bot on My Cloud as a copy of any bot, with its automations off there, and leaves the line of one that doesn't live here", async () => {
  const vic = await cameBack("Vic"), ada = await cameBack("Ada");
  await routine(vic, "Vic's morning");
  let held = 0;
  fx.intercept = (url) => { held = Math.max(held, journal()?.lines?.length ?? 0); return held && new URL(url).pathname.startsWith("/api/cloud-send") ? new Response("{}", { status: 503 }) : null; };
  await fx.call("cloud-send:move-everything", "local");
  await expect.poll(async () => { await fx.oneHome.kick(); return held; }, { timeout: 200_000, interval: 300 }).toBe(2);
  await fx.call("one-home:keep-set", "local", true);
  fx.intercept = null;
  await expect.poll(async () => { await fx.oneHome.kick(); return journal(); }, { timeout: 60_000, interval: 300 }).toBeNull();
  for (const bot of [vic, ada]) expect(await botOn(fx.onCloud, bot.id), "a line again").toMatchObject({ hidden: true, movedTo: { state: "moved" } });
  // Ada went on to a server of the person's own since, and My Cloud's line has not heard of it.
  const garage = { id: "place-s0123abcd", name: "Garage server" };
  for (const state of ["place-moving", "place-moved"]) expect((await fx.local("POST", `/api/bot-moves/${ada.id}`, { v: 1, team: garage, state })).status).toBe(200);
  const line = (await botOn(fx.onCloud, ada.id))!.movedTo;

  await fx.call("cloud-copy:start", "local");
  await expect.poll(() => fx.copy.state().running, { timeout: 240_000, interval: 250 }).toBe(false);
  expect(fx.copy.view(), said()).toMatchObject({ phase: "done" });
  expect(await livesAt(vic), "here, and its copy there").toEqual(["here", "My Cloud"]);
  expect((await botOn(fx.onCloud, vic.id))!.hidden === true).toBe(false);
  expect(await texts(fx.onCloud, vic)).toEqual(["Said on My Cloud.", "Said here since."]);
  expect([await switches(fx.local), await switches(fx.onCloud)]).toEqual([[["Vic's morning", true]], [["Vic's morning", false]]]);
  await says(fx.onCloud, vic, "Are you a copy?");
  expect(await livesAt(ada), "Ada lives on that server alone").toEqual([]);
  expect((await botOn(fx.onCloud, ada.id))!.movedTo).toEqual(line);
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
