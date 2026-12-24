// Real server start on a disposable home, fake Codex CLI: a ChatGPT plan row saved without its sign-in mode gets it
// back, and the bot that was on it moves to the Codex login it ran on before any turn could start.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it, vi } from "vitest";
import { verificationServerEnvironment } from "../scripts/control-omb.ts";
import { DATA_DIR } from "./config.ts";
import { Store } from "./store.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE_CODEX = join(ROOT, "server/testing/fake-codex-app-server.ts");
let child: ChildProcess | undefined;

afterAll(async () => { await waitForExit(child, { signal: "SIGTERM" }); });

it("moves the bot and restores the sign-in mode on the first start, once", async () => {
  mkdirSync(join(DATA_DIR, "tmp"), { recursive: true });
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: {
    codex: { driver: "codex", config: { cli: FAKE_CODEX } },
    chatgpt: { driver: "codex", displayName: "ChatGPT plan", config: { cli: FAKE_CODEX } },
  } }));
  const seeded = new Store(() => ({ instanceId: "codex", model: "gpt-fixture" }));
  const bot = seeded.createBot({ modelSelection: { instanceId: "chatgpt", model: "gpt-fixture" } }, { seedMessages: false });
  seeded.setResumeCursor(bot.id, "chatgpt", "codex-thread-1", bot.threadId);

  const port = await freePortBlock([0, 1]);
  const logPath = join(DATA_DIR, "tmp", "server.log");
  const log = openSync(logPath, "a", 0o600);
  try {
    child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "server/index.ts")], {
      cwd: ROOT, env: verificationServerEnvironment({}, DATA_DIR, port), stdio: ["ignore", log, log],
    });
  } finally { closeSync(log); }
  await vi.waitFor(async () => {
    if (child!.exitCode !== null || child!.signalCode !== null) throw new Error(`Fixture exited: ${readFileSync(logPath, "utf8").slice(-2000)}`);
    const health = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1_000) });
    expect(health.status).toBe(200);
  }, { timeout: 30_000, interval: 100 });
  await waitForExit(child, { signal: "SIGTERM" });
  child = undefined;

  expect(readFileSync(logPath, "utf8")).toContain("chatgpt plan: restored its own sign-in; moved 1 bot(s) to the Codex account they ran on");
  const saved = JSON.parse(readFileSync(join(DATA_DIR, "config.json"), "utf8")) as { instances: Record<string, { config?: unknown }> };
  expect(saved.instances.chatgpt?.config).toEqual({ cli: FAKE_CODEX, authMode: "chatgpt-plan" });
  const reloaded = new Store(() => ({ instanceId: "codex", model: "gpt-fixture" }));
  expect(reloaded.bot(bot.id)?.modelSelection).toEqual({ instanceId: "codex", model: "gpt-fixture" });
  expect(reloaded.taskByThread(bot.id, bot.threadId)?.resumeCursors).toEqual({ codex: "codex-thread-1" });
}, 60_000);
