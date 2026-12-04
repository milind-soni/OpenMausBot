import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const FAKE_CLI = fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url));
const FAKE_ACP_CLI = fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url));
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let fixture: { info: { url: string; dataDir: string }; close(): Promise<void> };
let child: ChildProcess;
let dataDir = "";
let model = "";
let imagePath = "";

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

function savedBot(botId: string) {
  const bots = JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")) as any[];
  return bots.find((bot) => bot.id === botId);
}

async function send(botId: string, text: string, threadId?: string) {
  const response = await call("POST", `/api/bots/${botId}/messages`, { text, ...(threadId ? { threadId } : {}) });
  expect(response.status).toBe(202);
  const sent = await response.json() as { message: { at: number } };
  await expect.poll(async () => {
    const bot = (await api("GET", "/api/bots?messages=50")).bots.find((one: { id: string }) => one.id === botId);
    if (!bot.busy && bot.messages.some((message: { role: string; kind: string; at: number }) => message.role === "bot" && message.kind === "text" && message.at >= sent.message.at)) return "answered";
    return JSON.stringify(bot.messages);
  }, { timeout: 25_000, interval: 100 }).toBe("answered");
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-image-route-"));
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({
    features: { smartSetupChoices: false },
    instances: {
      claude: { driver: "claudeAgent", displayName: "Text fixture", config: { cli: FAKE_CLI } },
      vision: { driver: "claudeAgent", displayName: "Vision fixture", config: { cli: FAKE_CLI } },
      textOnly: { driver: "customAcp", displayName: "Text-only fixture", config: { cli: FAKE_ACP_CLI } },
    },
  }));
  const port = await freePortBlock([0, 1]);
  const log = openSync(join(dataDir, "server.log"), "a", 0o600);
  child = spawn(process.execPath, verificationServerArgs(verificationServerEnvironment({}, dataDir, port)), {
    cwd: ROOT, env: verificationServerEnvironment({}, dataDir, port), stdio: ["ignore", log, log],
  });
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
  if (!ready) throw new Error("image route fixture did not start");
  const catalog = await api("GET", "/api/instances");
  model = catalog.instances.find((instance: { instanceId: string }) => instance.instanceId === "vision").models.options[0].id;
  imagePath = join(fixture.info.dataDir, "attachments", "00000000-0000-4000-8000-000000000001.png");
  mkdirSync(join(fixture.info.dataDir, "attachments"), { recursive: true });
  writeFileSync(imagePath, PNG);
}, 60_000);

afterAll(async () => {
  await fixture?.close();
});

