// A real server and the real injected agents proxy; only the provider's planning is scripted (room-handoff-agent).
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import { serverVersion } from "./environment.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { readRegistry, writeRegistry } from "./testing/registry.ts";

let fixture: VerificationServer;
let child: ChildProcess | undefined;
let url: string;
let dataDir: string;
let planPath: string;
let bot: { id: string; threadId: string };
const plans: Record<string, { script: unknown[] }> = {};

const api = async (method: string, path: string, body?: unknown, status = 200, token?: string) => {
  const response = await fetch(url + path, {
    method, headers: { "content-type": "application/json", origin: url, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(result).slice(0, 400)}`).toBe(status);
  return result;
};
const providerTurns = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
  ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const step = (args: Record<string, unknown>, expectError = false) => ({ tool: "app_settings", arguments: args, expectError });
const results = (turn: any) => turn.evidence.filter((entry: any) => entry.step).map((entry: any) => ({
  isError: Boolean(entry.response.error || entry.response.result?.isError),
  text: (entry.response.result?.content ?? []).map((part: any) => part.text).join("\n") || JSON.stringify(entry.response.error ?? null),
}));
const idle = () => expect.poll(async () => (await api("GET", "/api/bots")).bots.every((one: any) => !one.busy), { timeout: 20_000 }).toBe(true);
const run = async (key: string, steps: unknown[], reply = `Done: ${key}`) => {
  plans[bot.id]!.script.push({ key, match: [key], steps, reply, timeoutMs: 30_000 });
  writeFileSync(planPath, JSON.stringify(plans));
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${key}: is anything wrong with my setup?` }, 202);
  let turn: any;
  await expect.poll(() => (turn = providerTurns().find((candidate) => candidate.planKey === key)) !== undefined, { timeout: 30_000 }).toBe(true);
  await idle();
  return results(turn);
};

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  ({ url, dataDir } = fixture.info);
  planPath = join(dataDir, "room-plan.json");
  const created = (await api("POST", "/api/bots", { name: "Helper" }, 201)).bot;
  bot = { id: created.id, threadId: created.threadId };
  plans[bot.id] = { script: [] };
  writeFileSync(planPath, JSON.stringify(plans));

  // Fixture setup, not a production grant: the stopped fixture's own bot is put on Full access on disk.
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  const saved = readRegistry(dataDir).bots;
  const helper = saved.find((one: any) => one.id === bot.id);
  helper.approvalMode = "full"; helper.autoApprove = false;
  for (const task of helper.tasks) { task.approvalMode = "full"; task.autoApprove = false; }
  writeRegistry(dataDir, { bots: saved });
  const env = { ...verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), OMB_APP_VERSION: serverVersion() };
  const log = openSync(fixture.info.logPath, "a", 0o600);
  child = spawn(process.execPath, verificationServerArgs(env), { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", log, log] });
  closeSync(log);
  for (const deadline = Date.now() + 20_000; ;) {
    if (child.exitCode !== null) throw new Error(`restarted server exited; see ${fixture.info.logPath}`);
    try { if ((await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) })).ok) break; } catch {}
    if (Date.now() > deadline) throw new Error(`restarted server did not start; see ${fixture.info.logPath}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}, 90_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  await fixture?.close();
});

it("about gives this version's docs and guide, and doctor only looks", async () => {
  const configBefore = readFileSync(join(dataDir, "config.json"), "utf8");
  const backups = () => (existsSync(join(dataDir, "doctor-backups")) ? readdirSync(join(dataDir, "doctor-backups")) : []);
  const backupsBefore = backups();
  const [about, doctor] = await run("ON", [step({ action: "about" }), step({ action: "doctor" })]);
  expect(about.isError).toBe(false);
  expect(about.text).toMatch(new RegExp(`^This is OpenMausBot ${serverVersion().replace(/\./g, "\\.")}\\.`));
  expect(about.text).toContain("## Where a question goes");
  expect(about.text).not.toContain("~/.openmausbot");
  expect(doctor.isError).toBe(false);
  expect(doctor.text).toMatch(/^Setup check of OpenMausBot .+ It only looked: nothing was changed\./);
  expect(doctor.text).toMatch(/\[(ok|problem)\] AI engines: /);
  expect(doctor.text).toMatch(/\[(ok|problem)\] Data folder: /);
  expect(readFileSync(join(dataDir, "config.json"), "utf8")).toBe(configBefore);
  expect(backups(), "the server's own start-up doctor may have kept copies; this check adds none").toEqual(backupsBefore);
}, 60_000);
