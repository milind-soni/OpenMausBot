import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it.each(["complete", "cancel"] as const)("runs a scheduled room message through normal room routing and keeps the whole round %s outcome", async (outcome) => {
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const planPath = join(fixture.info.dataDir, "room-plan.json");
  const secondReady = join(fixture.info.dataDir, "second-ready");
  const secondFinish = join(fixture.info.dataDir, "second-finish");
  const cli = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  };
  const readRun = async (id: string) => (await api("GET", "/api/routines")).runs.find((run: any) => run.id === id);
  try {
    const first = (await cli("new-bot", "--name", "First fixture")).bot;
    const second = (await cli("new-bot", "--name", "Second fixture")).bot;
    const { group: room } = await api("POST", "/api/groups", {
      name: "Scheduled standup", memberIds: [first.id, second.id],
      setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
    }, 201);
    writeFileSync(planPath, JSON.stringify({
      [first.id]: { reply: "First reply" },
      [second.id]: { readyFile: secondReady, gateFile: secondFinish, reply: "Second reply" },
    }));
    const prompt = "@everyone Share today's plan";
    const { routine } = await api("POST", "/api/routines", {
      name: "Daily standup", prompt, target: "room-message", groupId: room.id, botId: first.id,
      runOn: "maus", schedule: { type: "once", at: Date.now() + (outcome === "complete" ? 2_000 : 60_000) },
    }, 201);
    expect(routine).toMatchObject({ target: "room-message", groupId: room.id, runOn: "maus" });
    if (outcome === "complete") await expect.poll(async () => (await api("GET", "/api/routines")).runs.some((candidate: any) => candidate.routineId === routine.id), { timeout: 20_000 }).toBe(true);
    const run = outcome === "cancel" ? (await api("POST", `/api/routines/${routine.id}/run`, undefined, 201)).run : (await api("GET", "/api/routines")).runs.find((candidate: any) => candidate.routineId === routine.id);
    expect(run.triggerSource).toBe(outcome === "complete" ? "schedule" : "manual");
    await expect.poll(() => existsSync(secondReady), { timeout: 20_000 }).toBe(true);
    const pending = await readRun(run.id);
    expect(pending).toMatchObject({ status: "running", target: "room-message", groupId: room.id, output: "First reply" });
    expect(pending.threadId).not.toBe(room.threadId);
    const state = await api("GET", "/api/bots?messages=0");
    const savedRoom = state.groups.find((group: any) => group.id === room.id);
    expect(savedRoom.threadId).toBe(room.threadId);
    expect(savedRoom.tasks).toContainEqual(expect.objectContaining({ threadId: pending.threadId }));
    const opened = await api("POST", `/api/groups/${room.id}/tasks/${pending.threadId}`);
    expect(opened.group.messages).toContainEqual(expect.objectContaining({ role: "user", text: prompt }));
    expect(opened.group.messages.filter((message: any) => message.role === "bot" && message.kind === "text" && !message.text.startsWith("[digest]")).map((message: any) => message.text)).toEqual(["First reply"]);
    expect((await readRun(run.id)).status).toBe("running");

    if (outcome === "cancel") {
      const cancelled = await api("POST", `/api/routine-runs/${run.id}/cancel`);
      expect(cancelled.run).toMatchObject({ status: "cancelled", target: "room-message" });
      writeFileSync(secondFinish, "release the cancelled isolated member turn");
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).groups.find((group: any) => group.id === room.id)?.working, { timeout: 20_000 }).toBeFalsy();
      expect(await readRun(run.id)).toMatchObject({ status: "cancelled", output: "First reply" });
      return;
    }
    writeFileSync(secondFinish, "finish the second isolated member turn");
    await expect.poll(async () => (await readRun(run.id))?.status, { timeout: 20_000 }).toBe("completed");
    expect(await readRun(run.id)).toMatchObject({
      status: "completed", target: "room-message", groupId: room.id, threadId: pending.threadId, output: "Second reply",
    });
    const completed = await api("POST", `/api/groups/${room.id}/tasks/${pending.threadId}`);
    expect(completed.group.messages.filter((message: any) => message.role === "bot" && message.kind === "text" && !message.text.startsWith("[digest]")).map((message: any) => message.text)).toEqual(["First reply", "Second reply"]);
    const providerTurns = readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(providerTurns.map((turn) => turn.botId)).toEqual([first.id, second.id]);
  } finally {
    writeFileSync(secondFinish, "release the isolated fixture");
    await fixture.close();
  }
}, 60_000);

