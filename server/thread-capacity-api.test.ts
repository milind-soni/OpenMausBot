// Real provider processes with independent per-thread gates, under the disposable-home launcher.
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { openSse } from "./testing/sse.ts";

describe("per-bot thread capacity through an isolated HTTP fixture", () => {
  let fixture: VerificationServer;
  let model: string;
  const evidence: unknown[] = [];
  const sockets: Socket[] = [];
  const projectDirs: string[] = [];

  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method,
      headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = { status: response.status, body: await response.json() as any };
    evidence.push({ method, path, body, result });
    return result;
  };
  const botState = async (botId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId);
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages as any[];
  const threadFile = (threadId: string, extension: string) => join(fixture.info.dataDir, `${threadId}.${extension}`);
  const dump = async (threadId: string) => {
    let snapshot: any;
    await expect.poll(() => {
      try {
        // The CLI writes from another process: existence alone can observe an empty or partial file.
        snapshot = JSON.parse(readFileSync(threadFile(threadId, "json"), "utf8"));
        return true;
      } catch (error) {
        if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    }, { timeout: 15_000 }).toBe(true);
    return snapshot;
  };
  const finish = (threadId: string) => writeFileSync(threadFile(threadId, "gate"), "finish this isolated turn");
  const busyThreads = async (botId: string) => (await botState(botId)).tasks.filter((task: any) => task.busy).map((task: any) => task.threadId) as string[];
  const send = (botId: string, threadId: string, text: string, sendId?: string) => api("POST", `/api/bots/${botId}/messages`, { threadId, text, sendId });
  const limit = async (maxConcurrentPerBot: number) => {
    const result = await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot } });
    expect(result.status).toBe(200);
    expect(result.body.threads).toEqual({ maxConcurrentPerBot });
    return result;
  };
  const botWithThreads = async (count: number) => {
    const created = await api("POST", "/api/bots", { name: "Capacity fixture", modelSelection: { instanceId: "claude", model } });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    const threads = [bot.threadId as string];
    for (let i = 1; i < count; i++) {
      const createdTask = await api("POST", `/api/bots/${bot.id}/tasks`, { title: `Capacity thread ${i + 1}` });
      expect(createdTask.status).toBe(201);
      threads.push(createdTask.body.task.threadId);
    }
    return { botId: bot.id as string, threads };
  };
  const capabilityStatus = async (launched: any) => {
    const response = await fetch(`${fixture.info.url}/api/internal/agents`, {
      headers: { authorization: `Bearer ${launched.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN}` },
    });
    await response.arrayBuffer();
    evidence.push({ authority: "existing provider capability", path: "/api/internal/agents", status: response.status, pid: launched.pid });
    return response.status;
  };
  const permission = async (threadId: string, requestId: string) => {
    const launched = await dump(threadId);
    const socket = connect(launched.askSocket);
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const answers: any[] = [];
    createInterface({ input: socket }).on("line", (line) => answers.push(JSON.parse(line)));
    socket.write(`${JSON.stringify({ t: "ask", id: requestId, kind: "permission", tool: "Bash", input: { command: "ls -la ./dist" } })}\n`);
    return answers;
  };

  // One server for all: every test has bots, threads and gates of its own and sets the limit it needs.
  beforeAll(async () => {
    // The gated fake goes into the configuration before the first start: set through the API afterwards, the server set
    // Claude up a second time. The clock makes a routine that waits for a slot look again every 250 ms, not every 10 s.
    fixture = await launchVerificationServer({ ...process.env, OMB_TEST_LIMIT_CLOCK: "1" }, undefined, undefined, undefined, undefined, undefined, [], undefined, undefined,
      (config, dataDir) => {
        const wrapper = join(dataDir, "capacity-claude.mjs");
        writeFileSync(wrapper, [
          "#!/usr/bin/env node",
          'import { basename, join } from "node:path";',
          'const thread = basename(process.cwd());',
          'process.env.FAKE_CLAUDE_MODE = "slow";',
          'process.env.OMB_FIXTURE_CWD = process.cwd();',
          'process.env.OMB_FIXTURE_LAUNCHED_AT = String(Date.now());',
          `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(${JSON.stringify(dataDir)}, thread + ".gate");`,
          `process.env.FAKE_CLAUDE_DUMP = join(${JSON.stringify(dataDir)}, thread + ".json");`,
          `await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-claude-cli.ts")).href)});`,
        ].join("\n"), { mode: 0o700 });
        config.instances.claude.config.cli = wrapper;
      });
    const instance = (await api("GET", "/api/instances")).body.instances.find((candidate: any) => candidate.instanceId === "claude");
    model = instance.models.options[0].id;
  }, 30_000);

  afterAll(async () => {
    if (!fixture) return;
    const evidencePath = `${fixture.info.logPath}.capacity.json`;
    writeFileSync(evidencePath, JSON.stringify({ fixture: fixture.info, requests: evidence }, null, 2));
    console.info(JSON.stringify({ ...fixture.info, evidencePath }));
    await fixture.close();
    for (const project of projectDirs.splice(0)) await removeTempDir(project);
  });

  beforeEach(async ({ task }) => {
    evidence.push({ test: task.name });
    await limit(3);
  });

  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
  });

  it("keeps a saved limit, runs ten real turns after raising the limit, and safely queues and cancels overflow", async () => {
    expect((await api("GET", "/api/config")).body.threads).toEqual({ maxConcurrentPerBot: 3 });
    for (const maxConcurrentPerBot of [0, 17, 1.5, "2", null]) {
      expect((await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot } })).status).toBe(400);
    }
    expect((await api("GET", "/api/config")).body.threads.maxConcurrentPerBot).toBe(3);
    const { botId, threads } = await botWithThreads(12);
    const firstThree = await Promise.all(threads.slice(0, 3).map((threadId, i) => send(botId, threadId, `ACTIVE_${i}`)));
    expect(firstThree.map((result) => result.status)).toEqual([202, 202, 202]);
    expect(firstThree.every((result) => !result.body.queued)).toBe(true);
    const initialProcesses = await Promise.all(threads.slice(0, 3).map(dump));
    expect(await busyThreads(botId)).toHaveLength(3);
    const fourth = await send(botId, threads[3], "FOURTH_AFTER_RAISE", "capacity_default_fourth");
    expect(fourth.status).toBe(202);
    expect(fourth.body).toMatchObject({ queued: true, reason: "capacity", threadId: threads[3] });
    expect((await messages(threads[3])).filter((message) => message.role === "user")).toEqual([]);
    expect(existsSync(threadFile(threads[3], "json"))).toBe(false);

    await limit(10);
    await dump(threads[3]);
    const rest = await Promise.all(threads.slice(4, 10).map((threadId, i) => send(botId, threadId, `ACTIVE_${i + 4}`)));
    expect(rest.every((result) => result.status === 202 && !result.body.queued)).toBe(true);
    const launched = await Promise.all(threads.slice(0, 10).map(dump));
    expect(new Set(launched.map((entry) => entry.pid)).size).toBe(10);
    expect(new Set(launched.map((entry) => entry.env.OMB_FIXTURE_CWD)).size).toBe(10);
    expect(launched.every((entry) => entry.argv[entry.argv.indexOf("--model") + 1] === model)).toBe(true);
    expect(await busyThreads(botId)).toHaveLength(10);
    for (const process of initialProcesses) expect(await capabilityStatus(process)).toBe(200);
    expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).threads).toEqual({ maxConcurrentPerBot: 10 });
    evidence.push({ simultaneousProviderProcesses: launched.map((entry) => ({ pid: entry.pid, cwd: entry.env.OMB_FIXTURE_CWD })), model });

    const overflow = await send(botId, threads[10], "ELEVENTH_WAITING", "capacity_eleventh_retry");
    expect(overflow.status).toBe(202);
    expect(overflow.body).toMatchObject({ queued: true, reason: "capacity", threadId: threads[10], queueId: expect.any(String) });
    expect((await send(botId, threads[10], "ELEVENTH_WAITING", "capacity_eleventh_retry")).body).toEqual(overflow.body);
    expect((await send(botId, threads[10], "CONFLICTING_RETRY", "capacity_eleventh_retry")).status).toBe(409);
    expect((await messages(threads[10])).filter((message) => message.role === "user")).toEqual([]);
    expect(existsSync(threadFile(threads[10], "json"))).toBe(false);
    const cancelled = await send(botId, threads[11], "TWELFTH_CANCELLED", "capacity_twelfth_cancel");
    expect(cancelled.body).toMatchObject({ queued: true, reason: "capacity" });
    expect((await api("DELETE", `/api/bots/${botId}/queue/${cancelled.body.queueId}`, { threadId: threads[10] })).status).toBe(404);
    expect((await api("DELETE", `/api/bots/${botId}/queue/${cancelled.body.queueId}`, { threadId: threads[11] })).status).toBe(200);

    const other = await botWithThreads(1);
    expect((await send(other.botId, other.threads[0], "OTHER_BOT_INDEPENDENT")).body.queued).toBeUndefined();
    await dump(other.threads[0]);
    expect(await busyThreads(other.botId)).toEqual(other.threads);
    expect(await busyThreads(botId)).toHaveLength(10);

    finish(threads[0]);
    await dump(threads[10]);
    await expect.poll(() => busyThreads(botId)).toHaveLength(10);
    const drained = (await messages(threads[10])).filter((message) => message.role === "user");
    expect(drained).toHaveLength(1);
    expect(drained[0]).toMatchObject({ text: "ELEVENTH_WAITING", sendId: "capacity_eleventh_retry", queueId: overflow.body.queueId });
    expect((await messages(threads[11])).filter((message) => message.role === "user")).toEqual([]);
    expect(existsSync(threadFile(threads[11], "json"))).toBe(false);
    for (const threadId of [...threads.slice(1, 11), ...other.threads]) finish(threadId);
    await expect.poll(() => busyThreads(botId), { timeout: 10_000 }).toEqual([]);
    await expect.poll(() => busyThreads(other.botId), { timeout: 10_000 }).toEqual([]);
    expect(existsSync(threadFile(threads[11], "json"))).toBe(false);
  }, 60_000);

  it("holds one bot to its own limit while another follows Settings, and starts its queue when that limit is raised", async () => {
    const own = await botWithThreads(3);
    const others = await botWithThreads(4);
    for (const maxThreads of [0, 17, 1.5, "2", true]) {
      expect((await api("PATCH", `/api/bots/${own.botId}`, { maxThreads })).status).toBe(400);
    }
    expect((await botState(own.botId)).maxThreads).toBeUndefined();
    expect((await api("PATCH", `/api/bots/${own.botId}`, { maxThreads: 1 })).status).toBe(200);
    expect((await botState(own.botId)).maxThreads).toBe(1);

    expect((await send(own.botId, own.threads[1], "OWN_ACTIVE")).body.queued).toBeUndefined();
    await dump(own.threads[1]);
    const waiting = await send(own.botId, own.threads[2], "OWN_WAITS");
    expect(waiting.body).toMatchObject({ queued: true, reason: "capacity", threadId: own.threads[2] });
    expect(existsSync(threadFile(own.threads[2], "json"))).toBe(false);

    const first = await Promise.all(others.threads.slice(0, 3).map((threadId, i) => send(others.botId, threadId, `OTHER_${i}`)));
    expect(first.every((result) => result.status === 202 && !result.body.queued)).toBe(true);
    expect((await send(others.botId, others.threads[3], "OTHER_FOURTH")).body).toMatchObject({ queued: true, reason: "capacity" });

    expect((await api("PATCH", `/api/bots/${own.botId}`, { maxThreads: 2 })).status).toBe(200);
    await dump(own.threads[2]);
    await expect.poll(() => busyThreads(own.botId)).toHaveLength(2);
    expect(existsSync(threadFile(others.threads[3], "json")), "another bot's queue waits for its own slot").toBe(false);

    expect((await api("PATCH", `/api/bots/${own.botId}`, { maxThreads: null })).status).toBe(200);
    expect((await botState(own.botId)).maxThreads).toBeUndefined();
    for (const threadId of [...own.threads, ...others.threads]) finish(threadId);
    await expect.poll(() => busyThreads(own.botId), { timeout: 10_000 }).toEqual([]);
    await expect.poll(() => busyThreads(others.botId), { timeout: 10_000 }).toEqual([]);
  }, 60_000);

  it("dispatches routines into a free slot without waiting for whole-bot idle", async () => {
    await limit(2);
    const { botId, threads } = await botWithThreads(2);
    expect((await send(botId, threads[0], "HOLD_ONE_SLOT")).body.queued).toBeUndefined();
    await dump(threads[0]);
    expect(await busyThreads(botId)).toEqual([threads[0]]);
    const created = await api("POST", "/api/routines", {
      name: "Slot dispatch probe",
      prompt: "Write the scheduled digest.",
      target: "bot",
      botId,
      runOn: "maus", sameConversation: false,
      enabled: true,
      schedule: { type: "daily", time: "23:00" },
    });
    expect(created.status).toBe(201);
    const routineId = created.body.routine.id;
    const runState = async (id: string) =>
      (await api("GET", "/api/routines")).body.runs.find((run: any) => run.id === id);
    try {
      const first = (await api("POST", `/api/routines/${routineId}/run`)).body.run;
      await expect.poll(async () => (await runState(first.id))?.status, { timeout: 15_000 }).toBe("running");
      const firstRun = await runState(first.id);
      expect(firstRun.threadId).toBeTruthy();
      expect(firstRun.threadId).not.toBe(threads[0]);
      await dump(firstRun.threadId);
      expect(await busyThreads(botId)).toHaveLength(2);
      expect((await botState(botId)).busy).toBe(true);
      const second = (await api("POST", `/api/routines/${routineId}/run`)).body.run;
      // A dispatch pass that found every slot taken marks the run deferred; it is still queued after that pass.
      await expect.poll(async () => (await runState(second.id))?.deferredAt, { timeout: 15_000 }).toEqual(expect.any(Number));
      expect((await runState(second.id))?.status).toBe("queued");
      finish(threads[0]);
      await expect.poll(async () => (await runState(second.id))?.status, { timeout: 15_000 }).toBe("running");
      const secondRun = await runState(second.id);
      expect(secondRun.threadId).not.toBe(firstRun.threadId);
      await dump(secondRun.threadId);
    } finally {
      for (const threadId of await busyThreads(botId)) finish(threadId);
      await expect.poll(async () => (await busyThreads(botId)).length, { timeout: 15_000 }).toBe(0);
      await api("DELETE", `/api/routines/${routineId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
    }
  }, 90_000);

  it("runs the person's message in the main chat at once while task threads hold every slot", async () => {
    await limit(1);
    const { botId, threads: [main, task] } = await botWithThreads(2);
    expect((await send(botId, main, "MAIN_WARM_UP")).body.queued).toBeUndefined();
    await dump(main);
    finish(main);
    await expect.poll(() => busyThreads(botId), { timeout: 10_000 }).toEqual([]);
    const created = await api("POST", "/api/routines", {
      name: "Slot holder", prompt: "Write the scheduled digest.", target: "bot", botId, runOn: "maus", enabled: true,
      schedule: { type: "daily", time: "23:00" },
    });
    expect(created.status).toBe(201);
    const routineId = created.body.routine.id;
    try {
      const run = (await api("POST", `/api/routines/${routineId}/run`)).body.run;
      await expect.poll(async () => (await api("GET", "/api/routines")).body.runs.find((entry: any) => entry.id === run.id)?.status, { timeout: 15_000 }).toBe("running");
      expect(await busyThreads(botId)).toHaveLength(1);
      expect((await send(botId, task, "TASK_THREAD_WAITS")).body).toMatchObject({ queued: true, reason: "capacity", threadId: task });
      const direct = await send(botId, main, "MAIN_CHAT_RUNS");
      expect(direct.status).toBe(202);
      expect(direct.body.queued).toBeUndefined();
      await expect.poll(() => busyThreads(botId), { timeout: 10_000 }).toContain(main);
      expect(await busyThreads(botId)).not.toContain(task);
    } finally {
      for (const threadId of await busyThreads(botId)) finish(threadId);
      await api("DELETE", `/api/routines/${routineId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
    }
  }, 90_000);

  it("starts a routine in the bot's project folder while another thread works there", async () => {
    await limit(2);
    const project = mkdtempSync(join(tmpdir(), "omb-collide-"));
    projectDirs.push(project);
    // Both threads pin to one folder, so the fake CLI's cwd-keyed gate/dump collapses to one key: one gate write finishes both.
    const key = basename(project);
    let botId: string | undefined;
    let routineId: string | undefined;
    try {
      ({ botId } = await botWithThreads(1));
      const threadId = (await botState(botId)).threadId as string;
      expect((await api("PATCH", `/api/bots/${botId}`, { cwd: project })).status).toBe(200);
      expect((await send(botId, threadId, "HOLD_THE_FOLDER")).body.queued).toBeUndefined();
      await expect.poll(() => busyThreads(botId!)).toEqual([threadId]);
      await expect.poll(async () => JSON.stringify((await dump(key)).prompt), { timeout: 15_000 }).toContain("HOLD_THE_FOLDER");

      const created = await api("POST", "/api/routines", {
        name: "Workspace collision probe",
        prompt: "Write the scheduled digest.",
        target: "bot",
        botId,
        runOn: "maus",
        enabled: true,
        schedule: { type: "daily", time: "23:00" },
      });
      expect(created.status).toBe(201);
      routineId = created.body.routine.id;
      const runState = async (id: string) =>
        (await api("GET", "/api/routines")).body.runs.find((run: any) => run.id === id);

      const run = (await api("POST", `/api/routines/${routineId}/run`)).body.run;
      await expect.poll(async () => (await runState(run.id))?.status, { timeout: 15_000 }).toBe("running");
      const dispatched = await runState(run.id);
      expect(dispatched.deferredAt).toBeUndefined();
      expect(dispatched.error).toBeUndefined();
      expect(dispatched.threadId).not.toBe(threadId);
      await expect.poll(async () => JSON.stringify((await dump(key)).prompt), { timeout: 15_000 }).toContain("scheduled digest");
      expect((await dump(key)).cwd).toBe(realpathSync(project));
      expect((await busyThreads(botId)).sort()).toEqual([threadId, dispatched.threadId].sort());

      finish(key);
      await expect.poll(async () => (await runState(run.id))?.status, { timeout: 15_000 }).toBe("completed");
    } finally {
      if (botId) {
        finish(key);
        await expect.poll(async () => (await busyThreads(botId!)).length, { timeout: 15_000 }).toBe(0);
      }
      if (routineId) await api("DELETE", `/api/routines/${routineId}`).catch(() => undefined);
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
    }
  }, 90_000);

  it("holds routine runs behind an active group turn and starts them once it ends", async () => {
    const { botId } = await botWithThreads(1);
    const createdRoom = await api("POST", "/api/groups", {
      name: "Routine gate room",
      memberIds: [botId],
      setup: { bulletin: "Answer briefly.", defaultResponder: { kind: "member", botId } },
    });
    expect(createdRoom.status).toBe(201);
    const room = createdRoom.body.group;
    const created = await api("POST", "/api/routines", {
      name: "Group gate probe",
      prompt: "Write the deferred digest.",
      target: "bot",
      botId,
      runOn: "maus",
      enabled: true,
      schedule: { type: "daily", time: "23:00" },
    });
    expect(created.status).toBe(201);
    const routineId = created.body.routine.id;
    const runState = async (id: string) =>
      (await api("GET", "/api/routines")).body.runs.find((run: any) => run.id === id);
    const roomWorking = async () =>
      (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room.id)?.working;
    try {
      const sent = await api("POST", `/api/groups/${room.id}/messages`, { text: "Hold the room turn open." });
      expect(sent.status).toBe(202);
      expect(sent.body.queued).toBeUndefined();
      // Room turns run in the member's shared workspace, so the gated fake holds under the bot id, not the room thread id.
      await dump(botId);
      await expect.poll(roomWorking, { timeout: 15_000 }).toBe(true);
      const run = (await api("POST", `/api/routines/${routineId}/run`)).body.run;
      // A dispatch pass that found the bot busy marks the run deferred; it is still queued after that pass.
      await expect.poll(async () => (await runState(run.id))?.deferredAt, { timeout: 15_000 }).toEqual(expect.any(Number));
      const held = await runState(run.id);
      expect(held?.status).toBe("queued");
      expect(held?.deferredAt).toEqual(expect.any(Number));
      finish(botId);
      await expect.poll(roomWorking, { timeout: 15_000 }).toBe(false);
      await expect.poll(async () => (await runState(run.id))?.status, { timeout: 20_000 }).toBe("running");
      const started = await runState(run.id);
      expect(started.threadId).toBeTruthy();
      expect(started.threadId).not.toBe(room.threadId);
      await dump(started.threadId);
    } finally {
      finish(room.threadId);
      for (const threadId of await busyThreads(botId)) finish(threadId);
      await expect.poll(async () => (await busyThreads(botId)).length, { timeout: 15_000 }).toBe(0);
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/routines/${routineId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
    }
  }, 120_000);

  it("starts a person's 1:1 turn while the same bot's room turn is still running", async () => {
    const { botId, threads } = await botWithThreads(1);
    const threadId = threads[0];
    const createdRoom = await api("POST", "/api/groups", {
      name: "Direct overlap room",
      memberIds: [botId],
      setup: { bulletin: "Answer briefly.", defaultResponder: { kind: "member", botId } },
    });
    expect(createdRoom.status).toBe(201);
    const room = createdRoom.body.group;
    const roomWorking = async () =>
      (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room.id)?.working;
    try {
      const sent = await api("POST", `/api/groups/${room.id}/messages`, { text: "Hold the room turn open." });
      expect(sent.status).toBe(202);
      // Room turns run in the member's shared workspace, so the gated fake holds under the bot id, not the room thread id.
      await dump(botId);
      await expect.poll(roomWorking, { timeout: 15_000 }).toBe(true);
      expect(await busyThreads(botId)).toEqual([]);

      const direct = await send(botId, threadId, "REACH_ME_NOW");
      expect(direct.status).toBe(202);
      expect(direct.body.queued).toBeUndefined();
      // A second provider process for the same bot: proof the 1:1 turn started, not just a receipt.
      await dump(threadId);
      expect(JSON.stringify((await dump(threadId)).prompt)).toContain("REACH_ME_NOW");
      expect(await busyThreads(botId)).toEqual([threadId]);
      // The room turn is untouched: still live while the 1:1 turn runs.
      expect(await roomWorking()).toBe(true);

      finish(threadId);
      await expect.poll(async () => (await busyThreads(botId)).length, { timeout: 15_000 }).toBe(0);
      expect(await roomWorking()).toBe(true);
    } finally {
      // A drain can start the queued 1:1 turn only after the room turn ends, so release in a loop.
      for (let attempt = 0; attempt < 40; attempt += 1) {
        finish(botId);
        for (const id of await busyThreads(botId)) finish(id);
        if ((await busyThreads(botId)).length === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
    }
  }, 120_000);

  it("drains a person's queued message beside the bot's room turn, so a newer send cannot overtake it", async () => {
    await limit(1);
    const { botId, threads } = await botWithThreads(3);
    const [, first, second] = threads;
    const createdRoom = await api("POST", "/api/groups", {
      name: "Queued overlap room",
      memberIds: [botId],
      setup: { bulletin: "Answer briefly.", defaultResponder: { kind: "member", botId } },
    });
    expect(createdRoom.status).toBe(201);
    const room = createdRoom.body.group;
    const roomWorking = async () =>
      (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room.id)?.working;
    try {
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Hold the room turn open." })).status).toBe(202);
      await dump(botId);
      await expect.poll(roomWorking, { timeout: 15_000 }).toBe(true);

      expect((await send(botId, first, "FIRST_TASK")).body.queued).toBeUndefined();
      await dump(first);
      // The one slot is taken, so the next task thread queues for capacity, not for the room.
      const queued = await send(botId, second, "QUEUED_TASK");
      expect(queued.body).toMatchObject({ queued: true, reason: "capacity", threadId: second });

      finish(first);
      // The slot frees while the room turn still runs: the queued message starts now, not after the room.
      expect(JSON.stringify((await dump(second)).prompt)).toContain("QUEUED_TASK");
      expect(await busyThreads(botId)).toEqual([second]);
      expect(await roomWorking()).toBe(true);
      finish(second);
      await expect.poll(async () => (await busyThreads(botId)).length, { timeout: 15_000 }).toBe(0);
    } finally {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        finish(botId);
        for (const id of await busyThreads(botId)) finish(id);
        if ((await busyThreads(botId)).length === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await api("DELETE", `/api/groups/${room.id}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
    }
  }, 120_000);

  it("dispatches a hand-off into a free slot without waiting for whole-bot idle, and holds the next at capacity", async () => {
    await limit(2);
    const target = await botWithThreads(2);
    const source = await botWithThreads(1);
    const created = await api("POST", "/api/routines", {
      name: "Delegated slot probe",
      prompt: "Hold the delegator turn.",
      target: "bot",
      botId: source.botId,
      runOn: "maus", sameConversation: false,
      enabled: true,
      schedule: { type: "daily", time: "23:00" },
    });
    expect(created.status).toBe(201);
    const routineId = created.body.routine.id;
    const runState = async (id: string) => (await api("GET", "/api/routines")).body.runs.find((run: any) => run.id === id);
    const delegatorTurn = async () => {
      const run = (await api("POST", `/api/routines/${routineId}/run`)).body.run;
      await expect.poll(async () => (await runState(run.id))?.status, { timeout: 15_000 }).toBe("running");
      const started = await runState(run.id);
      const launched = await dump(started.threadId);
      return { runId: run.id as string, threadId: started.threadId as string, token: launched.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN as string };
    };
    const delegate = async (turn: { threadId: string; token: string }) => {
      const response = await fetch(`${fixture.info.url}/api/internal/coordinate-bots`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${turn.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ botIds: [target.botId], message: "Delegated slot probe" }),
      });
      const result = { status: response.status, body: await response.json() as any };
      evidence.push({ authority: "existing provider capability", path: "/api/internal/coordinate-bots", threadId: turn.threadId, result });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body.receipts).toEqual([expect.objectContaining({ botId: target.botId, outcome: "queued", threadId: expect.any(String), requestId: expect.any(String) })]);
      return { workThread: result.body.receipts[0].threadId as string, requestId: result.body.receipts[0].requestId as string };
    };
    // Read it from the conversation, not the run record: a run keeps only the first 2,000 characters of its output.
    const expectWokenByCompletion = async (turn: { runId: string; threadId: string }) => {
      const replies = (await messages(turn.threadId)).filter((message) => message.role === "bot" && message.kind === "text");
      const reply = String(replies.at(-1)?.text ?? "");
      expect(reply.startsWith((await runState(turn.runId)).output)).toBe(true);
      expect(reply).toContain("Your downstream room requests have settled.");
      expect(reply).toContain("[From @Capacity fixture (bot) · report on assignment");
      expect(reply).toContain("What @Capacity fixture said:");
      expect((await messages(turn.threadId)).some((message) => message.tool?.name === "Capacity fixture replied")).toBe(true);
    };
    try {
      // Every turn here runs from its thread's task folder, so the cwd-keyed gates cover the work threads too.
      expect((await send(target.botId, target.threads[0], "HOLD_ONE_SLOT")).body.queued).toBeUndefined();
      await dump(target.threads[0]);
      expect(await busyThreads(target.botId)).toEqual([target.threads[0]]);
      expect((await botState(target.botId)).busy).toBe(true);

      const first = await delegatorTurn();
      const queued = await delegate(first);
      expect(target.threads).not.toContain(queued.workThread);
      await dump(queued.workThread);
      expect((await busyThreads(target.botId)).sort()).toEqual([target.threads[0], queued.workThread].sort());
      expect((await botState(target.botId)).busy).toBe(true);
      finish(first.threadId);
      await expect.poll(async () => (await runState(first.runId))?.status, { timeout: 15_000 }).toBe("waiting");

      const second = await delegatorTurn();
      const held = await delegate(second);
      expect(held.workThread).not.toBe(queued.workThread);
      finish(second.threadId);
      await expect.poll(async () => (await runState(second.runId))?.status, { timeout: 15_000 }).toBe("waiting");
      expect((await runState(second.runId)).attention).toContain("handed on");
      expect((await busyThreads(target.botId)).sort()).toEqual([target.threads[0], queued.workThread].sort());
      expect(existsSync(threadFile(held.workThread, "json"))).toBe(false);

      finish(queued.workThread);
      await expect.poll(async () => (await runState(first.runId))?.status, { timeout: 20_000 }).toBe("completed");
      await expectWokenByCompletion(first);
      await dump(held.workThread);
      expect((await busyThreads(target.botId)).sort()).toEqual([target.threads[0], held.workThread].sort());
      finish(held.workThread);
      await expect.poll(async () => (await runState(second.runId))?.status, { timeout: 20_000 }).toBe("completed");
      await expectWokenByCompletion(second);
      expect(await busyThreads(target.botId)).toEqual([target.threads[0]]);
    } finally {
      for (const bot of [target, source]) {
        for (const threadId of await busyThreads(bot.botId)) finish(threadId);
      }
      await expect.poll(async () => (await busyThreads(target.botId)).length + (await busyThreads(source.botId)).length, { timeout: 15_000 }).toBe(0);
      await api("DELETE", `/api/routines/${routineId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${target.botId}`).catch(() => undefined);
      await api("DELETE", `/api/bots/${source.botId}`).catch(() => undefined);
    }
  }, 150_000);

  it("restores cancellable queued receipts from a fresh snapshot and broadcasts complete queue changes", async () => {
    await limit(1);
    const { botId, threads: [active, waiting, cancelled, deleted] } = await botWithThreads(4);
    expect((await send(botId, active, "ACTIVE_DURING_RELOAD")).body.queued).toBeUndefined();
    await dump(active);
    const events = await openSse(`${fixture.info.url}/api/events`);
    try {
      const queued = await send(botId, waiting, "RESTORE_AFTER_RELOAD", "reload_queue_receipt");
      // The receipt says why it waits, in words a client shows as they are, on every surface that carries it.
      const why = "Queued. Starts when this bot has a free thread slot.";
      expect(queued.body).toMatchObject({ queued: true, reason: "capacity", why, threadId: waiting });
      const receipt = { queueId: queued.body.queueId, text: "RESTORE_AFTER_RELOAD", reason: "capacity", why };
      expect((await api("GET", "/api/bots?messages=0")).body.botQueuedMessages).toEqual({ [waiting]: [receipt] });
      const enqueued = await events.until((frame) => frame.kind === "bot.queued" && frame.queues[waiting]?.[0]?.queueId === receipt.queueId);
      expect(enqueued.queues).toEqual({ [waiting]: [receipt] });
      const cancelReceipt = (await send(botId, cancelled, "CANCEL_AFTER_RELOAD")).body;
      const restored = (await api("GET", "/api/bots")).body.botQueuedMessages;
      expect(restored[cancelled]).toEqual([{ queueId: cancelReceipt.queueId, text: "CANCEL_AFTER_RELOAD", reason: "capacity", why }]);
      expect((await api("DELETE", `/api/bots/${botId}/queue/${restored[cancelled][0].queueId}`, { threadId: waiting })).status).toBe(404);
      expect((await api("DELETE", `/api/bots/${botId}/queue/${restored[cancelled][0].queueId}`, { threadId: cancelled })).status).toBe(200);
      const removed = await events.until((frame) => frame.kind === "bot.queued" && frame.seq > enqueued.seq + 1 && !frame.queues[cancelled]);
      expect(removed.queues).toEqual({ [waiting]: [receipt] });
      expect((await api("GET", "/api/bots")).body.botQueuedMessages).toEqual({ [waiting]: [receipt] });

      await send(botId, deleted, "DELETE_QUEUED_TASK");
      const beforeDelete = await events.until((frame) => frame.kind === "bot.queued" && frame.queues[deleted]?.length);
      expect((await api("DELETE", `/api/bots/${botId}/tasks/${deleted}`)).status).toBe(200);
      expect((await events.until((frame) => frame.kind === "bot.queued" && frame.seq > beforeDelete.seq && !frame.queues[deleted])).queues).toEqual({ [waiting]: [receipt] });
      expect((await api("GET", "/api/bots")).body.botQueuedMessages).toEqual({ [waiting]: [receipt] });

      finish(active);
      await dump(waiting);
      expect((await events.until((frame) => frame.kind === "bot.queued" && frame.seq > beforeDelete.seq && Object.keys(frame.queues).length === 0)).queues).toEqual({});
      expect((await api("GET", "/api/bots")).body.botQueuedMessages).toEqual({});
      expect((await messages(waiting)).filter((message) => message.role === "user")).toEqual([
        expect.objectContaining({ text: receipt.text, queueId: receipt.queueId }),
      ]);
      expect((await messages(cancelled)).filter((message) => message.role === "user")).toEqual([]);
      expect(existsSync(threadFile(cancelled, "json"))).toBe(false);
      expect(existsSync(threadFile(deleted, "json"))).toBe(false);
      finish(waiting);
      await expect.poll(() => busyThreads(botId)).toEqual([]);
      evidence.push({ queueEvents: events.frames.filter((frame) => frame.kind === "bot.queued") });
    } finally { events.close(); }
  }, hostTimeout(30_000));

  it("counts approval waits, drains FIFO when raised or a turn finishes, and preserves active work when lowered", async () => {
    await limit(1);
    const { botId, threads: [first, second, third, fourth] } = await botWithThreads(4);
    expect((await api("PATCH", `/api/bots/${botId}/tasks/${first}`, { approvalMode: "ask" })).status).toBe(200);
    expect((await send(botId, first, "APPROVAL_HOLDS_SLOT")).body.queued).toBeUndefined();
    const launchedFirst = await dump(first);
    const answers = await permission(first, "capacity-approval");
    await expect.poll(async () => (await botState(botId)).tasks.find((task: any) => task.threadId === first).activity).toBe("waiting-on-you");
    expect(await busyThreads(botId)).toEqual([first]);
    const queued = [];
    for (const [index, threadId] of [second, third, fourth].entries()) {
      const result = await send(botId, threadId, `FIFO_${index + 1}`, `capacity_fifo_send_${index + 1}`);
      expect(result.body).toMatchObject({ queued: true, reason: "capacity" });
      queued.push(result.body.queueId);
      expect((await messages(threadId)).filter((message) => message.role === "user")).toEqual([]);
      expect(existsSync(threadFile(threadId, "json"))).toBe(false);
    }
    expect(answers).toEqual([]);

    await limit(2);
    const launchedSecond = await dump(second);
    await expect.poll(() => busyThreads(botId)).toHaveLength(2);
    expect(await capabilityStatus(launchedFirst)).toBe(200);
    expect((await botState(botId)).tasks.find((task: any) => task.threadId === first).activity).toBe("waiting-on-you");
    expect(existsSync(threadFile(third, "json"))).toBe(false);
    expect(existsSync(threadFile(fourth, "json"))).toBe(false);

    await limit(1);
    expect(await busyThreads(botId)).toHaveLength(2);
    expect(await capabilityStatus(launchedFirst)).toBe(200);
    expect(await capabilityStatus(launchedSecond)).toBe(200);
    expect(() => process.kill(launchedFirst.pid, 0)).not.toThrow();
    expect(() => process.kill(launchedSecond.pid, 0)).not.toThrow();
    finish(second);
    await expect.poll(() => busyThreads(botId)).toEqual([first]);
    expect(existsSync(threadFile(third, "json"))).toBe(false);
    expect((await messages(third)).filter((message) => message.role === "user")).toEqual([]);
    expect(answers).toEqual([]);
    const response = await api("POST", `/api/bots/${botId}/respond`, { threadId: first, requestId: "capacity-approval", behavior: "allow" });
    expect(response.status).toBe(200);
    await expect.poll(() => answers.some((answer) => answer.id === "capacity-approval")).toBe(true);
    expect(await busyThreads(botId)).toEqual([first]);
    expect(existsSync(threadFile(third, "json"))).toBe(false);

    finish(first);
    const launchedThird = await dump(third);
    await expect.poll(() => busyThreads(botId)).toEqual([third]);
    expect(existsSync(threadFile(fourth, "json"))).toBe(false);
    finish(third);
    const launchedFourth = await dump(fourth);
    await expect.poll(() => busyThreads(botId)).toEqual([fourth]);
    expect(Number(launchedSecond.env.OMB_FIXTURE_LAUNCHED_AT)).toBeLessThan(Number(launchedThird.env.OMB_FIXTURE_LAUNCHED_AT));
    expect(Number(launchedThird.env.OMB_FIXTURE_LAUNCHED_AT)).toBeLessThan(Number(launchedFourth.env.OMB_FIXTURE_LAUNCHED_AT));
    finish(fourth);
    await expect.poll(() => busyThreads(botId)).toEqual([]);
    for (const [index, threadId] of [second, third, fourth].entries()) {
      const userMessages = (await messages(threadId)).filter((message) => message.role === "user");
      expect(userMessages).toHaveLength(1);
      expect(userMessages[0]).toMatchObject({ text: `FIFO_${index + 1}`, queueId: queued[index] });
    }
    evidence.push({ fifoThreadOrder: [second, third, fourth], lowerLimitPreservedActiveProcesses: [launchedFirst.pid, launchedSecond.pid], approvalUsedSlot: true });
  }, 45_000);
});
