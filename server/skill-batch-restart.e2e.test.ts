import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { cloudPairingSignature } from "./cloud-home.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { markLeftBehind } from "./testing/cloud-left-behind.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOST = "omb-t-0123456789ab.fly.dev";
const secret = randomBytes(32).toString("base64url");

it("recovers a partially reviewed skill batch through real server restarts and resumes it once", async () => {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_VERSION: "2.1.284" }, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir, logPath, planPath } = { ...fixture.info, planPath: join(fixture.info.dataDir, "room-plan.json") };
  const port = Number(new URL(url).port);
  const names = ["restart-import-one", "restart-import-two", "restart-import-three"];
  const skillMd = (name: string) => `---\nname: ${name}\ndescription: Verifies ${name} after restart.\n---\n\n# ${name}\n\nUse only the reviewed fixture steps.\n`;
  const source = (index: number) => `https://raw.githubusercontent.com/fixture/skills/main/skill-${index + 1}/SKILL.md`;
  const repoFiles = Object.fromEntries(names.map((name, index) => [`skill-${index + 1}/SKILL.md`, skillMd(name)]));
  const fetchLog = join(dataDir, "github-requests.jsonl");
  const hook = join(dataDir, "skill-batch-github.mjs");
  try { writeFileSync(hook, `
import { appendFileSync } from "node:fs";
import { fakeGitHub } from ${JSON.stringify(pathToFileURL(join(ROOT, "server/testing/fake-github.ts")).href)};
const realFetch = globalThis.fetch;
const github = fakeGitHub({ "fixture/skills": ${JSON.stringify(repoFiles)} }, { passThrough: (input, init) => {
  const url = new URL(String(input));
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
  throw new Error("External network is disabled in the skill batch restart fixture: " + url);
} });
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.hostname === "api.github.com" || url.hostname === "raw.githubusercontent.com") {
    appendFileSync(${JSON.stringify(fetchLog)}, JSON.stringify({ pid: process.pid, url: String(input) }) + "\\n");
  }
  return github.fetch(input, init);
};
`); } catch (error) { await fixture.close(); throw error; }

  let child: ChildProcess | undefined;
  let owner = "";
  const pids: number[] = [];
  const restarts: Array<{ phase: string; from: number; to: number }> = [];
  const evidence: Record<string, unknown> = { url, dataDir, logPath, fixturePid: fixture.info.pid, pids, restarts };
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(url + path, {
      method, headers: {
        host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https", origin: `https://${HOST}`,
        "content-type": "application/json", ...(owner ? { authorization: `Bearer ${owner}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  };
  const pairOwner = async () => {
    const body = JSON.stringify({ label: "OpenMausBot batch restart fixture", ttlSeconds: 300 });
    const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
    const granted = await fetch(`${url}/api/cloud/pairing`, { method: "POST", headers: {
      host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https", "content-type": "application/json",
      "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce,
      "x-omb-cloud-signature": `v1=${cloudPairingSignature(secret, timestamp, nonce, body)}`,
    }, body });
    expect(granted.status).toBe(200);
    const { code } = await granted.json() as { code: string };
    owner = (await api("POST", "/api/auth/pair", { code })).token;
  };
  const start = async () => {
    const env = {
      ...verificationServerEnvironment({ FAKE_CLAUDE_VERSION: "2.1.284" }, dataDir, port),
      OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93",
      OMB_CLOUD_ADMIN_URL: "https://cloud.example.test", OMB_CLOUD_BOOTSTRAP_SECRET: secret,
      OMB_PUBLIC_URL: `https://${HOST}`,
    };
    const log = openSync(logPath, "a", 0o600);
    child = spawn(process.execPath, ["--experimental-strip-types", "--import", pathToFileURL(hook).href, ...verificationServerArgs(env)], {
      cwd: ROOT, env, stdio: ["ignore", log, log],
    });
    closeSync(log);
    pids.push(child.pid!);
    await expect.poll(async () => {
      expect(child?.exitCode, `server exited; see ${logPath}`).toBeNull();
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; }
      catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
  };
  const stop = async () => {
    await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
    child = undefined;
  };
  const restart = async (phase: string) => {
    const from = child!.pid!;
    await stop();
    await start();
    restarts.push({ phase, from, to: child!.pid! });
  };
  const providerTurns = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[];
  const manifest = (botId: string) => JSON.parse(readFileSync(join(dataDir, "skill-state", botId, "skills.json"), "utf8")) as Record<string, any>;
  const stagedIds = (botId: string) => Object.keys(JSON.parse(readFileSync(join(dataDir, "skill-state", botId, "staged.json"), "utf8")).writes);

  try {
    await waitForExit(fixture.child, { signal: "SIGTERM", graceMs: 15_000 });
    await start();
    await pairOwner();
    await api("PATCH", "/api/config", { features: { skillAuthoring: true } });
    const bot = (await api("POST", "/api/bots", { name: "Batch restart" }, 201)).bot;
    const threadId = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Guest batch" }, 201)).task.threadId;
    const setupPid = child!.pid!;
    await stop();
    markLeftBehind(dataDir, { threadIds: [threadId] });
    await start();
    restarts.push({ phase: "guest thread fixture setup", from: setupPid, to: child!.pid! });
    const batchCard = async () => (await messages(threadId)).find((message) => message.card?.skillBatch)?.card;
    const plan = {
      [bot.id]: { turns: [
        { steps: [{ tool: "skill_manage", expectError: false, arguments: {
          action: "batch", skills: names.map((_, index) => ({ action: "import", source: source(index) })),
        } }], reply: "BATCH_PROPOSED" },
        { reply: "BATCH_RESUMED_AFTER_RESTART" },
      ] },
    };
    writeFileSync(planPath, JSON.stringify(plan));
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "Install the three reviewed fixture skills." }, 202);
    try {
      await expect.poll(() => providerTurns().length, { timeout: 40_000 }).toBe(1);
    } catch (error) {
      try {
        evidence.initialTurnDebug = {
          messages: await messages(threadId),
          bots: (await api("GET", "/api/bots")).bots,
          githubRequests: existsSync(fetchLog) ? readFileSync(fetchLog, "utf8") : "",
        };
      } catch (diagnostics) {
        console.warn("could not collect skill batch restart diagnostics", diagnostics);
      }
      throw error;
    }
    const proposed = await batchCard();
    expect(proposed.skillBatch.items.map((item: any) => item.status)).toEqual(["pending", "pending", "pending"]);
    const hashes = Object.fromEntries(proposed.skillBatch.items.map((item: any) => [item.stagedId, item.sha256]));
    const ids = proposed.skillBatch.items.map((item: any) => item.stagedId) as string[];
    expect(stagedIds(bot.id).sort()).toEqual([...ids].sort());

    await restart("pending batch");
    expect(providerTurns()).toHaveLength(1);
    expect((await batchCard()).skillBatch.items.map((item: any) => item.status)).toEqual(["pending", "pending", "pending"]);
    expect(stagedIds(bot.id).sort()).toEqual([...ids].sort());

    const partialResponse = await api("POST", `/api/threads/${threadId}/respond`, {
      requestId: proposed.requestId, behavior: "allow",
      skillDecisions: { [ids[0]!]: "allow" }, reviewedSha256ByStage: hashes,
    });
    expect(partialResponse).toMatchObject({ ok: true, outcome: "allowed-once" });
    expect((await batchCard()).skillBatch.items.map((item: any) => item.status)).toEqual(["applied", "pending", "pending"]);
    expect(stagedIds(bot.id).sort()).toEqual([ids[1]!, ids[2]!].sort());
    const firstApplied = manifest(bot.id)[names[0]!];
    expect(firstApplied).toMatchObject({ appliedStageId: ids[0], enabled: true });
    expect(providerTurns()).toHaveLength(1);

    await restart("first item applied, two pending");
    expect(providerTurns()).toHaveLength(1);
    expect((await batchCard()).skillBatch.items.map((item: any) => item.status)).toEqual(["applied", "pending", "pending"]);
    expect(manifest(bot.id)[names[0]!]).toEqual(firstApplied);
    expect(stagedIds(bot.id).sort()).toEqual([ids[1]!, ids[2]!].sort());

    const finalResponse = await api("POST", `/api/threads/${threadId}/respond`, {
      requestId: proposed.requestId, behavior: "allow",
      skillDecisions: { [ids[1]!]: "allow", [ids[2]!]: "deny" }, reviewedSha256ByStage: hashes,
    });
    expect(finalResponse).toMatchObject({ ok: true, outcome: "allowed-once" });
    await expect.poll(() => providerTurns().length, { timeout: 25_000 }).toBe(2);
    await expect.poll(async () => (await messages(threadId)).filter((message) => message.text === "BATCH_RESUMED_AFTER_RESTART")).toHaveLength(1);
    const completed = await batchCard();
    expect(completed).toMatchObject({ answered: "allow", options: [] });
    expect(completed.skillBatch).toMatchObject({ decisionVersion: 2, resumed: true });
    expect(completed.skillBatch.items.map((item: any) => item.status)).toEqual(["applied", "applied", "rejected"]);
    expect(stagedIds(bot.id)).toEqual([]);
    expect(manifest(bot.id)[names[0]!]).toEqual(firstApplied);
    expect((await api("GET", `/api/bots/${bot.id}/skills/${names[0]}`)).text).toBe(skillMd(names[0]!));
    expect((await api("GET", `/api/bots/${bot.id}/skills/${names[1]}`)).text).toBe(skillMd(names[1]!));
    await api("GET", `/api/bots/${bot.id}/skills/${names[2]}`, undefined, 404);
    const resumedTurn = providerTurns()[1]!;
    expect(JSON.stringify(resumedTurn.prompt)).toContain(`Skill batch ${proposed.skillBatch.batchId}: 2 applied, 1 rejected, 0 failed, 0 pending.`);

    const duplicate = await api("POST", `/api/threads/${threadId}/respond`, {
      requestId: proposed.requestId, behavior: "allow",
      skillDecisions: { [ids[1]!]: "allow" }, reviewedSha256ByStage: hashes,
    });
    expect(duplicate).toMatchObject({ ok: true, outcome: "allowed-once", alreadySettled: true });
    expect(providerTurns()).toHaveLength(2);
    expect(manifest(bot.id)[names[0]!]).toEqual(firstApplied);
    expect((await batchCard()).skillBatch.decisionVersion).toBe(2);

    await restart("completed and resumed batch");
    expect(providerTurns()).toHaveLength(2);
    expect((await batchCard()).skillBatch).toMatchObject({ decisionVersion: 2, resumed: true });
    expect(manifest(bot.id)[names[0]!]).toEqual(firstApplied);
    expect(stagedIds(bot.id)).toEqual([]);
    expect((await messages(threadId)).filter((message) => message.text === "BATCH_RESUMED_AFTER_RESTART")).toHaveLength(1);

    const githubRequests = readFileSync(fetchLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    expect(githubRequests.length).toBeGreaterThan(0);
    expect(githubRequests.every((request) => request.url.startsWith("https://api.github.com/repos/fixture/skills/") || request.url.startsWith("https://raw.githubusercontent.com/fixture/skills/"))).toBe(true);
    Object.assign(evidence, {
      partialResponse, finalResponse, duplicate,
      finalItems: (await batchCard()).skillBatch.items.map((item: any) => ({ name: item.name, status: item.status, stagedId: item.stagedId })),
      providerTurns: providerTurns().map((turn) => ({ resumed: turn.resumed, reply: turn.reply, prompt: String(turn.prompt).slice(-500) })),
      githubRequests,
      firstAppliedUnchanged: manifest(bot.id)[names[0]!],
    });
  } finally {
    await stop();
    await waitForExit(fixture.child, { signal: "SIGTERM", graceMs: 15_000 });
    const evidencePath = `${logPath}.skill-batch-restart.json`;
    try { writeFileSync(evidencePath, JSON.stringify(evidence, null, 2)); }
    catch (error) { console.warn("could not write skill batch restart evidence", error); }
    await fixture.close();
    console.info(JSON.stringify({ evidencePath, logPath, pids, restarts, fixtureRemoved: !existsSync(dataDir) }));
  }
}, 180_000);
