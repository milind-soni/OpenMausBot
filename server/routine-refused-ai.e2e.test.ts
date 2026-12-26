// A real Cloud home server whose Claude is refused while its status still says signed in, with no backup: once the
// routine's runs are spaced out its next occurrence is skipped and counted, and the first turn on that Claude that works,
// in any conversation, puts the routine back on its schedule. The fake engine's mode is read from a file at each launch.
import { randomBytes } from "node:crypto";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";

import { cloudPairingSignature } from "./cloud-home.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const HOST = "omb-t-0123456789ab.fly.dev";
let home = "", log = "";
let child: ChildProcess | undefined;
afterEach(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
  child = undefined;
});

it("skips and counts a refused routine's next run, and runs it on time again once a turn on its AI works", async () => {
  home = mkdtempSync(join(tmpdir(), "omb-refused-ai-"));
  const data = join(home, ".openmausbot"), cli = join(home, "claude-scripted.mjs");
  mkdirSync(data, { recursive: true });
  const engine = (mode: string) => writeFileSync(join(home, "engine.json"), JSON.stringify({ FAKE_CLAUDE_MODE: mode }));
  writeFileSync(cli, [
    "#!/usr/bin/env node",
    'import { readFileSync } from "node:fs";',
    `Object.assign(process.env, JSON.parse(readFileSync(${JSON.stringify(join(home, "engine.json"))}, "utf8")));`,
    `await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing/fake-claude-cli.ts")).href)});`,
  ].join("\n"), { mode: 0o700 });
  engine("not-logged-in");
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {
    // The fleet's other defaults are pinned, so this never probes an installed CLI.
    ...Object.fromEntries(["codex", "cursor", "githubCopilot", "openaiCompat", "qwen", "hermes", "pi"].map((id) => [id, { driver: "not-a-real-driver" }])),
    claude: { driver: "claudeAgent", displayName: "Claude", config: { cli } },
  } }));
  const secret = randomBytes(32).toString("base64url");
  const port = await freePortBlock([0, 1]), base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home, USERPROFILE: home, OMB_DATA_DIR: data, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_STATIC_DIR: join(home, "web"),
      OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93", OMB_CLOUD_ADMIN_URL: "https://cloud.example.test",
      OMB_CLOUD_BOOTSTRAP_SECRET: secret, OMB_PUBLIC_URL: `https://${HOST}`,
      // One failed run begins the spacing here, not three: the scheduler's minute is a real one in this test.
      OMB_ROUTINE_FAILURES_BEFORE_SPACING: "1",
    },
  });
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk) => { log += chunk; });
  let owner = "";
  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json", host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https",
      ...(owner ? { authorization: `Bearer ${owner}` } : {}), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    expect(response.status, `${method} ${path}: ${text}`).toBeLessThan(300);
    return text ? JSON.parse(text) : null;
  };
  await expect.poll(async () => { try { return (await (await fetch(`${base}/api/health`)).json() as { pid?: number }).pid; } catch { return child?.exitCode === null ? null : log; } }, { timeout: hostTimeout(40_000) }).toBe(child.pid);
  const pairing = { label: "OpenMausBot app (Cloud)", ttlSeconds: 300 }, timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
  const { code } = await api("POST", "/api/cloud/pairing", pairing, { "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce,
    "x-omb-cloud-signature": `v1=${cloudPairingSignature(secret, timestamp, nonce, JSON.stringify(pairing))}` });
  owner = (await api("POST", "/api/auth/pair", { code })).token;
  const { bot } = await api("POST", "/api/bots", { name: "Inbox bot", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
  const { routine } = await api("POST", "/api/routines", { name: "Inbox brief", prompt: "Summarise my inbox.", botId: bot.id, enabled: true, schedule: { type: "cron", expression: "* * * * *", timeZone: "UTC" } });
  const runs = async () => ((await api("GET", "/api/routines")).runs as any[]).filter((run) => run.routineId === routine.id).sort((a, b) => a.createdAt - b.createdAt);

  await api("POST", `/api/routines/${routine.id}/run`);
  await expect.poll(async () => (await runs())[0]?.status, { timeout: hostTimeout(40_000) }).toBe("failed");
  expect((await runs())[0].error).toContain("Not logged in");
  // The next minute's run is skipped on a counted row, and nothing is started for it.
  await expect.poll(async () => (await runs()).at(-1)?.status, { timeout: hostTimeout(75_000), interval: 500 }).toBe("missed");
  const after = await runs();
  expect(after.at(-1)).toMatchObject({ error: expect.stringContaining("its last runs failed, so its next tries are spaced out"), skipped: { count: expect.any(Number) } });
  expect(after.filter((run) => run.status !== "missed")).toHaveLength(1);

  engine("happy");
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "Hello", threadId: bot.threadId });
  await expect.poll(async () => (await runs()).at(-1)?.status, { timeout: hostTimeout(90_000), interval: 500 }).toBe("completed");
}, hostTimeout(300_000));