it("rebuilds after provider switches, resumes within one route, and supports thread overrides", async () => {
  const created = await api("POST", "/api/bots", {
    name: "Image route fixture",
    modelSelection: { instanceId: "claude", model },
  });
  const botId = created.bot.id;
  const threadId = created.bot.threadId;
  const imageTurn = `Inspect this\n\n<attached-image path="${imagePath}" name="route.png" />`;

  await send(botId, "Plain text");
  expect(savedBot(botId).tasks.find((task: { threadId: string }) => task.threadId === threadId).lastInstanceId).toBe("claude");

  await api("PATCH", `/api/bots/${botId}`, { imageModelSelection: { instanceId: "vision", model } });
  await send(botId, imageTurn);
  let task = savedBot(botId).tasks.find((one: { threadId: string }) => one.threadId === threadId);
  expect(task.lastInstanceId).toBe("vision");
  const visionCursor = task.resumeCursors.vision;
  expect(visionCursor).toBeTruthy();
  const imageRequest = JSON.parse(readFileSync(join(fixture.info.dataDir, "fake-claude-dump.json"), "utf8"));
  expect(JSON.stringify(imageRequest.prompt)).toContain(`"data":"${PNG.toString("base64")}"`);

  await send(botId, "Text again");
  task = savedBot(botId).tasks.find((one: { threadId: string }) => one.threadId === threadId);
  expect(task.lastInstanceId).toBe("claude");
  const textCursor = task.resumeCursors.claude;

  await send(botId, imageTurn);
  task = savedBot(botId).tasks.find((one: { threadId: string }) => one.threadId === threadId);
  expect(task.lastInstanceId).toBe("vision");
  expect(task.resumeCursors.vision).not.toBe(visionCursor);
  expect(task.resumeCursors.claude).toBe(textCursor);
  expect(savedBot(botId).modelSelection).toEqual({ instanceId: "claude", model });

  const rebuiltVisionCursor = task.resumeCursors.vision;
  await send(botId, imageTurn);
  task = savedBot(botId).tasks.find((one: { threadId: string }) => one.threadId === threadId);
  expect(task.resumeCursors.vision).toBe(rebuiltVisionCursor);

  const other = await api("POST", `/api/bots/${botId}/tasks`, { title: "Thread image override" });
  const otherThread = other.task.threadId;
  await api("PATCH", `/api/bots/${botId}/tasks/${otherThread}`, { imageModelSelection: { instanceId: "claude", model } });
  await send(botId, imageTurn, otherThread);
  expect(savedBot(botId).tasks.find((one: { threadId: string }) => one.threadId === otherThread).lastInstanceId).toBe("claude");

  await api("PATCH", `/api/bots/${botId}/tasks/${otherThread}`, { imageModelSelection: null });
  await send(botId, imageTurn, otherThread);
  expect(savedBot(botId).tasks.find((one: { threadId: string }) => one.threadId === otherThread).lastInstanceId).toBe("vision");

  await api("PATCH", `/api/bots/${botId}/tasks/${otherThread}`, { imageModelSelection: { instanceId: "vision", model } });
  expect(savedBot(botId).tasks.find((one: { threadId: string }) => one.threadId === otherThread).imageModelSelection).toBeUndefined();

  const invalid = await call("PATCH", `/api/bots/${botId}`, {
    imageModelSelection: { instanceId: "missing", model }, requireAvailableModel: true,
  });
  expect(invalid.status).toBe(400);
  const noImages = await call("PATCH", `/api/bots/${botId}`, {
    imageModelSelection: { instanceId: "textOnly", model: "agent-default" },
  });
  expect(noImages.status).toBe(400);
  expect(await noImages.json()).toMatchObject({ error: expect.stringContaining("cannot accept image input") });
  const invalidThread = await call("PATCH", `/api/bots/${botId}/tasks/${otherThread}`, {
    imageModelSelection: { instanceId: "textOnly", model: "agent-default" },
  });
  expect(invalidThread.status).toBe(400);
}, 120_000);

it("uses the same route for a room member without changing the text default", async () => {
  const created = await api("POST", "/api/bots", {
    name: "Room image fixture",
    modelSelection: { instanceId: "claude", model },
  });
  await api("PATCH", `/api/bots/${created.bot.id}`, { imageModelSelection: { instanceId: "vision", model } });
  const room = (await api("POST", "/api/groups", { name: "Image route room", memberIds: [created.bot.id] })).group;
  const response = await call("POST", `/api/groups/${room.id}/messages`, {
    text: `Room image\n\n<attached-image path="${imagePath}" name="route.png" />`,
    threadId: room.threadId,
  });
  expect(response.status).toBe(202);
  const eventsPath = join(fixture.info.dataDir, "events", `${room.threadId}.ndjson`);
  await expect.poll(() => {
    try {
      const events = readFileSync(eventsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      return events.some((event) => event.type === "session.started" && event.providerInstanceId === "vision")
        && events.some((event) => event.type === "turn.completed");
    } catch {
      return false;
    }
  }, { timeout: 25_000, interval: 100 }).toBe(true);
  expect(savedBot(created.bot.id).modelSelection).toEqual({ instanceId: "claude", model });
}, 60_000);
