// Real server, started the way the desktop's recovery page restarts it: once with
// OMB_REGISTRY_RECOVERY=<choice>:<stop id>. The choice is applied before the store opens and the server comes up; the
// same value on a later start, or on a folder that did not stop, changes nothing.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

import { verificationServerEnvironment } from "../scripts/control-omb.ts";
import { writeGenerationFile } from "./registry-generation.ts";
import { REGISTRY_RECOVERY_ENV } from "./registry-recovery-env.ts";
import { readRegistryStop, REGISTRY_STOP_EXIT_CODE } from "./registry-stop.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { handFlip } from "./testing/flipped-folder.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE_CLI = join(ROOT, "server/testing/fake-claude-cli.ts");
const homes: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) await waitForExit(child, { signal: "SIGTERM" });
  for (const home of homes.splice(0)) await removeTempDir(home);
});

async function boot(home: string, request?: string) {
  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "server/index.ts")], {
    cwd: ROOT, env: { ...verificationServerEnvironment(process.env, home, port), ...(request ? { [REGISTRY_RECOVERY_ENV]: request } : {}) }, stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (chunk) => { output += chunk; });
  child.stderr!.on("data", (chunk) => { output += chunk; });
  await expect.poll(async () => {
    if (child.exitCode !== null) return "exited";
    try { return (await fetch(`${base}/api/health`)).ok ? "ready" : "waiting"; } catch { return "waiting"; }
  }, { timeout: 60_000, interval: 50 }).not.toBe("waiting");
  const threads = async () => {
    const response = await fetch(`${base}/api/bots?messages=0`, { headers: { origin: base } });
    return ((await response.json()) as { bots: { tasks?: { threadId: string }[] }[] }).bots.flatMap((bot) => (bot.tasks ?? []).map((task) => task.threadId)).sort();
  };
  return { exitCode: child.exitCode, output: () => output, threads, stop: () => waitForExit(child, { signal: "SIGTERM" }) };
}

const aside = (home: string) => readdirSync(home).filter((name) => name.includes(".aside-"));

it("the desktop's one restart with a choice reaches a running server; the same value afterwards, or without a stop, does nothing", async () => {
  const home = mkdtempSync(join(tmpdir(), "omb-c2-env-e2e-"));
  homes.push(home);
  mkdirSync(join(home, "tmp"), { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", displayName: "Verification fixture", config: { cli: FAKE_CLI } } } }));
  const first = await boot(home);
  const threads = await first.threads();
  expect(threads.length).toBeGreaterThan(0);
  await first.stop();
  for (const name of readdirSync(home)) if (name.startsWith("registry.db") || name === "registry.generation") rmSync(join(home, name));
  const { database, generation } = handFlip(home);

  // A healthy folder, with a value left in the environment: nothing happens.
  const healthy = await boot(home, "before-rows:0123456789abcdef");
  expect(healthy.exitCode, healthy.output()).toBeNull();
  expect(healthy.output()).toContain(`${REGISTRY_RECOVERY_ENV} was ignored: this folder has not stopped`);
  expect(await healthy.threads()).toEqual(threads);
  await healthy.stop();
  expect(aside(home)).toEqual([]);

  // The folder stops: its database is behind what the folder recorded.
  writeGenerationFile(home, { database, generation: generation + 30 }, true);
  expect((await boot(home)).exitCode).toBe(REGISTRY_STOP_EXIT_CODE);
  const stop = readRegistryStop(home)!;
  expect((await boot(home, "keep-rows:0000000000000000")).exitCode, "another stop's id").toBe(REGISTRY_STOP_EXIT_CODE);
  expect((await boot(home, `restore-copy:${stop.id}`)).exitCode, "a choice this stop does not offer").toBe(REGISTRY_STOP_EXIT_CODE);
  expect(aside(home)).toEqual([]);

  // What a press of "Continue with the conversations saved on this computer" does.
  const recovered = await boot(home, `keep-rows:${stop.id}`);
  expect(recovered.exitCode, recovered.output()).toBeNull();
  expect(recovered.output()).toMatch(/\[registry-recovery\] keep-rows: Kept the conversations/);
  expect(await recovered.threads()).toEqual(threads);
  await recovered.stop();
  expect(readRegistryStop(home)).toBeNull();
  expect(aside(home)).toHaveLength(1);

  // The value is still in the environment of a later start: spent.
  const later = await boot(home, `keep-rows:${stop.id}`);
  expect(later.exitCode, later.output()).toBeNull();
  expect(await later.threads()).toEqual(threads);
  await later.stop();
  expect(aside(home)).toHaveLength(1);
}, 300_000);
