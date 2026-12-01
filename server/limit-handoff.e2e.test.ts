// A teammate's hand-off stopped by its AI's usage limit, with no backup AI: the Chief hears that it was the limit, when it
// resets and what it can do, and with Continue by itself on it is woken in its own conversation once that limit resets.
// The limit clock hook shortens the minute after a reset to a second, so the wake is watched without waiting.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";

const LIMIT_LINE = "stopped on a teammate's AI usage limit";
const BRIEF = "CHECK_THE_FIXTURE_REPORT_7L";

const jsonLines = (path: string): any[] => existsSync(path)
  ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

/** A Chief on Claude hands work to a specialist on a second Claude sign-in ("helper") whose limit is reached. */
async function withLimitedHandoff(setup: { continueAfterLimit: boolean; chief: unknown[]; sameSubscriptionBackup?: boolean; second?: boolean }, check: (fixture: {
  api: (method: string, path: string, body?: unknown) => Promise<any>;
  control: (...args: string[]) => Promise<any>;
  dataDir: string; chief: any; specialist: any; second?: any; limit: () => number; lift: () => void; turns: () => any[];
}) => Promise<void>) {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { dataDir, url, logPath } = fixture.info;
  const planPath = join(dataDir, "room-plan.json");
  const limitedFile = join(dataDir, "helper-limited.json");
  const usageFile = join(dataDir, "plan-usage.json");
  let server: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
    });
    const result: any = await response.json();
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const control = async (...args: string[]) => await runControlOmb([...args, "--url", url]) as any;
  try {
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.instances.helper = { ...config.instances.claude, displayName: "Helper Claude",
      environment: { ...config.instances.claude.environment, FAKE_CLAUDE_LIMITED_FILE: limitedFile } };
    if (setup.sameSubscriptionBackup) config.instances.helperWork = { ...config.instances.helper, displayName: "Second Helper sign-in" };
    if (setup.continueAfterLimit) config.features = { ...config.features, continueAfterLimit: true };
    writeFileSync(configPath, JSON.stringify(config));
    // No engine reports usage here: what the server knows of the limit comes from the refusal itself.
    writeFileSync(usageFile, JSON.stringify({ providers: [] }));
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, [
      "--experimental-strip-types", "--import", new URL("./testing/limit-clock-hooks.mjs", import.meta.url).href, fileURLToPath(new URL("./index.ts", import.meta.url)),
    ], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), OMB_TEST_LIMIT_CLOCK: "1", OMB_TEST_PLAN_USAGE_FILE: usageFile },
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 30_000 }).toBe(true);
    // The starter Chief would answer a failed run with a turn of its own; stepped down, only the turns under test run.
    const { bots } = await api("GET", "/api/bots") as { bots: Array<{ id: string; chiefOfStaff?: boolean }> };
    await api("PATCH", `/api/bots/${bots.find((bot) => bot.chiefOfStaff)!.id}`, { chiefOfStaff: false });
    const { bot: chief } = await control("new-bot", "--name", "Limit Chief", "--section", "Leadership");
    const { bot: specialist } = await control("new-bot", "--name", "Limit specialist", "--section", "Engineering");
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true });
    const own = (await api("GET", "/api/bots")).bots.find((entry: any) => entry.id === specialist.id).modelSelection;
    await api("PATCH", `/api/bots/${specialist.id}/tasks/${specialist.activeTaskId}`, { modelSelection: { ...own, instanceId: "helper" }, updateBotDefault: true });
    const second = setup.second ? (await control("new-bot", "--name", "Second specialist", "--section", "Engineering")).bot : undefined;
    if (second) await api("PATCH", `/api/bots/${second.id}/tasks/${second.activeTaskId}`, { modelSelection: { ...own, instanceId: "helper" }, updateBotDefault: true });
    // A backup on another sign-in of the same plan may never take over: the refusal comes back from the dispatch itself.
    if (setup.sameSubscriptionBackup) await api("PATCH", `/api/bots/${specialist.id}`, { fallback: [{ instanceId: "helperWork", model: own.model }] });
    writeFileSync(planPath, JSON.stringify({
      [chief.id]: { turns: [
        { steps: [{ arguments: { bot_ids: second ? [specialist.id, second.id] : [specialist.id], request_key: "limit-check", message: BRIEF } }], reply: "Assigned the check" },
        ...setup.chief,
      ] },
      [specialist.id]: { turns: [{ reply: "never reached: the limit refuses the turn first" }] },
      ...(second ? { [second.id]: { turns: [{ reply: "never reached: the limit refuses the turn first" }] } } : {}),
    }));
    // The window starts when the test arms it, right before its request, so the fixture's own setup never uses it up.
    const limit = () => {
      const resetsAt = Math.floor(Date.now() / 1000) + 20;
      writeFileSync(limitedFile, JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt }));
      return resetsAt;
    };
    await check({ api, control, dataDir, chief, specialist, second, limit, lift: () => rmSync(limitedFile, { force: true }), turns: () => jsonLines(`${planPath}.evidence.jsonl`) });
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    console.info(JSON.stringify({ logPath, fixtureRemoved: !existsSync(dataDir) }));
  }
}

async function failedHandoff(dataDir: string, botId: string) {
  await expect.poll(() => readHandoffs(dataDir).find((node) => node.botId === botId)?.status, { timeout: 60_000 }).toBe("failed");
  return readHandoffs(dataDir).find((node) => node.botId === botId)!;
}
const chiefSaid = async (api: (method: string, path: string) => Promise<any>, chief: any, text: string) =>
  ((await api("GET", `/api/threads/${chief.activeTaskId}/messages?limit=200`)).messages as any[])
    .some((message) => message.role === "bot" && message.kind === "text" && message.text === text);