it("addresses the bot picked from the @ list when room members share a name", async () => {
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
  const planPath = join(fixture.info.dataDir, "room-plan.json");
  const cli = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  };
  try {
    const first = (await cli("new-bot", "--name", "Twin fixture")).bot;
    const second = (await cli("new-bot", "--name", "Twin fixture")).bot;
    const { group: room } = await api("POST", "/api/groups", {
      name: "Scheduled standup", memberIds: [first.id, second.id],
      setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
    }, 201);
    writeFileSync(planPath, JSON.stringify({
      [first.id]: { reply: "First twin reply" },
      [second.id]: { reply: "Second twin reply" },
    }));
    const { routine } = await api("POST", "/api/routines", {
      name: "Twin standup", prompt: "@Twin fixture report", target: "room-message", groupId: room.id, botId: first.id,
      mentions: [second.id], runOn: "maus", schedule: { type: "once", at: Date.now() + 60_000 },
    }, 201);
    expect(routine.mentions).toEqual([second.id]);
    const { run } = await api("POST", `/api/routines/${routine.id}/run`, undefined, 201);
    const readRun = async () => (await api("GET", "/api/routines")).runs.find((candidate: any) => candidate.id === run.id);
    await expect.poll(async () => (await readRun())?.status, { timeout: 20_000 }).toBe("completed");
    expect(await readRun()).toMatchObject({ output: "Second twin reply" });
    const providerTurns = readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(providerTurns.map((turn) => turn.botId)).toEqual([second.id]);
  } finally {
    await fixture.close();
  }
}, 60_000);

it("fails the receipt when every selected responder stays busy", async () => {
  const fixture = await launchVerificationServer({ ...process.env, OMB_GOAL_WAIT_MAX_MS: "1000" }, undefined, undefined, undefined, undefined, { scripted: true });
  const planPath = join(fixture.info.dataDir, "room-plan.json");
  const busyReady = join(fixture.info.dataDir, "busy-ready");
  const busyFinish = join(fixture.info.dataDir, "busy-finish");
  const cli = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  };
  try {
    const bot = (await cli("new-bot", "--name", "Busy fixture")).bot;
    await api("PATCH", "/api/config", { threads: { maxConcurrentPerBot: 1 } });
    const makeRoom = async (name: string) => (await api("POST", "/api/groups", {
      name, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    }, 201)).group;
    const busyRoom = await makeRoom("Busy room");
    const scheduledRoom = await makeRoom("Scheduled room");
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { readyFile: busyReady, gateFile: busyFinish, reply: "Busy reply" } }));
    await api("POST", `/api/groups/${busyRoom.id}/messages`, { text: "@Busy fixture hold this room", threadId: busyRoom.threadId }, 202);
    await expect.poll(() => existsSync(busyReady), { timeout: 20_000 }).toBe(true);
    const { routine } = await api("POST", "/api/routines", {
      name: "Busy standup", prompt: "@Busy fixture report", target: "room-message", groupId: scheduledRoom.id, botId: bot.id,
      runOn: "maus", schedule: { type: "once", at: Date.now() + 60_000 },
    }, 201);
    const { run } = await api("POST", `/api/routines/${routine.id}/run`, undefined, 201);
    const readRun = async () => (await api("GET", "/api/routines")).runs.find((candidate: any) => candidate.id === run.id);
    await expect.poll(async () => (await readRun())?.status, { timeout: 20_000 }).toBe("failed");
    expect(await readRun()).toMatchObject({ error: "The scheduled message reached no responder: every bot it addresses stayed busy or was unavailable." });
  } finally {
    writeFileSync(busyFinish, "release the isolated fixture");
    await fixture.close();
  }
}, 60_000);
