import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const FAKE_CLI = fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url));
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODELS = ["fixture-text", "fixture-vision", "fixture-drift"];

let fixture: { info: { url: string; dataDir: string }; close(): Promise<void> };
let child: ChildProcess;
let ollama: Server;
let dataDir = "";
let planPath = "";
let imagePath = "";
let model = "";
let driftVision = true;
const chatBodies: unknown[] = [];

async function call(method: string, path: string, body?: unknown) {
  return fetch(fixture.info.url + path, {
    method,
    headers: { origin: fixture.info.url, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
}

async function api(method: string, path: string, body?: unknown) {
  const response = await call(method, path, body);
  const text = await response.text();
  expect(response.ok, `${method} ${path}: ${text}`).toBe(true);
  return text ? JSON.parse(text) : null;
}

async function messages(threadId: string): Promise<any[]> {
  return (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages;
}

function roomEvidence(): any[] {
  const path = `${planPath}.evidence.jsonl`;
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

function roomEvents(threadId: string): any[] {
  const path = join(dataDir, "events", `${threadId}.ndjson`);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

function savedBot(botId: string): any {
  const bots = JSON.parse(readFileSync(join(dataDir, "bots.json"), "utf8"));
  return bots.find((bot: { id: string }) => bot.id === botId);
}

function expectNativeImage(turn: any) {
  const content = turn?.prompt?.message?.content;
  expect(Array.isArray(content), JSON.stringify(turn?.prompt)).toBe(true);
  expect(content.find((part: { type?: string }) => part.type === "image")).toMatchObject({
    type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") },
  });
}

async function restartFixture() {
  await waitForExit(child, { signal: "SIGTERM" });
  const env = verificationServerEnvironment({ FAKE_CLAUDE_ROOM_PLAN: planPath }, dataDir, Number(new URL(fixture.info.url).port));
  const log = openSync(join(dataDir, "server.log"), "a", 0o600);
  child = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
  closeSync(log);
  await expect.poll(async () => {
    try { return (await fetch(fixture.info.url + "/api/health")).ok; } catch { return false; }
  }, { timeout: 30_000, interval: 50 }).toBe(true);
}

beforeAll(async () => {
  ollama = createServer(async (request, response) => {
    const send = (body: unknown, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.url === "/api/version") return send({ version: "0.12.6" });
    if (request.url === "/api/tags") return send({ models: MODELS.map((name) => ({ name, size: 1024, details: { family: "fixture" } })) });
    if (request.url === "/api/ps") return send({ models: [] });
    if (request.url === "/api/show" && request.method === "POST") {
      let body = "";
      for await (const part of request) body += part.toString();
      const name = JSON.parse(body).model as string;
      if (!MODELS.includes(name)) return send({ error: "not found" }, 404);
      const vision = name === "fixture-vision" || name === "fixture-drift" && driftVision;
      return send({ capabilities: ["completion", ...(vision ? ["vision"] : [])] });
    }
    if (request.url === "/v1/chat/completions" && request.method === "POST") {
      let body = "";
      for await (const part of request) body += part.toString();
      chatBodies.push(JSON.parse(body));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"choices":[{"index":0,"delta":{"content":"Seen"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      return;
    }
    send({}, 404);
  });
  await new Promise<void>((resolve) => ollama.listen(0, "127.0.0.1", resolve));
  const address = ollama.address();
  if (!address || typeof address === "string") throw new Error("Ollama fixture did not bind TCP");

  dataDir = mkdtempSync(join(tmpdir(), "omb-image-route-continuation-"));
  planPath = join(dataDir, "room-plan.json");
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({
    features: { smartSetupChoices: false },
    instances: {
      claude: { driver: "claudeAgent", displayName: "Text fixture", config: { cli: FAKE_CLI } },
      vision: { driver: "claudeAgent", displayName: "Vision fixture", config: { cli: FAKE_CLI } },
      localModels: { driver: "openai-compat", displayName: "Ollama fixture", config: { url: `http://127.0.0.1:${address.port}/v1`, catalog: "ollama" } },
    },
  }));
  imagePath = join(dataDir, "attachments", "00000000-0000-4000-8000-000000000001.png");
  mkdirSync(join(dataDir, "attachments"), { recursive: true });
  writeFileSync(imagePath, PNG);

  const port = await freePortBlock([0, 1]);
  const env = verificationServerEnvironment({ FAKE_CLAUDE_ROOM_PLAN: planPath }, dataDir, port);
  const log = openSync(join(dataDir, "server.log"), "a", 0o600);
  child = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
  closeSync(log);
  fixture = {
    info: { url: `http://127.0.0.1:${port}`, dataDir },
    close: async () => { await waitForExit(child, { signal: "SIGTERM" }); await removeTempDir(dataDir); },
  };
  let ready = false;
  for (let attempt = 0; attempt < 200 && !ready; attempt++) {
    try { ready = (await fetch(fixture.info.url + "/api/health")).ok; } catch { /* the listener is still starting */ }
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!ready) throw new Error("image continuation fixture did not start");
  const catalog = await api("POST", "/api/instances/localModels/refresh-models", {});
  model = catalog.instances.find((instance: { instanceId: string }) => instance.instanceId === "vision").models.options[0].id;
  const local = catalog.instances.find((instance: { instanceId: string }) => instance.instanceId === "localModels");
  expect(local.models.options.map((option: any) => [option.id, option.local?.vision])).toEqual([
    ["fixture-text", false], ["fixture-vision", true], ["fixture-drift", true],
  ]);
}, 60_000);

afterAll(async () => {
  await fixture?.close();
  if (ollama) {
    ollama.closeAllConnections();
    await new Promise<void>((resolve) => ollama.close(() => resolve()));
  }
});

it("routes a room card continuation's attached image after choosing the image model", async () => {
  const created = await api("POST", "/api/bots", { name: "Card image route", modelSelection: { instanceId: "claude", model } });
  const botId = created.bot.id;
  await api("PATCH", `/api/bots/${botId}`, { imageModelSelection: { instanceId: "vision", model } });
  const room = (await api("POST", "/api/groups", { name: "Card continuation", memberIds: [botId] })).group;
  const release = join(dataDir, "card-continuation.release");
  writeFileSync(planPath, JSON.stringify({ [botId]: { script: [
    { key: "card-image", match: ["CARD-ROUTE"], gateFile: release, reply: "Card image seen" },
  ] } }));

  const sent = await call("POST", `/api/groups/${room.id}/messages`, {
    text: `@Card image route CARD-ROUTE\n\n<attached-image path="${imagePath}" name="route.png" />`, threadId: room.threadId,
  });
  expect(sent.status).toBe(202);
  await expect.poll(() => roomEvents(room.threadId).filter((event) => event.type === "session.started").length, { timeout: 30_000 }).toBe(1);
  expect(roomEvents(room.threadId)[0]).toMatchObject({ providerInstanceId: "vision" });
  await restartFixture();
  writeFileSync(release, "continue");
  await expect.poll(async () => (await messages(room.threadId)).some((message) => message.text === "Card image seen"), { timeout: 30_000 }).toBe(true);
  expect(roomEvents(room.threadId).filter((event) => event.type === "session.started")).toHaveLength(2);
  expect(roomEvents(room.threadId).filter((event) => event.type === "session.started").at(-1)).toMatchObject({ providerInstanceId: "vision" });
  expectNativeImage(roomEvidence().find((turn) => turn.botId === botId && turn.planKey === "card-image"));
  expect(savedBot(botId).modelSelection).toEqual({ instanceId: "claude", model });
}, 90_000);

it("routes coordination continuation file images to the target's image model", async () => {
  const director = (await api("POST", "/api/bots", { name: "Director", modelSelection: { instanceId: "claude", model } })).bot;
  const target = (await api("POST", "/api/bots", { name: "Reviewer", modelSelection: { instanceId: "claude", model } })).bot;
  await api("PATCH", `/api/bots/${target.id}`, { imageModelSelection: { instanceId: "vision", model } });
  const source = (await api("POST", "/api/groups", { name: "Coordination source", memberIds: [director.id] })).group;
  const destination = (await api("POST", "/api/groups", { name: "Coordination target", memberIds: [target.id] })).group;
  mkdirSync(join(dataDir, "workspaces", director.id), { recursive: true });
  writeFileSync(join(dataDir, "workspaces", director.id, "tiny.png"), PNG);
  writeFileSync(planPath, JSON.stringify({
    [director.id]: { steps: [{ arguments: { group_id: destination.id, bot_ids: [target.id], message: "Inspect the attached image.", files: ["tiny.png"] } }], reply: "Assigned", resumeReply: "Coordination reviewed" },
    [target.id]: { reply: "Coordination image seen" },
  }));

  const sent = await call("POST", `/api/groups/${source.id}/messages`, { text: "@Director COORDINATION-ROUTE", threadId: source.threadId });
  expect(sent.status).toBe(202);
  await expect.poll(async () => (await messages(source.threadId)).some((message) => message.text === "Coordination reviewed"), { timeout: 40_000 }).toBe(true);
  expect(roomEvents(destination.threadId).filter((event) => event.type === "session.started").at(-1)).toMatchObject({ providerInstanceId: "vision" });
  expect(roomEvents(source.threadId).filter((event) => event.type === "session.started").every((event) => event.providerInstanceId === "claude")).toBe(true);
  expectNativeImage(roomEvidence().find((turn) => turn.botId === target.id));
  expect(savedBot(target.id).modelSelection).toEqual({ instanceId: "claude", model });
}, 90_000);

it("rejects a text-only Ollama image model at save and again when a saved model loses vision", async () => {
  const created = await api("POST", "/api/bots", { name: "Model image capabilities", modelSelection: { instanceId: "claude", model } });
  const refused = await call("PATCH", `/api/bots/${created.bot.id}`, {
    imageModelSelection: { instanceId: "localModels", model: "fixture-text" }, requireAvailableModel: true,
  });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: 'model "fixture-text" cannot accept image input' });
  await api("PATCH", `/api/bots/${created.bot.id}`, {
    imageModelSelection: { instanceId: "localModels", model: "fixture-vision" }, requireAvailableModel: true,
  });

  await api("PATCH", `/api/bots/${created.bot.id}`, { imageModelSelection: { instanceId: "localModels", model: "fixture-drift" } });
  driftVision = false;
  await api("POST", "/api/instances/localModels/refresh-models", {});
  const before = chatBodies.length;
  const failed = await call("POST", `/api/bots/${created.bot.id}/messages`, {
    text: `Inspect this\n\n<attached-image path="${imagePath}" name="route.png" />`, threadId: created.bot.threadId,
  });
  expect(failed.status).toBe(400);
  expect(await failed.json()).toMatchObject({ error: 'model "fixture-drift" cannot accept image input' });
  expect(chatBodies).toHaveLength(before);
  expect(savedBot(created.bot.id).modelSelection).toEqual({ instanceId: "claude", model });
}, 60_000);
