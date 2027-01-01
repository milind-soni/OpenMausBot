// Messages queued behind a turn the Claude credit refuses each end with an outcome the person sees, and a credit the plan
// no longer includes is never listed as one that works. A Cloud home
// (scripts/testing/cloud-send-fixture.ts) and a stub for the Admin's credit relay. Disposable homes; no network.
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { CLOUD_CREDIT_INSTANCE } from "./cloud-credit-provider.ts";
import type { Message } from "./store.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

/** Refuses the calls the relay holds, one entry each; null answers. */
let held: Array<(refusal: unknown) => void> = [];
const ANSWER = { id: "c", object: "chat.completion", model: "claude-sonnet-5", choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
let relay: Server;
let fx: CloudSendFixture;

beforeEach(async () => {
  held = [];
  relay = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const send = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
      if (req.method === "GET") send(200, { object: "list", data: [{ object: "model", id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }] });
      else held.push((error) => error ? send(402, { error }) : send(200, ANSWER));
    });
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-credit-${randomBytes(8).toString("hex")}`, cloudSignedIn: false, cloudEnv: {
    OMB_CLOUD_AI_URL: `http://127.0.0.1:${(relay.address() as AddressInfo).port}/v1`, OMB_CLOUD_AI_TOKEN: `omb_ai_${randomBytes(32).toString("base64url")}`,
  } });
}, hostTimeout(90_000));
afterEach(async () => {
  await fx?.close();
  relay.closeAllConnections();
  await new Promise<void>((resolve) => relay.close(() => resolve()));
});

type Bot = { id: string; threadId: string; busy?: boolean; messages: Message[] };
const soon = { timeout: hostTimeout(15_000), interval: 100 };
const listed = async () => ((await fx.onCloud("GET", "/api/instances?fresh=1")).body.instances as Array<{ instanceId: string; trialCredit?: string; creditReturns?: boolean; snapshot: { state: string; reason?: string } }>)
  .find((one) => one.instanceId === CLOUD_CREDIT_INSTANCE);

it("a plan with no credit after its first month is listed as ended, also after a restart, until a message is answered", async () => {
  const message = "Your Pro plan has no Claude credit after its first month. To keep your bots working, connect your own Claude or ChatGPT account, or an API key, on your Cloud.";
  const ended = { trialCredit: "ended", creditReturns: true, snapshot: { state: "unavailable", reason: message } };
  await expect.poll(listed, soon).toMatchObject({ trialCredit: "active", snapshot: { state: "available" } });
  const bot = (await fx.onCloud("POST", "/api/bots", { name: "Ada", modelSelection: { instanceId: CLOUD_CREDIT_INSTANCE, model: "claude-sonnet-5" } })).body.bot as Bot;
  const say = (text: string) => fx.onCloud("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId });
  await say("first");
  await expect.poll(() => held.length, soon).toBe(1);
  held[0]!({ code: "plan_credit_unavailable", message });
  await expect.poll(listed, soon).toMatchObject(ended);

  // The minute in which no turn is tried is not kept, so this is also the list after that minute.
  await fx.relaunch({ kill: true, cloud: {} });
  await expect.poll(listed, soon).toMatchObject(ended);

  await say("second");
  // The Chief may ask too, about the failure it was told of.
  await expect.poll(() => held.length, soon).toBeGreaterThan(1);
  for (const call of held.slice(1)) call(null);
  await expect.poll(listed, soon).toMatchObject({ trialCredit: "active", snapshot: { state: "available" } });
  expect(await listed()).not.toHaveProperty("creditReturns");
}, hostTimeout(90_000));

it.each([
  ["a plan's credit", { code: "plan_credit_used_up", message: "Your $20 of Claude credit for this month is used up. It renews on 21 Jan." }],
  ["a trial's credit", { code: "trial_credit_used_up", message: "Your $5 of Claude credit is used up." }],
])("messages queued behind a turn that finds %s empty run next and get their own failure row", async (_whose, refusal) => {
  await expect.poll(async () => (await listed())?.snapshot.state, soon).toBe("available");
  const bot = (await fx.onCloud("POST", "/api/bots", { name: "Ada", modelSelection: { instanceId: CLOUD_CREDIT_INSTANCE, model: "claude-sonnet-5" } })).body.bot as Bot;
  const say = async (text: string) => (await fx.onCloud("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId, followUp: "queue" })).body;
  /** The person's words and each credit refusal, in the order the chat shows them, once the bot has stopped. */
  const chat = async () => {
    const now = ((await fx.onCloud("GET", "/api/bots?messages=80")).body.bots as Bot[]).find((one) => one.id === bot.id)!;
    return now.busy ? "busy" : now.messages.flatMap((row) => row.role === "user" ? [row.text] : row.tool?.trialCredit ? ["refused"] : []);
  };

  await say("first");
  await expect.poll(() => held.length, soon).toBe(1);
  expect(await say("second")).toMatchObject({ queued: true });
  expect(await say("third")).toMatchObject({ queued: true });
  held[0]!(refusal);
  await expect.poll(chat, soon).toEqual(["first", "refused", "second", "third", "refused"]);

  // The Cloud now refuses a turn itself, without a call to the relay.
  await say("fourth");
  await say("fifth");
  await expect.poll(chat, soon).toEqual(["first", "refused", "second", "third", "refused", "fourth", "refused", "fifth", "refused"]);
  expect(held).toHaveLength(1);
}, hostTimeout(60_000));
