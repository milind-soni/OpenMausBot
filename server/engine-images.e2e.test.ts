// The real server with a synthetic Codex on its own ChatGPT login, whose image tool makes two pictures each turn: what
// lands in a person's reply, what a routine's turn gets, and what the bot is told. No real engine or account.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { ENGINE_IMAGE_DROPPED } from "./engine-images.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fake = join(root, "server", "testing", "fake-codex-app-server.ts");
const port = workerPort(18900, 10_000);
const base = `http://127.0.0.1:${port}`;
let home: string;
let child: ChildProcess;
let stderr = "";

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method, headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() as any };
};
const dump = () => JSON.parse(readFileSync(join(home, "codex-dump.json"), "utf8")) as { argv: string[]; calls: Array<{ method: string; params?: any }> };
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];

beforeAll(async () => {
  chmodSync(fake, 0o755);
  home = mkdtempSync(join(tmpdir(), "omb-engine-images-"));
  mkdirSync(join(home, ".openmausbot"));
  writeFileSync(join(home, ".openmausbot", "config.json"), JSON.stringify({
    imageGen: { maxPerTurn: 1 },
    instances: {
      codex: { driver: "codex", environment: {
        FAKE_CODEX_MODE: "image", FAKE_CODEX_IMAGE_COUNT: "2",
        FAKE_CODEX_DUMP: join(home, "codex-dump.json"), FAKE_CODEX_DUMP_TURNS_ONLY: "1",
      }, config: { cli: fake, fullAuto: true } },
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

it("lands a person's engine-made picture up to the images per reply, and turns the tool off for a routine", async () => {
  const bot = (await api("POST", "/api/bots")).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "codex", model: "gpt-5.5" } })).status).toBe(200);

  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "draw a mouse" })).status).toBe(202);
  await expect.poll(async () => (await messages(bot.threadId)).some((message) => message.role === "bot" && message.kind === "text"), { timeout: 20_000 }).toBe(true);
  await expect.poll(async () => (await api("GET", "/api/bots")).body.bots.find((one: any) => one.id === bot.id)?.busy, { timeout: 20_000 }).toBe(false);
  const person = await messages(bot.threadId);
  expect(person.flatMap((message) => message.attachments ?? []).filter((item: any) => item.kind === "image")).toHaveLength(1);
  expect(person.some((message) => message.tool?.name === ENGINE_IMAGE_DROPPED.perReply(1))).toBe(true);
  const personRun = dump();
  expect(personRun.argv).not.toContain("features.image_generation=false");
  const started = personRun.calls.find((call) => call.method === "thread/start" || call.method === "thread/resume");
  expect(JSON.stringify(started?.params ?? {})).toContain("use your own image_gen.imagegen tool");

  const routine = (await api("POST", "/api/routines", {
    name: "Mouse drawing", prompt: "Draw a mouse.", botId: bot.id, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
  })).body.routine;
  const run = (await api("POST", `/api/routines/${routine.id}/run`)).body.run;
  await expect.poll(async () => (await api("GET", "/api/routines")).body.runs.find((item: any) => item.id === run.id)?.status, { timeout: 30_000 }).toBe("completed");
  expect(dump().argv).toContain("features.image_generation=false");
  const ran = (await api("GET", "/api/routines")).body.runs.find((item: any) => item.id === run.id);
  const routineLines = await messages(ran.threadId);
  expect(routineLines.flatMap((message) => message.attachments ?? []).filter((item: any) => item.kind === "image")).toEqual([]);
  expect(routineLines.some((message) => message.tool?.name === ENGINE_IMAGE_DROPPED.notPerson)).toBe(true);
}, 90_000);
