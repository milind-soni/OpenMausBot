// A file a connected app fetches, on the managed service at Full access: the server saves it into the conversation's
// folder and the bot gets its path, never the link (server/app-file-save.ts). A loopback stand-in for the service
// stages the file, as Composio does, behind a link with a signature that must turn up nowhere.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { startFakeConnectedApps, type FakeConnectedApps } from "./testing/fake-connected-apps.ts";
import { readRegistry, writeRegistry } from "./testing/registry.ts";

const key = "isolated-app-files-capability";
const CANARY = "canary-signature-5d1c0b7e";
const PDF = Buffer.from("%PDF-1.7 quarterly figures\n");
let apps: FakeConnectedApps;
let fixture: VerificationServer;
let child: ChildProcess;
let fullBot: any;
let askBot: any;
let bareBot: any;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { "content-type": "application/json", origin: fixture.info.url },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000),
  });
  return { status: response.status, body: await response.json() as any };
};
const mint = async (botId: string, threadId: string) => {
  const response = await fetch(fixture.info.url + "/api/testing/internal-capability", {
    method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": key },
    body: JSON.stringify({ botId, threadId, kind: "connectors" }),
  });
  expect(response.status).toBe(201);
  return (await response.json() as any).token as string;
};
const download = (token: string, fileId: string) => fetch(fixture.info.url + "/api/internal/connectors/mcp", {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "GOOGLEDRIVE_DOWNLOAD_FILE", arguments: { file_id: fileId } }] } } }),
  signal: AbortSignal.timeout(30_000),
}).then(async (response) => ({ status: response.status, text: await response.text() }));
const outboundCards = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[]).filter((row) => row.card?.outboundRequest);
const conversationFolder = (bot: any) => join(fixture.info.dataDir, "task-workspaces", bot.id, bot.threadId);
const savedPath = (text: string) => /OpenMausBot saved this file at (\S+) \(/.exec(text)?.[1];

/** Every file under `dir`, read as text, for the canary search. */
function allText(dir: string): string {
  let out = "";
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out += allText(path);
    else if (entry.isFile() && statSync(path).size < 50_000_000) out += readFileSync(path, "latin1");
  }
  return out;
}

beforeAll(async () => {
  apps = await startFakeConnectedApps();
  apps.connected = { googledrive: true, gmail: true };
  apps.signature = CANARY;
  apps.staged = { q3: { bytes: PDF, contentType: "application/pdf" }, denied: { bytes: PDF, contentType: "application/pdf", status: 403 } };
  const brokerEnv = { OMB_COMPOSIO_BROKER_URL: apps.url, OMB_COMPOSIO_BROKER_TOKEN: apps.token };
  fixture = await launchVerificationServer({ ...process.env, ...brokerEnv });
  const created = async (name: string) => {
    const response = await fetch(fixture.info.url + "/api/bots", { method: "POST", headers: { "content-type": "application/json", origin: fixture.info.url }, body: JSON.stringify({ name }) });
    expect(response.status).toBe(201);
    return (await response.json() as any).bot;
  };
  fullBot = await created("Files at Full access");
  askBot = await created("Files below Full access");
  bareBot = await created("Files at Full access before any turn");
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  // Full access is granted on the desktop channel only: seed it as a saved grant.
  const bots = readRegistry(fixture.info.dataDir).bots;
  for (const full of [fullBot, bareBot].map((bot) => bots.find((row: any) => row.id === bot.id))) {
    full.approvalMode = "full";
    full.autoApprove = false;
    for (const task of full.tasks) { task.approvalMode = "full"; task.autoApprove = false; }
  }
  const ask = bots.find((row: any) => row.id === askBot.id);
  ask.approvalMode = "ask";
  for (const task of ask.tasks) task.approvalMode = "ask";
  writeRegistry(fixture.info.dataDir, { bots });
  const configFile = join(fixture.info.dataDir, "config.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.instances.filesFixture = { ...config.instances.claude, displayName: "App files fixture",
    environment: { FAKE_CLAUDE_ROOM_PLAN: join(fixture.info.dataDir, "files-plan.json") } };
  writeFileSync(configFile, JSON.stringify(config));
  const log = openSync(fixture.info.logPath, "a", 0o600);
  child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...verificationServerEnvironment({}, fixture.info.dataDir, Number(new URL(fixture.info.url).port)), ...brokerEnv, OMB_TEST_INTERNAL_CAPABILITY_KEY: key },
    stdio: ["ignore", log, log],
  });
  closeSync(log);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try { if ((await fetch(fixture.info.url + "/api/health")).ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("isolated app-files server did not start");
}, 60_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  await fixture?.close();
  await apps?.close();
});

