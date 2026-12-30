// Someone with only MausBot asks it to keep going with the computer off, end to end: it offers a My Cloud and moves
// nothing, its card is over once there is one, and what comes over then by itself. This computer's server and a My Cloud
// (scripts/testing/cloud-send-fixture.ts) with main's own wiring between them (electron/one-home-main.mjs). Disposable
// homes; no network.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import type { MoveAskCard } from "../shared/move-ask.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Row = { id: string; role: string; kind?: string; text?: string; tool?: { name: string; output?: string }; card?: { requestId?: string; title: string; options: string[]; moveAsk?: MoveAskCard } };
type Bot = { id: string; threadId: string; name: string; hidden?: boolean; busy?: boolean; activity?: string; defaultBot?: unknown };

const FREE = { status: "connected", account: { id: "acct-fixture", email: "person@example.test" }, entitlement: { plan: "free", status: "inactive" } };
let fx: CloudSendFixture, files = "", bought: CloudSendFixture["account"]["state"], maus: Bot;
const bots = async (side: Side) => (await side("GET", "/api/bots")).body.bots as Bot[];
const rows = async (side: Side, bot = maus) => ((await side("GET", `/api/threads/${bot.threadId}/messages?limit=500`)).body?.messages ?? []) as Row[];
const cards = async (side: Side, bot = maus) => (await rows(side, bot)).filter((row) => row.card?.moveAsk);
const said = async (side: Side, bot = maus) => (await rows(side, bot)).filter((row) => row.tool?.name.endsWith("ask_to_move")).map((row) => String(row.tool!.output));
const phase = () => (existsSync(fx.journalFile) ? (JSON.parse(readFileSync(fx.journalFile, "utf8")) as { phase: string } | null)?.phase ?? null : null);
/** The person writes, and MausBot is done answering: what its tool told it. */
async function ask(text: string, bot = maus): Promise<string> {
  const before = (await said(fx.local, bot)).length;
  expect((await fx.local("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId, sendId: randomUUID() })).status).toBe(202);
  await expect.poll(async () => (await said(fx.local, bot)).length, { timeout: 60_000, interval: 100, message: "the tool's answer" }).toBe(before + 1);
  await expect.poll(async () => (await bots(fx.local)).every((one) => one.activity !== "working" && !one.busy), { timeout: 60_000, interval: 100 }).toBe(true);
  return (await said(fx.local, bot)).at(-1)!;
}

beforeAll(async () => {
  files = join(process.env.TMPDIR ?? "/tmp", `omb-cloud-offer-${process.pid}-calls.json`);
  writeFileSync(files, JSON.stringify({ PLANE: [{ name: "ask_to_move", server: "agents", input: {} }] }));
  const engine = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = ${JSON.stringify(files)}; process.env.FAKE_CLAUDE_MARKERS_LATEST = "1";`;
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-offer-${Date.now()}`, env: { OMB_ENVIRONMENT_LABEL: "Work laptop" }, desktopEngine: engine, cloudEngine: engine, ownPlaces: true });
  bought = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, moves: true } };
  fx.account.state = FREE as never;
  maus = (await bots(fx.local)).find((bot) => bot.defaultBot)!;
  expect((await fx.local("PATCH", `/api/bots/${maus.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
}, hostTimeout(240_000));
afterAll(async () => { if (fx) fx.interceptLocal = null; await fx?.close(); rmSync(files, { force: true }); });

it("a MausBot the person was introduced to and never wrote to is no reason to offer a copy; another bot of theirs is", async () => {
  // What finishing the first run, or closing the welcome card, leaves on it.
  expect((await fx.local("PATCH", `/api/bots/${maus.id}`, { welcomed: true })).status).toBe(200);
  const listed = async () => ((await fx.local("GET", "/api/cloud-send?move=1")).body.items as Array<{ kind: string; id: string; unspoken?: true }>).filter((item) => item.kind === "bot").map((item) => [item.id, item.unspoken]);
  expect(await listed()).toEqual([[maus.id, true]]);
  fx.account.state = { ...bought, machine: { ...bought.machine!, moves: false } };
  await fx.copy.look();
  expect(fx.copy.view()).toBeNull();
  const other = (await fx.local("POST", "/api/bots", { name: "Ember" })).body.bot as Bot;
  expect((await fx.local("PATCH", `/api/bots/${other.id}`, { soul: "Be brief." })).status).toBe(200);
  expect(await listed()).toEqual(expect.arrayContaining([[maus.id, true], [other.id, undefined]]));
  await fx.copy.look();
  expect(fx.copy.view()).toEqual({ phase: "offer" });
  expect((await fx.local("DELETE", `/api/bots/${other.id}`)).status).toBe(200);
  await fx.copy.look();
  expect(fx.copy.view()).toBeNull();
  fx.account.state = FREE as never;
}, hostTimeout(60_000));

it("someone who has a My Cloud, and keeps this computer's bots here, gets no card: MausBot names the one there", async () => {
  fx.account.state = bought;
  await fx.call("one-home:keep-set", "local", true);
  const words = await ask("PLANE: I'm getting on a plane, keep going without my laptop.");
  expect(words).toContain("No card was shown");
  expect(words).toContain("My Cloud has a MausBot of its own");
  expect(await cards(fx.local)).toEqual([]);
  // Before they had one, for the next test: nothing moves in between.
  fx.account.state = { ...bought, machine: { ...bought.machine!, moves: false } };
  await fx.call("one-home:keep-set", "local", false);
  fx.account.state = FREE as never;
  expect(phase()).toBeNull();
}, hostTimeout(180_000));

it("where the My Cloud they got takes no move of these bots, the offers are over, a copy is offered even to someone with MausBot alone, and a bot names it", async () => {
  expect(await ask("PLANE: I'm off, keep going without my laptop.")).toContain("they can copy you there with your chats and memory");
  const nova = (await fx.local("POST", "/api/bots", { name: "Nova" })).body.bot as Bot;
  expect((await fx.local("PATCH", `/api/bots/${nova.id}`, { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
  writeFileSync(files, JSON.stringify({ PLANE: [{ name: "ask_to_move", server: "agents", input: { note: "Finish the list", to: "my cloud" } }] }));
  expect(await ask("PLANE: move to My Cloud, I'm getting on a plane.", nova)).toContain("It moves nothing");
  const offers = async () => [...await cards(fx.local), ...await cards(fx.local, nova)].map((row) => [row.card!.title, row.card!.moveAsk!.state]);
  expect(await offers()).toEqual([["MausBot works only while your computer is on", "asking"], ["Nova works only while your computer is on", "asking"]]);

  fx.account.state = { ...bought, machine: { ...bought.machine!, moves: false } };
  await fx.oneHome.kick();
  await expect.poll(offers, { timeout: 30_000, interval: 200 }).toEqual([["No longer needed", "ended"], ["No longer needed", "ended"]]);
  const again = await ask("PLANE: move to My Cloud now, please.", nova);
  expect(again).toContain("you can't move to My Cloud");
  expect(again).toContain("Settings → Import & export → Copy to My Cloud, then Copy my bots to My Cloud");
  expect(await cards(fx.local, nova), "no second card").toHaveLength(1);

  expect((await fx.local("DELETE", `/api/bots/${nova.id}`)).status).toBe(200);
  writeFileSync(files, JSON.stringify({ PLANE: [{ name: "ask_to_move", server: "agents", input: {} }] }));
  await fx.copy.look();
  expect(fx.copy.view(), "MausBot is all there is").toEqual({ phase: "offer" });
  expect(await ask("PLANE: keep going while my laptop is closed.")).toContain("Copy my bots to My Cloud");
  fx.account.state = FREE as never;
  expect(phase()).toBeNull();
}, hostTimeout(240_000));

it("MausBot offers a My Cloud and moves nothing; the card is over once there is one, and MausBot comes over by itself with everything", async () => {
  expect(await ask("PLANE: I'm getting on a plane, keep going without my laptop.")).toContain("It moves nothing");
  const card = (await cards(fx.local)).at(-1);
  expect(card!.card).toMatchObject({ options: ["Cancel"], moveAsk: { state: "asking", offer: true, stays: true } });
  // Looked at again with nothing changed, it still asks, and names no place a phone could confirm.
  await fx.oneHome.kick();
  expect((await cards(fx.local)).at(-1)!.card!.moveAsk).toEqual({ state: "asking", note: "", offer: true, stays: true });
  expect((await fx.local("POST", `/api/threads/${maus.threadId}/respond`, { requestId: card!.card!.requestId, behavior: "allow" })).status).toBe(403);
  expect(phase()).toBeNull();

  const there = (await bots(fx.onCloud)).find((bot) => bot.defaultBot)!;
  expect(there.id).not.toBe(maus.id);
  // Rows go over once: a card this app couldn't close first is closed as it arrives.
  fx.interceptLocal = (route) => (route.startsWith("/api/move-asks") ? Response.json({ error: "not now" }, { status: 503 }) : null);
  fx.account.state = bought;
  for (let round = 0; round < 240 && phase() !== "done"; round++) { await fx.oneHome.kick(); if (phase() !== "done") await new Promise((resolve) => setTimeout(resolve, 500)); }
  expect(phase(), fx.logs().slice(-3000)).toBe("done");
  const arrived = await bots(fx.onCloud);
  expect(arrived.filter((bot) => bot.defaultBot).map((bot) => bot.id), "the MausBot nobody used there makes way").toEqual([maus.id]);
  expect((await rows(fx.onCloud)).some((row) => row.role === "user" && row.text?.startsWith("PLANE")), "with its chat").toBe(true);
  expect((await cards(fx.onCloud)).map((row) => row.card!.moveAsk!.state), "and no card still asking").toEqual(["ended", "ended"]);
}, hostTimeout(400_000));