it("the Chief hears its teammate stopped on the usage limit, and with Continue by itself on is woken once that limit resets", async () => {
  await withLimitedHandoff({ continueAfterLimit: true, chief: [
    { expectContextIncludes: [LIMIT_LINE, "@Limit specialist (resets", "picks it up again by itself once that limit resets"], reply: "Chief heard about the limit" },
    { expectContextIncludes: ["Limit specialist stopped on Helper Claude's usage limit", "hand the rest back to Limit specialist"], reply: "Chief picked the work back up" },
  ] }, async ({ api, control, dataDir, chief, specialist, limit, lift }) => {
    const resetsAt = limit();
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Ask Engineering to check the fixture report.");
    await failedHandoff(dataDir, specialist.id);
    await expect.poll(() => chiefSaid(api, chief, "Chief heard about the limit"), { timeout: 30_000 }).toBe(true);
    const wake = (await api("GET", "/api/routines")).routines.filter((routine: any) => routine.sourceThreadId === chief.activeTaskId);
    expect(wake).toEqual([expect.objectContaining({ name: "Pick up “Ask Engineering to check the fixture report.”",
      enabled: true, schedule: expect.objectContaining({ type: "limit_reset", engine: "helper", repeat: "once" }) })]);
    expect(wake[0].nextRunAt).toBeGreaterThanOrEqual(resetsAt * 1000);
    lift();
    await expect.poll(async () => (await api("GET", "/api/routines")).runs.find((run: any) => run.routineId === wake[0].id)?.status, { timeout: 60_000 }).toBe("completed");
    expect(await chiefSaid(api, chief, "Chief picked the work back up")).toBe(true);
  });
}, 180_000);

it("with Continue by itself off, the Chief still hears it was the usage limit, and nothing is set up for the reset", async () => {
  await withLimitedHandoff({ continueAfterLimit: false, chief: [
    { expectContextIncludes: [LIMIT_LINE, "@Limit specialist (resets", "otherwise tell"], reply: "Chief heard about the limit" },
  ] }, async ({ api, control, dataDir, chief, specialist, limit, turns }) => {
    limit();
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Ask Engineering to check the fixture report.");
    await failedHandoff(dataDir, specialist.id);
    await expect.poll(() => chiefSaid(api, chief, "Chief heard about the limit"), { timeout: 30_000 }).toBe(true);
    expect(JSON.stringify(turns().filter((turn) => turn.botId === chief.id))).not.toContain("picks it up again by itself");
    expect((await api("GET", "/api/routines")).routines).toEqual([]);
  });
}, 180_000);

it("a teammate whose backup is another sign-in of the same plan is refused at dispatch, and the Chief still hears it was the usage limit", async () => {
  await withLimitedHandoff({ continueAfterLimit: true, sameSubscriptionBackup: true, chief: [
    { expectContextIncludes: [LIMIT_LINE, "@Limit specialist (resets", "picks it up again by itself once that limit resets"], reply: "Chief heard about the limit" },
  ] }, async ({ api, control, dataDir, chief, specialist, limit }) => {
    limit();
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Ask Engineering to check the fixture report.");
    await failedHandoff(dataDir, specialist.id);
    await expect.poll(() => chiefSaid(api, chief, "Chief heard about the limit"), { timeout: 30_000 }).toBe(true);
    expect((await api("GET", "/api/routines")).routines.map((routine: any) => routine.schedule))
      .toEqual([expect.objectContaining({ type: "limit_reset", engine: "helper", repeat: "once" })]);
  });
}, 180_000);

it("the person's Stop of the Chief's conversation ends the wake Continue by itself set up there", async () => {
  await withLimitedHandoff({ continueAfterLimit: true, chief: [
    { gateFile: "/nonexistent/never-opens", reply: "never sent: the person stops this turn" },
  ] }, async ({ api, control, dataDir, chief, specialist, limit }) => {
    limit();
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Ask Engineering to check the fixture report.");
    await failedHandoff(dataDir, specialist.id);
    const wakes = async () => ((await api("GET", "/api/routines")).routines as any[]).filter((routine) => routine.sourceThreadId === chief.activeTaskId).map((routine) => routine.name);
    await expect.poll(wakes, { timeout: 30_000 }).toEqual(["Pick up “Ask Engineering to check the fixture report.”"]);
    await expect.poll(async () => (await api("GET", "/api/bots")).bots.find((bot: any) => bot.id === chief.id).tasks
      .find((task: any) => task.threadId === chief.activeTaskId).busy, { timeout: 30_000 }).toBe(true);
    await api("POST", `/api/bots/${chief.id}/interrupt`, { threadId: chief.activeTaskId });
    await expect.poll(wakes, { timeout: 10_000 }).toEqual([]);
  });
}, 180_000);

it("two teammates on the same AI stopped by its limit together wake the Chief once", async () => {
  await withLimitedHandoff({ continueAfterLimit: true, second: true, chief: [
    { expectContextIncludes: [LIMIT_LINE, "@Limit specialist (resets", "@Second specialist (resets"], reply: "Chief heard about both" },
  ] }, async ({ api, control, dataDir, chief, specialist, second, limit }) => {
    limit();
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Ask Engineering to check the fixture report.");
    await failedHandoff(dataDir, specialist.id);
    await failedHandoff(dataDir, second.id);
    await expect.poll(() => chiefSaid(api, chief, "Chief heard about both"), { timeout: 30_000 }).toBe(true);
    expect((await api("GET", "/api/routines")).routines.map((routine: any) => [routine.name, routine.schedule.engine]))
      .toEqual([["Pick up “Ask Engineering to check the fixture report.”", "helper"]]);
  });
}, 180_000);