it("at Full access saves the file into the conversation's folder with no card, and the link is nowhere", async () => {
  // A turn there made the conversation's folder; this call stands for one made during that turn.
  mkdirSync(conversationFolder(fullBot), { recursive: true });
  const token = await mint(fullBot.id, fullBot.threadId);
  const answer = await download(token, "q3");
  expect(answer.status).toBe(200);
  const path = savedPath(answer.text);
  expect(path, answer.text).toBeTruthy();
  expect(resolve(path!).startsWith(join(realpathSync.native(conversationFolder(fullBot)), "inbox", "apps", "google-drive")), path).toBe(true);
  expect(readFileSync(path!)).toEqual(PDF);
  expect(apps.storageHits).toEqual(["q3"]);
  expect(await outboundCards(fullBot.threadId)).toEqual([]);

  // The storage refuses: the bot is told so, without the link, and no file is left.
  const refused = await download(token, "denied");
  expect(refused.text).toContain("OpenMausBot did not save this file: the app's storage refused the download.");
  expect(readdirSync(join(conversationFolder(fullBot), "inbox", "apps", "google-drive"))).toHaveLength(1);

  // A link to the storage inside a mail body (another tool's answer, which outside parties write) is never fetched: it is
  // withheld as before.
  apps.emails = [{ messageId: "m1", threadId: "m1", messageTimestamp: new Date().toISOString(), messageText: `See https://temp.0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/x.pdf?X-Amz-Signature=${CANARY}` }];
  const mail = await fetch(fixture.info.url + "/api/internal/connectors/mcp", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "after:0" } }] } } }),
  }).then((response) => response.text());
  expect(mail).toContain("file link withheld by OpenMausBot");
  expect(mail).not.toMatch(/OpenMausBot (?:saved|did not save) this file/);

  // The link's signature is in no answer, message, decision, log or file the server keeps.
  expect(answer.text + refused.text + mail).not.toContain(CANARY);
  expect(JSON.stringify((await api("GET", `/api/threads/${fullBot.threadId}/messages?limit=100`)).body)).not.toContain(CANARY);
  expect(allText(fixture.info.dataDir)).not.toContain(CANARY);
  expect(readFileSync(fixture.info.logPath, "latin1")).not.toContain(CANARY);
}, 60_000);

it("at Full access without the conversation's folder, and below Full access, asks as before", async () => {
  const hits = apps.storageHits.length;
  expect(existsSync(conversationFolder(bareBot))).toBe(false);
  for (const [bot, folder] of [[bareBot, false], [askBot, true]] as const) {
    if (folder) mkdirSync(conversationFolder(bot), { recursive: true });
    const pending = download(await mint(bot.id, bot.threadId), "q3");
    let card: any;
    await expect.poll(async () => { card = (await outboundCards(bot.threadId))[0]; return Boolean(card); }, { timeout: 10_000 }).toBe(true);
    expect(card.card.subtitle).toContain("opens for anyone who has the link");
    await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card.requestId, behavior: "deny" });
    expect((await pending).text).toContain("the user declined");
  }
  expect(apps.storageHits).toHaveLength(hits);
}, 60_000);

it("lets a scheduled routine at Full access fetch a file through the bot's bridge, with no card", async () => {
  expect((await api("PATCH", `/api/bots/${fullBot.id}`, { modelSelection: { instanceId: "filesFixture", model: "claude-sonnet-5" }, threadId: fullBot.threadId })).status).toBe(200);
  const plan = join(fixture.info.dataDir, "files-plan.json");
  writeFileSync(plan, JSON.stringify({ [fullBot.id]: {
    steps: [{ server: "composio", tool: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "GOOGLEDRIVE_DOWNLOAD_FILE", arguments: { file_id: "q3" } }] } }],
    reply: "Saved the report.",
  } }));
  const hits = apps.storageHits.length;
  const created = await api("POST", "/api/routines", { name: "Report fetch", prompt: "Fetch the Q3 report.", botId: fullBot.id, schedule: { type: "once", at: Date.now() + 1_000 } });
  expect(created.status).toBe(201);
  const run = async () => (await api("GET", "/api/routines")).body.runs.find((item: any) => item.routineId === created.body.routine.id);
  await expect.poll(async () => (await run())?.status, { timeout: 45_000 }).toBe("completed");
  const finished = await run();
  expect(finished.triggerSource).toBe("schedule");
  const evidence = readFileSync(plan + ".evidence.jsonl", "utf8");
  expect(evidence).toContain("OpenMausBot saved this file at");
  expect(evidence).not.toContain(CANARY);
  expect(apps.storageHits.length).toBe(hits + 1);
  expect(await outboundCards(finished.threadId)).toEqual([]);
  const saved = savedPath(evidence.replaceAll("\\", ""));
  expect(saved && existsSync(saved) ? readFileSync(saved) : null).toEqual(PDF);
}, 90_000);
