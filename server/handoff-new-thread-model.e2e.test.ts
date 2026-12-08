import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";

const KEY = "handoff-new-thread-model";
const sonnet = { instanceId: "claude", model: "claude-sonnet-5" };
const opus = { instanceId: "claude", model: "claude-opus-5", effort: "high" as const };
let session: VerificationServer;

beforeAll(async () => {
  session = await launchVerificationServer({ ...process.env, OMB_TEST_INTERNAL_CAPABILITY_KEY: KEY });
}, 60_000);
afterAll(async () => { await session?.close(); });

async function api(method: string, path: string, body?: unknown, token?: string) {
  const response = await fetch(session.info.url + path, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : { origin: session.info.url }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: await response.json() as any };
}

async function ok(method: string, path: string, body?: unknown, token?: string) {
  const result = await api(method, path, body, token);
  expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(300);
  return result.body;
}

async function newBot(name: string) {
  const { bot } = await runControlOmb(["new-bot", "--name", name, "--url", session.info.url]) as { bot: { id: string; threadId: string } };
  await ok("PATCH", `/api/bots/${bot.id}/tasks/${(await profile(bot.id)).threadId}`, { modelSelection: sonnet, updateBotDefault: true });
  return bot.id;
}

const profile = async (botId: string) => (await ok("GET", "/api/bots")).bots.find((bot: any) => bot.id === botId);
const task = async (botId: string, threadId: string) => (await profile(botId)).tasks.find((row: any) => row.threadId === threadId);
const mint = async (botId: string, threadId: string) => {
  const response = await fetch(session.info.url + "/api/testing/internal-capability", {
    method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": KEY },
    body: JSON.stringify({ botId, threadId, kind: "agents" }), signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json() as any;
  expect(response.status, JSON.stringify(body)).toBe(201);
  return body.token as string;
};

it("opens a coordinate_bots thread \"new\" on the same model a person-opened new thread uses", async () => {
  const chief = await newBot("Dispatch chief");
  const helper = await newBot("Dispatch helper");
  const main = (await profile(helper)).threadId as string;
  await ok("PATCH", `/api/bots/${helper}/tasks/${main}`, { modelSelection: opus });
  expect(await profile(helper)).toMatchObject({ modelSelection: sonnet, newThreadModel: opus });
  expect(await task(helper, await ok("POST", `/api/bots/${helper}/tasks`, { title: "By hand", select: false }).then((body) => body.task.threadId as string)))
    .toMatchObject({ modelSelection: opus, followsBotModel: false });

  const sent = await ok("POST", "/api/internal/coordinate-bots", {
    botIds: [helper], message: "Check the export on the model this bot's new threads use.", thread: "new", reply: "none",
  }, await mint(chief, (await profile(chief)).threadId));
  expect(sent.receipts).toHaveLength(1);
  const handed = sent.receipts[0].threadId as string;
  expect(await task(helper, handed)).toMatchObject({ modelSelection: opus, followsBotModel: false });
  expect(await profile(helper)).toMatchObject({ modelSelection: sonnet, newThreadModel: opus });
}, 60_000);

it("keeps a hand-off on the bot's model when the latest pick cannot run, and a report-back thread on the conversation it was opened from", async () => {
  const chief = await newBot("Fallback chief");
  const helper = await newBot("Fallback helper");
  const main = (await profile(helper)).threadId as string;
  const side = (await ok("POST", `/api/bots/${helper}/tasks`, { title: "Side", select: false })).task.threadId as string;
  await ok("PATCH", `/api/bots/${helper}/tasks/${side}`, { modelSelection: opus });
  expect(await profile(helper)).toMatchObject({ modelSelection: sonnet, newThreadModel: opus });
  expect(await task(helper, main)).toMatchObject({ modelSelection: sonnet, followsBotModel: true });

  const reported = await ok("POST", "/api/internal/threads", {
    title: "Report back", message: "Summarise the side thread from this conversation's model.", reportBack: true,
  }, await mint(helper, main));
  expect(await task(helper, reported.threadId)).toMatchObject({ modelSelection: sonnet, followsBotModel: true });

  const gone = { instanceId: "no-such-engine", model: "old-model" };
  await ok("PATCH", `/api/bots/${helper}/tasks/${side}`, { modelSelection: gone, resetApprovalToAsk: true });
  expect((await profile(helper)).newThreadModel).toEqual(gone);
  const sent = await ok("POST", "/api/internal/coordinate-bots", {
    botIds: [helper], message: "This pick cannot run, so use the bot's model.", thread: "new", reply: "none",
  }, await mint(chief, (await profile(chief)).threadId));
  expect(await task(helper, sent.receipts[0].threadId)).toMatchObject({ modelSelection: sonnet, followsBotModel: true });
}, 60_000);
