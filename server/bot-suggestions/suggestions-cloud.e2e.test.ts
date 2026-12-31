import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { cloudPairingSignature, cloudRequestSignature } from "../cloud-home.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { markLeftBehind } from "../testing/cloud-left-behind.ts";
import { launchRestartableServer, type RestartableServer } from "../testing/restartable-server.ts";

// Suggestions on a real personal Cloud (temporary home, the fake Claude CLI, an Admin address that never answers): when
// it asks to be woken, and that a chat someone else began is never read.
const MINUTE = 60_000;
const HOST = "omb-t-0f1e2d3c4b5a.fly.dev";
const LOOK = "You read a person's recent chats";
const MIDDAY_ZONE = (() => { const offset = 12 - new Date().getUTCHours(); return `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`; })();
const SAID = "I promised Dana the quote after our call.";

const scratch = mkdtempSync(join(tmpdir(), "omb-suggestions-cloud-"));
const routes = join(scratch, "routes.json");
const textLog = join(scratch, "text.jsonl");
const secret = randomBytes(32).toString("base64url");
let server: RestartableServer;
let token = "";

const looks = () => (existsSync(textLog) ? readFileSync(textLog, "utf8").split("\n").filter(Boolean) : []).map((line) => JSON.parse(line).prompt as string).filter((prompt) => prompt.includes(LOOK));

async function request(method: string, path: string, headers: Record<string, string>, body?: string): Promise<any> {
  const response = await fetch(`${server.url}${path}`, { method, body, headers: {
    host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers,
  } });
  const value = await response.json();
  expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
  return value;
}
const api = (method: string, path: string, body?: unknown) =>
  request(method, path, { origin: `https://${HOST}`, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body === undefined ? undefined : JSON.stringify(body));
/** The Admin's own signed requests. */
function admin(method: string, path: string, body = ""): Promise<any> {
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
  const signature = path === "/api/cloud/pairing" ? cloudPairingSignature(secret, timestamp, nonce, body) : cloudRequestSignature(secret, timestamp, nonce, method, path, body);
  return request(method, path, { "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce, "x-omb-cloud-signature": `v1=${signature}` }, body || undefined);
}
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];

async function newBot(name: string): Promise<{ id: string; threadId: string }> {
  return (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).bot;
}
async function say(botId: string, threadId: string, text: string): Promise<void> {
  await api("POST", `/api/bots/${botId}/messages`, { threadId, text });
  await expect.poll(async () => { const lines = await messages(threadId); return lines.some((message) => message.text === text) && lines.at(-1).role; }, { timeout: 30_000 }).toBe("bot");
  await expect.poll(async () => (await api("GET", "/api/bots")).bots.some((one: any) => one.busy), { timeout: 30_000 }).toBe(false);
}
async function chatWith(name: string, text: string): Promise<{ id: string; threadId: string }> {
  const { id, threadId } = await newBot(name);
  await say(id, threadId, text);
  return { id, threadId };
}

beforeAll(async () => {
  writeFileSync(routes, JSON.stringify({
    [LOOK]: JSON.stringify({ find: { kind: "loose-end", reason: "Quote for Dana", quotes: [{ chat: 0, text: SAID }] }, dated: [] }),
    "You are one of a person's bots, and you write one message to": JSON.stringify({ offer: "You promised Dana the quote. Here is the email.", prepared: "Hi Dana, the quote is attached.", summary: "Quote for Dana" }),
  }));
  server = await launchRestartableServer({
    clock: true,
    env: { ...process.env, TZ: MIDDAY_ZONE, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TEXT_LOG: textLog, FAKE_CLAUDE_TEXT_DUMP: join(scratch, "text-dump.json") },
    cloud: {
      OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: "7d2c9e4a-1b3f-4a6e-8c5d-0e9f8a7b6c51", OMB_CLOUD_ADMIN_URL: "https://cloud.invalid",
      OMB_CLOUD_BOOTSTRAP_SECRET: secret, OMB_PUBLIC_URL: `https://${HOST}`,
    },
    configure: (config) => { config.features = { smartSetupChoices: false, suggestions: "normal" }; },
  });
  const { code } = await admin("POST", "/api/cloud/pairing", JSON.stringify({ label: "OpenMausBot app (Cloud)", ttlSeconds: 300 }));
  token = (await api("POST", "/api/auth/pair", { code })).token;
  await api("POST", "/api/presence/active", { source: "desktop", timeZone: MIDDAY_ZONE, language: "en" });
}, 120_000);

afterAll(async () => {
  await server?.close();
  await removeTempDir(scratch);
});

it("asks to be woken for the look, reads the owner's chat and never one that someone else began", async () => {
  const guests = await chatWith("Pantry", "The tangerine code opens the back door.");
  await server.stop();
  markLeftBehind(server.dataDir, { threadIds: [guests.threadId] });
  await server.start();
  expect((await admin("GET", "/api/cloud/power")).nextDueAt).toBeNull();

  // The owner writes in a chat a webhook has posted in: nothing confines it, but it is not only theirs.
  const shop = await newBot("Shop");
  const { webhook, credential } = await api("POST", "/api/webhooks", { name: "Shop updates", prompt: "Post the update.", botId: shop.id, delivery: "post" });
  const posted = await fetch(`${server.hooksUrl}/hooks/${webhook.endpointId}/${encodeURIComponent(credential.secret)}`, {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify({ text: "The kumquat code opens the cellar." }),
  });
  expect(posted.status, await posted.text()).toBeLessThan(300);
  const updates = (await api("GET", "/api/webhooks")).webhooks.find((one: any) => one.id === webhook.id).resultsThreadId as string;
  await expect.poll(async () => (await messages(updates)).length, { timeout: 30_000 }).toBeGreaterThan(0);
  await say(shop.id, updates, "Thanks, I will look at the cellar.");
  expect((await admin("GET", "/api/cloud/power")).nextDueAt).toBeNull();

  const mine = await chatWith("Quotes", SAID);
  const saidAt = (await messages(mine.threadId)).findLast((message) => message.role === "user").at as number;
  expect((await admin("GET", "/api/cloud/power")).nextDueAt).toBe(saidAt + 45 * MINUTE);

  await server.pass(46 * MINUTE);
  await expect.poll(async () => {
    if ((await messages(mine.threadId)).some((message) => message.botSuggestion)) return true;
    await server.pass(MINUTE);
    return false;
  }, { timeout: 30_000, interval: 2_000 }).toBe(true);
  expect(looks()).toHaveLength(1);
  expect(looks()[0]).toContain(`Person: ${SAID}`);
  expect(looks()[0]).not.toMatch(/tangerine|cellar/);
  expect((await messages(guests.threadId)).some((message) => message.botSuggestion)).toBe(false);
}, 120_000);
