// A command sent while the bot works runs as that command once the turn ends. Each case holds the first turn open on a
// gate file, so the send always lands inside a running turn that takes steering.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";
import { request } from "../scripts/mcp-server.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

let session: VerificationServer;
beforeAll(async () => { session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true }); }, hostTimeout(60_000));
afterAll(async () => { await session?.close(); });

const cli = (...args: string[]) => runControlOmb(args, { env: { OPENMAUSBOT_URL: session.info.url } }) as Promise<any>;
const api = (method: string, path: string, body?: unknown) =>
  request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, session.info.url) as Promise<any>;

async function workingBot(name: string) {
  const bot = (await cli("new-bot", "--name", name)).bot;
  const threadId: string = bot.activeTaskId;
  const ready = join(session.info.dataDir, `${name}.ready`), gate = join(session.info.dataDir, `${name}.gate`);
  writeFileSync(join(session.info.dataDir, "room-plan.json"), JSON.stringify({ [bot.id]: { script: [
    { key: "FIRST", match: ["FIRST-JOB"], reply: "First done.", readyFile: ready, gateFile: gate, echoSteered: true },
    { key: "SWARM", match: ["The person used /swarm for this request: TWO-PARTS"], reply: "Press Run.",
      steps: [{ tool: "swarm", arguments: { task: "Two parts", instructions: "Do it.", items: ["One", "Two"] } }] },
    { key: "OTHER", match: [], repeat: true, reply: "Read as ordinary text." },
  ] } }));
  const send = (text: string, extra: Record<string, unknown> = {}) => api("POST", `/api/bots/${bot.id}/messages`, { text, threadId, ...extra });
  const rows = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[];
  await send("FIRST-JOB");
  await expect.poll(() => existsSync(ready), { timeout: hostTimeout(20_000) }).toBe(true);
  const finish = () => writeFileSync(gate, "finish");
  const swarmCard = () => expect.poll(async () => (await rows()).filter((row) => row.kind === "burst").map((row) => row.burst.task),
    { timeout: hostTimeout(20_000) }).toEqual(["Two parts"]);
  /** What the engine was handed for each turn that has ended. */
  const prompts = () => readFileSync(join(session.info.dataDir, "room-plan.json.evidence.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line)).filter((turn) => turn.botId === bot.id).map((turn) => ({ prompt: JSON.stringify(turn.prompt), system: String(turn.system) }));
  return { bot, threadId, send, rows, finish, swarmCard, prompts };
}

it.each(["swarm", "burst"])("runs /%s after the turn it was sent into, instead of steering it as text", async (command) => {
  const { send, rows, finish, swarmCard } = await workingBot(`Sent ${command}`);
  const receipt = await send(`/${command} TWO-PARTS`, { followUp: "steer" });
  expect(receipt.queued).toBe(true);
  expect(receipt.steered).toBeUndefined();
  finish();
  await swarmCard();
  const texts = (await rows()).filter((row) => row.kind === "text").map((row) => row.text);
  expect(texts).toContain("First done.");
  expect(texts.filter((text) => text === `/${command} TWO-PARTS`)).toHaveLength(1);
}, hostTimeout(90_000));

it("still steers an ordinary message into the running turn", async () => {
  const { send, rows, finish } = await workingBot("Ordinary");
  expect((await send("one more thing", { followUp: "steer" })).steered).toBe(true);
  finish();
  await expect.poll(async () => (await rows()).some((row) => row.role === "bot" && row.text === "First done. + steered: one more thing"),
    { timeout: hostTimeout(20_000) }).toBe(true);
}, hostTimeout(90_000));

it("keeps a queued command apart from the messages queued around it", async () => {
  const { send, finish, swarmCard } = await workingBot("Neighbours");
  await send("hello there", { followUp: "queue" });
  await send("/swarm TWO-PARTS", { followUp: "queue" });
  await send("thanks", { followUp: "queue" });
  finish();
  await swarmCard();
}, hostTimeout(90_000));

it("runs a queued command that replies to an earlier message", async () => {
  const { send, rows, finish, swarmCard, prompts } = await workingBot("Reply");
  const first = (await rows()).find((row) => row.text === "FIRST-JOB");
  await send("/swarm TWO-PARTS", { replyToId: first.id, followUp: "queue" });
  finish();
  await swarmCard();
  await expect.poll(() => prompts().length, { timeout: hostTimeout(20_000) }).toBe(2);
  expect(prompts()[1]!.prompt).toContain("quoted excerpt");
}, hostTimeout(90_000));

it("coaches a /setup sent while the bot works, once its own turn starts", async () => {
  const { send, finish, prompts } = await workingBot("Setup");
  expect((await send("/setup sort my inbox", { followUp: "steer" })).queued).toBe(true);
  finish();
  await expect.poll(() => prompts().length, { timeout: hostTimeout(20_000) }).toBe(2);
  expect(prompts()[1]!.prompt).toContain("Set yourself up for this job: sort my inbox");
}, hostTimeout(90_000));

it("keeps a queued command queued when it is asked to join the running turn", async () => {
  const { bot, threadId, send, finish, swarmCard } = await workingBot("Join");
  const { queueId } = await send("/swarm TWO-PARTS", { followUp: "queue" });
  const joined = await api("POST", `/api/bots/${bot.id}/queue/${queueId}/steer`, { threadId });
  expect(joined.queued).toBe(true);
  expect(joined.steered).toBeUndefined();
  finish();
  await swarmCard();
}, hostTimeout(90_000));
