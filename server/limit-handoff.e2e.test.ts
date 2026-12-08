// A teammate's hand-off stopped by its AI's usage limit, with no backup AI: the Chief hears that it was the limit, when it
// resets and what it can do, and with Continue by itself on it is woken in its own conversation once that limit resets.
// The limit clock hook shortens the minute after a reset to a second, and the resume clock moves the server past the
// reset, so the wake is watched without waiting.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { readHandoffs } from "./testing/handoff-rows.ts";

const LIMIT_LINE = "stopped on a teammate's AI usage limit";
const BRIEF = "CHECK_THE_FIXTURE_REPORT_7L";

const jsonLines = (path: string): any[] => existsSync(path)
  ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

/** A Chief on Claude hands work to a specialist on a second Claude sign-in ("helper") whose limit is reached. */
async function withLimitedHandoff(setup: { continueAfterLimit: boolean; chief: unknown[]; sameSubscriptionBackup?: boolean }, check: (fixture: {
  api: (method: string, path: string, body?: unknown) => Promise<any>;
  control: (...args: string[]) => Promise<any>;
  dataDir: string; chief: any; specialist: any; limit: () => number; lift: () => void; turns: () => any[];
  passReset: (resetsAt: number) => Promise<void>;
}) => Promise<void>) {
  // No engine reports usage here: what the server knows of the limit comes from the refusal itself.
  const usageDir = mkdtempSync(join(tmpdir(), "omb-limit-handoff-usage-"));
  const usageFile = join(usageDir, "plan-usage.json");
  writeFileSync(usageFile, JSON.stringify({ providers: [] }));
  // The engines under test are in config.json before the server's one start.
  const fixture = await launchVerificationServer({ OMB_TEST_LIMIT_CLOCK: "1", OMB_TEST_RESUME_CLOCK: "1", OMB_TEST_PLAN_USAGE_FILE: usageFile },
    undefined, undefined, undefined, undefined, { scripted: true }, [], undefined, undefined, (config, dataDir) => {
      config.instances.helper = { ...config.instances.claude, displayName: "Helper Claude",
        environment: { ...config.instances.claude.environment, FAKE_CLAUDE_LIMITED_FILE: join(dataDir, "helper-limited.json") } };
      if (setup.sameSubscriptionBackup) config.instances.helperWork = { ...config.instances.helper, displayName: "Second Helper sign-in" };
      if (setup.continueAfterLimit) config.features = { ...config.features, continueAfterLimit: true };
    });
  const { dataDir, url, logPath } = fixture.info;
  const planPath = join(dataDir, "room-plan.json");
  const limitedFile = join(dataDir, "helper-limited.json");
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
    // The starter Chief would answer a failed run with a turn of its own; stepped down, only the turns under test run.
    const { bots } = await api("GET", "/api/bots") as { bots: Array<{ id: string; chiefOfStaff?: boolean }> };
    const starter = bots.find((bot) => bot.chiefOfStaff)!;
    await api("PATCH", `/api/bots/${starter.id}`, { chiefOfStaff: false });
    const { bot: chief } = await control("new-bot", "--name", "Limit Chief", "--section", "Leadership");
    const { bot: specialist } = await control("new-bot", "--name", "Limit specialist", "--section", "Engineering");
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, managedSections: ["Engineering"], acknowledgePeerScope: true });
    const own = (await api("GET", "/api/bots")).bots.find((entry: any) => entry.id === specialist.id).modelSelection;
    await api("PATCH", `/api/bots/${specialist.id}/tasks/${specialist.activeTaskId}`, { modelSelection: { ...own, instanceId: "helper" }, updateBotDefault: true });
    // A backup on another sign-in of the same plan may never take over: the refusal comes back from the dispatch itself.
    if (setup.sameSubscriptionBackup) await api("PATCH", `/api/bots/${specialist.id}`, { fallback: [{ instanceId: "helperWork", model: own.model }] });
    writeFileSync(planPath, JSON.stringify({
      [chief.id]: { turns: [
        { steps: [{ arguments: { bot_ids: [specialist.id], request_key: "limit-check", message: BRIEF } }], reply: "Assigned the check" },
        ...setup.chief,
      ] },
      [specialist.id]: { turns: [{ reply: "never reached: the limit refuses the turn first" }] },
    }));
    // The window starts when the test arms it, right before its request, so the fixture's own setup never uses it up.
    const limit = () => {
      const resetsAt = Math.floor(Date.now() / 1000) + 20;
      writeFileSync(limitedFile, JSON.stringify({ status: "rejected", rateLimitType: "five_hour", resetsAt }));
      return resetsAt;
    };
    // Moves the server's clock past the reset (server/testing/resume-clock-hooks.mjs), as server/limit-reset.e2e.test.ts does.
    const passReset = async (resetsAt: number) => {
      writeFileSync(join(dataDir, "resume-clock-ms"), String(Math.max(0, resetsAt * 1000 + 1_500 - Date.now())));
      // The hook reads the file every 20 ms.
      await new Promise((resolve) => setTimeout(resolve, 200));
      // A timer set before the jump fires when it was due; any routine change makes the scheduler look at the clock
      // again, as its minute's clock check after a wake does (server/due-timer.ts). An idle starter's off routine.
      await api("POST", "/api/routines", { name: "Clock check", prompt: "Nothing.", botId: starter.id, enabled: false,
        schedule: { type: "cron", expression: "0 7 * * *", timeZone: "Europe/London" } });
    };
    await check({ api, control, dataDir, chief, specialist, limit, lift: () => rmSync(limitedFile, { force: true }), passReset,
      turns: () => jsonLines(`${planPath}.evidence.jsonl`) });
  } finally {
    await fixture.close();
    rmSync(usageDir, { recursive: true, force: true });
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
  ] }, async ({ api, control, dataDir, chief, specialist, limit, lift, passReset }) => {
    const resetsAt = limit();
    await control("send", "--bot", chief.id, "--task", chief.activeTaskId, "--text", "Ask Engineering to check the fixture report.");
    await failedHandoff(dataDir, specialist.id);
    await expect.poll(() => chiefSaid(api, chief, "Chief heard about the limit"), { timeout: 30_000 }).toBe(true);
    const wake = (await api("GET", "/api/routines")).routines.filter((routine: any) => routine.sourceThreadId === chief.activeTaskId);
    expect(wake).toEqual([expect.objectContaining({ name: "Pick up “Ask Engineering to check the fixture report.”",
      enabled: true, schedule: expect.objectContaining({ type: "limit_reset", engine: "helper", repeat: "once" }) })]);
    expect(wake[0].nextRunAt).toBeGreaterThanOrEqual(resetsAt * 1000);
    lift();
    await passReset(resetsAt);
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
