// The real server with two synthetic Claude engines: an image turn follows the bot's image model, a text turn stays on
// the main one, and clearing the route sends images back to the main model. No real engine or account.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fake = join(root, "server", "testing", "fake-claude-cli.ts");
const port = workerPort(18940, 10_000);
const base = `http://127.0.0.1:${port}`;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
let home: string;
let child: ChildProcess;
let stderr = "";
let mainDump: string;
let imageDump: string;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method, headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const dump = (path: string) => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as { prompt: any; mcpConfig: any } : null;
const waitForText = async (threadId: string, text: string) => {
  await expect.poll(async () => (await messages(threadId)).some((message) => message.role === "bot" && message.kind === "text" && message.text === text), { timeout: 20_000 }).toBe(true);
};

beforeAll(async () => {
  for (const cli of [fake, join(root, "server", "testing", "fake-codex-app-server.ts")]) chmodSync(cli, 0o755);
  home = mkdtempSync(join(tmpdir(), "omb-image-route-"));
  mkdirSync(join(home, ".openmausbot"));
  mainDump = join(home, "main-dump.json");
  imageDump = join(home, "image-dump.json");
  writeFileSync(join(home, ".openmausbot", "config.json"), JSON.stringify({
    instances: {
      main: { driver: "claudeAgent", displayName: "Main Claude", environment: { FAKE_CLAUDE_DUMP: mainDump, FAKE_CLAUDE_REPLIES: JSON.stringify(["main replied"]) }, config: { cli: fake } },
      coder: { driver: "codex", displayName: "Codex", config: { cli: join(root, "server", "testing", "fake-codex-app-server.ts") } },
      vision: { driver: "claudeAgent", displayName: "Vision Claude", environment: { FAKE_CLAUDE_DUMP: imageDump, FAKE_CLAUDE_REPLIES: JSON.stringify(["vision replied"]) }, config: { cli: fake } },
    },
  }));
  child = spawn(process.execPath, [join(root, "server", "index.ts")], {
    cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: join(home, ".openmausbot"), OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (data) => { stderr += data; });
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) return; } catch {}
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`server failed: ${stderr.slice(-2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}, 30_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

it("routes an image turn to the image model, and text turns to the main model", async () => {
  const created = await api("POST", "/api/bots");
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "main", model: "claude-sonnet-5" } })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { imageModelSelection: { instanceId: "vision", model: "claude-sonnet-5" } })).status).toBe(200);

  const uploaded = await fetch(`${base}/api/attachments`, { method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array(png) });
  expect(uploaded.status).toBe(201);
  const { path: imagePath } = await uploaded.json() as { path: string };

  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `Describe this\n\n<attached-image path="${imagePath}" name="tiny.png" />` })).status).toBe(202);
  await waitForText(bot.threadId, "vision replied");
  const ledger = join(home, ".openmausbot", "usage", new Date().toISOString().slice(0, 7) + ".jsonl");
  const engines = () => !existsSync(ledger) ? [] : readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean)
    .map(line => JSON.parse(line)).filter(row => row.threadId === bot.threadId).map(row => row.instanceId);
  await expect.poll(engines, { timeout: 10_000 }).toEqual(["vision"]);
  expect(JSON.stringify(dump(imageDump)?.prompt)).toContain("image/png");
  expect(dump(mainDump)).toBeNull();

  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Say hello" })).status).toBe(202);
  await waitForText(bot.threadId, "main replied");
  await expect.poll(engines, { timeout: 10_000 }).toEqual(["vision", "main"]);
  expect(JSON.stringify(dump(mainDump)?.prompt)).toContain("Say hello");
}, 90_000);

it("sends images back to the main model once the route is cleared", async () => {
  const bot = (await api("GET", "/api/bots")).body.bots[0];
  expect((await api("PATCH", `/api/bots/${bot.id}`, { imageModelSelection: null })).status).toBe(200);
  const uploaded = await fetch(`${base}/api/attachments`, { method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array(png) });
  const { path: imagePath } = await uploaded.json() as { path: string };
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `Describe again\n\n<attached-image path="${imagePath}" name="again.png" />` })).status).toBe(202);
  await expect.poll(async () => JSON.stringify(dump(mainDump)?.prompt)?.includes("image/png") ?? false, { timeout: 20_000 }).toBe(true);
}, 60_000);

it("keeps a tool server the main model can't reach for an image model that connects by itself", async () => {
  const { bot } = (await api("POST", "/api/bots")).body;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "coder", model: "gpt-5.4" }, imageModelSelection: { instanceId: "vision", model: "claude-sonnet-5" } })).status).toBe(200);
  expect((await api("POST", "/api/mcp/servers", { name: "wiki", type: "http", url: "http://127.0.0.1:9/mcp" })).status).toBe(201);
  expect((await api("PATCH", "/api/mcp/servers/wiki", { enabled: true })).status).toBe(200);
  await expect.poll(async () => (await api("GET", "/api/mcp/servers")).body.servers.find((server: any) => server.name === "wiki"), { timeout: 20_000 })
    .toMatchObject({ unreachable: true, offFor: [bot.id] });
  const uploaded = await fetch(`${base}/api/attachments`, { method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array(png) });
  const { path: imagePath } = await uploaded.json() as { path: string };
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `Describe the third\n\n<attached-image path="${imagePath}" name="third.png" />` })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump(imageDump)?.prompt)?.includes("Describe the third") ?? false, { timeout: 20_000 }).toBe(true);
  expect(dump(imageDump)!.mcpConfig.mcpServers).toHaveProperty("wiki");
}, 60_000);
