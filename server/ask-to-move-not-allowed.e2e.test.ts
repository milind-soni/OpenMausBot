// The Admin lets this account move neither one bot (`botMoves`) nor everything (`moves`): a bot asked in chat to go to
// My Cloud puts up no card and says why, no page starts such a move, and one that lives on My Cloud still comes back.
// Real servers over scripts/testing/cloud-send-fixture.ts; disposable homes, no network.
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

type Side = CloudSendFixture["local"];
type Bot = { id: string; threadId: string; name: string; hidden?: boolean; busy?: boolean; activity?: string; movedTo?: { state: string } };
type Row = { role: string; card?: { moveAsk?: unknown }; tool?: { name: string; ok?: boolean; output?: string } };

let fx: CloudSendFixture, calls = "";
const botOn = async (side: Side, id: string) => ((await side("GET", "/api/bots")).body.bots as Bot[]).find((bot) => bot.id === id);
const rows = async (bot: Bot) => ((await fx.local("GET", `/api/threads/${bot.threadId}/messages?limit=500`)).body?.messages ?? []) as Row[];
const live = (bot: Bot | undefined) => Boolean(bot && !bot.movedTo && !bot.hidden);
const where = async (id: string) => [live(await botOn(fx.local, id)) && "laptop", live(await botOn(fx.onCloud, id)) && "cloud"].filter(Boolean).join("+");
const allow = (word: { moves?: true; botMoves?: true }) => { fx.account.state = { ...fx.account.state, machine: { status: "ready", origin: fx.cloudBase, ...word } }; };
const REFUSED = "This computer has no My Cloud to keep its bots from.";

async function says(bot: Bot, text: string) {
  const before = (await rows(bot)).length;
  expect((await fx.local("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId, sendId: randomUUID() })).status).toBe(202);
  await expect.poll(async () => { const now = await botOn(fx.local, bot.id); return (await rows(bot)).length > before + 1 && now?.activity !== "working" && !now?.busy; }, { timeout: 60_000, interval: 100 }).toBe(true);
}
async function made(name: string) {
  const bot = (await fx.local("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body.bot as Bot;
  await says(bot, `Hello ${name}.`);
  return bot;
}

beforeAll(async () => {
  calls = join(process.env.TMPDIR ?? "/tmp", `omb-ask-not-allowed-${process.pid}.json`);
  writeFileSync(calls, JSON.stringify({ "PLANE": [{ name: "ask_to_move", server: "agents", input: { to: "my cloud", note: "Finish chapter four." } }] }));
  const engine = `process.env.FAKE_CLAUDE_TOOL_CALLS_FILE = ${JSON.stringify(calls)}; process.env.FAKE_CLAUDE_MARKERS_LATEST = "1";`;
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-not-allowed-${Date.now()}`, env: { OMB_ENVIRONMENT_LABEL: "Work laptop" }, desktopEngine: engine, cloudEngine: engine, ownPlaces: true });
  allow({});
}, hostTimeout(240_000));
afterEach((context) => { if (context.task.result?.state === "fail") console.log(fx.logs().slice(-5000)); });
afterAll(async () => { await fx?.close(); rmSync(calls, { force: true }); });

it("a copy-only account gets no move card or move permission and hears how to copy instead", async () => {
  const bot = await made("Rover");
  await says(bot, "PLANE: I'm getting on a plane, move to my cloud.");
  const said = await rows(bot);
  expect(said.filter((row) => row.card?.moveAsk)).toEqual([]);
  const answer = said.flatMap((row) => row.tool?.name === "ask_to_move" ? [row.tool.output ?? ""] : []).join("\n");
  expect(answer).toContain("No card was shown: you can't move to My Cloud.");
  expect(answer).toContain("Copy my bots to My Cloud");
  expect((await fx.call<{ more?: { cloud?: string | null } }>("place-move:state", "local")).more?.cloud ?? null).toBeNull();
  expect(await fx.call("cloud-send:bot-move-state", "local")).toEqual({ available: false, moving: [] });
  await expect(fx.call("cloud-send:move-bots", "local", [bot.id])).rejects.toThrow(REFUSED);
  expect(() => fx.call("cloud-send:move-everything", "local")).toThrow(REFUSED);
  await fx.oneHome.kick();
  expect([await where(bot.id), existsSync(fx.journalFile), (await fx.local("GET", "/api/move/freeze")).body.frozen]).toEqual(["laptop", false, false]);
}, hostTimeout(200_000));

it("a bot that went to My Cloud while it could comes back once it may not go there any more", async () => {
  const bot = await made("Homer");
  allow({ botMoves: true });
  await fx.call("cloud-send:move-bots", "local", [bot.id]);
  await expect.poll(() => where(bot.id), { timeout: 120_000, interval: 200 }).toBe("cloud");
  await expect.poll(async () => (await fx.call<{ moving: string[] }>("cloud-send:bot-move-state", "local")).moving,
    { timeout: 120_000, interval: 200 }).toEqual([]);
  allow({});
  await fx.oneHome.kick();
  expect(await where(bot.id), "it goes on where it lives").toBe("cloud");
  await fx.call("place-move:start", "local", bot.id, "computer");
  await expect.poll(() => where(bot.id), { timeout: 120_000, interval: 200 }).toBe("laptop");
  await expect(fx.call("cloud-send:move-bots", "local", [bot.id])).rejects.toThrow(REFUSED);
}, hostTimeout(300_000));
