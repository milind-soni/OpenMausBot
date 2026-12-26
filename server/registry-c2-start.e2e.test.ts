// Real server on a hand-flipped folder (docs/design/threads-in-sqlite.md, section 4 (c2)): it starts and serves its
// threads from rows; a folder whose rows are older stops the start with exit code 78 and one line, however often it is
// restarted; and the choice a person names to the doctor gets them back in.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

import { verificationServerEnvironment } from "../scripts/control-omb.ts";
import { registryDbPath } from "./registry-db.ts";
import { readGenerationFile, writeGenerationFile } from "./registry-generation.ts";
import { readRegistryStop, REGISTRY_STOP_EXIT_CODE, REGISTRY_STOP_FILE } from "./registry-stop.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { handFlip, rowsOf } from "./testing/flipped-folder.ts";
import { freePortBlock } from "./testing/ports.ts";
import { cliEntry } from "./testing/server-bundle.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE_CLI = join(ROOT, "server/testing/fake-claude-cli.ts");
const homes: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) await waitForExit(child, { signal: "SIGTERM" });
  for (const home of homes.splice(0)) await removeTempDir(home);
});

function freshHome(): string {
  const home = mkdtempSync(join(tmpdir(), "omb-c2-e2e-"));
  homes.push(home);
  mkdirSync(join(home, "tmp"), { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", displayName: "Verification fixture", config: { cli: FAKE_CLI } } } }));
  return home;
}

/** Starts the real server on `home` and waits until it answers, or until it exits. */
async function boot(home: string, extra: NodeJS.ProcessEnv = {}) {
  const port = await freePortBlock([0, 1]);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "server/index.ts")], {
    cwd: ROOT, env: { ...verificationServerEnvironment(process.env, home, port), ...extra }, stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  let lastHealth = "not requested";
  child.stdout!.on("data", (chunk) => { output += chunk; });
  child.stderr!.on("data", (chunk) => { output += chunk; });
  await expect.poll(async () => {
    if (child.exitCode !== null) return "exited";
    try {
      lastHealth = "requesting";
      const response = await fetch(`${base}/api/health`);
      lastHealth = `HTTP ${response.status}`;
      return response.ok ? "ready" : "waiting";
    } catch (error) {
      lastHealth = error instanceof Error ? error.name : "request failed";
      return "waiting";
    }
  }, { timeout: 60_000, interval: 50 }).not.toBe("waiting").catch((cause: unknown) => {
    throw new Error(`Server startup did not settle (pid=${child.pid}, code=${child.exitCode}, signal=${child.signalCode}, health=${lastHealth}).\n${output}`, { cause });
  });
  const bots = async () => {
    const response = await fetch(`${base}/api/bots?messages=0`, { headers: { origin: base } });
    expect(response.status).toBe(200);
    return ((await response.json()) as { bots: { id: string; name: string; threadId: string; tasks?: { threadId: string; title?: string }[] }[] }).bots;
  };
  return { exitCode: child.exitCode, output: () => output, bots, stop: () => waitForExit(child, { signal: "SIGTERM" }) };
}

function doctor(home: string, ...args: string[]) {
  const done = spawnSync(process.execPath, ["--experimental-strip-types", cliEntry(), "doctor", "--data", "--json", ...args], {
    cwd: ROOT, env: verificationServerEnvironment(process.env, home, 1), encoding: "utf8", timeout: 120_000,
  });
  return { code: done.status, report: JSON.parse(done.stdout) as { checks: { id: string; status: string; summary: string }[]; fix: { ran: boolean } } };
}

/** A folder a real server made, flipped by hand once that server has stopped. */
async function flippedHome(): Promise<{ home: string; threads: string[]; database: string; generation: number }> {
  const home = freshHome();
  const first = await boot(home);
  expect(first.exitCode).toBeNull();
  const threads = (await first.bots()).flatMap((bot) => (bot.tasks ?? []).map((task) => task.threadId)).sort();
  expect(threads.length).toBeGreaterThan(0);
  await first.stop();
  for (const name of readdirSync(home)) if (name.startsWith("registry.db") || name === "registry.generation") rmSync(join(home, name));
  return { home, threads, ...handFlip(home) };
}

it("a real server starts on a flipped folder and serves every thread from rows", async () => {
  const { home, threads } = await flippedHome();
  const server = await boot(home);
  expect(server.exitCode, server.output()).toBeNull();
  expect((await server.bots()).flatMap((bot) => (bot.tasks ?? []).map((task) => task.threadId)).sort()).toEqual(threads);
  expect(JSON.parse(readFileSync(join(home, "bots.json"), "utf8")).every((record: { tasks?: unknown; threadsIn?: unknown }) => record.tasks === undefined && record.threadsIn !== undefined)).toBe(true);
  expect(existsSync(join(home, REGISTRY_STOP_FILE))).toBe(false);
  expect(JSON.parse(readFileSync(join(home, "data-format.json"), "utf8")).format, "a flipped folder's marker is 3").toBe(3);
  await server.stop();
}, 180_000);

it("an older database stops the start with exit 78 and one last line; restarts pile nothing up; the doctor's named choice gets back in", async () => {
  const { home, threads, database, generation } = await flippedHome();
  writeGenerationFile(home, { database, generation: generation + 7 }, true);

  const stopped = await boot(home);
  expect(stopped.exitCode, stopped.output()).toBe(REGISTRY_STOP_EXIT_CODE);
  const last = stopped.output().trim().split("\n").at(-1)!;
  expect(last).toMatch(/^OpenMausBot startup failed: the conversation database is 7 changes behind/);
  expect(last).toContain("openmausbot doctor --data --recover registry-keep-rows");
  const stop = readRegistryStop(home)!;
  expect(stop).toMatchObject({ reason: "newer_generation", gap: 7, choices: ["keep-rows"] });

  const listing = () => readdirSync(home).filter((name) => /^(bots|groups|registry)/.test(name)).sort();
  const files = listing();
  for (let restart = 0; restart < 2; restart++) expect((await boot(home)).exitCode).toBe(REGISTRY_STOP_EXIT_CODE);
  expect(readRegistryStop(home)!.id, "the same stop, not a new one per restart").toBe(stop.id);
  expect(listing()).toEqual(files);

  const plain = doctor(home, "--fix");
  expect(plain.report.checks.find((check) => check.id === "registry-stop")).toMatchObject({ status: "problem" });
  expect((await boot(home)).exitCode, "a plain --fix does not choose for the person").toBe(REGISTRY_STOP_EXIT_CODE);

  const chosen = doctor(home, "--recover", "registry-keep-rows");
  expect(chosen.report.checks.find((check) => check.id === "registry-stop")).toMatchObject({ status: "fixed" });
  expect(readRegistryStop(home)).toBeNull();
  expect(readdirSync(home).filter((name) => name.includes(".aside-")), "the generation file it replaced was moved aside").toHaveLength(1);

  const server = await boot(home);
  expect(server.exitCode, server.output()).toBeNull();
  expect((await server.bots()).flatMap((bot) => (bot.tasks ?? []).map((task) => task.threadId)).sort()).toEqual(threads);
  expect(rowsOf(home).filter((row) => !row.deleted).map((row) => row.id).sort()).toEqual(threads);
  await server.stop();
}, 300_000);

it("the active conversation's row is missing (an older database): the start stops, \"keep\" gets the person back in, and it stays in", async () => {
  const { home } = await flippedHome();
  const active = (JSON.parse(readFileSync(join(home, "bots.json"), "utf8")) as { threadId: string }[])[0]!.threadId;
  const db = new DatabaseSync(registryDbPath(home));
  db.prepare("DELETE FROM threads WHERE thread_id = ?").run(active);
  db.close();

  const stopped = await boot(home);
  expect(stopped.exitCode, stopped.output()).toBe(REGISTRY_STOP_EXIT_CODE);
  expect(readRegistryStop(home)).toMatchObject({ reason: "missing_active_thread", choices: ["keep-rows"] });
  expect(stopped.output().trim().split("\n").at(-1)).toContain("openmausbot doctor --data --recover registry-keep-rows");

  expect(doctor(home, "--recover", "registry-keep-rows").report.checks.find((check) => check.id === "registry-stop")).toMatchObject({ status: "fixed" });
  for (let start = 0; start < 2; start++) {
    const server = await boot(home);
    expect(server.exitCode, server.output()).toBeNull();
    const bots = await server.bots();
    expect(bots.length).toBeGreaterThan(0);
    for (const bot of bots) expect((bot.tasks ?? []).map((task) => task.threadId), "every bot's open conversation exists").toContain(bot.threadId);
    await server.stop();
    expect(readRegistryStop(home)).toBeNull();
  }
  expect(rowsOf(home).map((row) => row.id), "the start's own repair made the open conversation again, as a row").toContain(active);
  expect(readGenerationFile(home)?.accepted, "the acceptance ended with the save that wrote the files to match").toBeUndefined();
}, 300_000);
