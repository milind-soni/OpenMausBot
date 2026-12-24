import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import type { WireBot } from "../shared/wire.ts";
import type { RoutineRun } from "./routines.ts";

it("ends a wait follow-up's paused cache window and keeps the person's next turn warm", async () => {
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_CONTEXT_TOKENS: "100000" },
    undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const control = (...args: string[]) => runControlOmb([...args, "--url", url]);
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result as T;
  };
  try {
    const { bot } = await control("new-bot", "--name", "Cache window fixture") as { bot: { id: string; activeTaskId: string } };
    await api("PATCH", `/api/bots/${bot.id}`, { cacheKeepWarm: true });
    const threadId = bot.activeTaskId;
    const planPath = join(dataDir, "room-plan.json");
    const artifact = join(dataDir, "ready.txt");
    const status = async () => (await api<{ bots: WireBot[] }>("GET", "/api/bots?messages=0"))
      .bots.find((candidate) => candidate.id === bot.id)?.tasks?.find((task) => task.threadId === threadId)?.cacheKeepWarm;
    const send = async (text: string) => {
      await control("send", "--bot", bot.id, "--task", threadId, "--text", text);
      const result = await control("wait", "--bot", bot.id, "--task", threadId, "--timeout", "30");
      expect(result, JSON.stringify(result)).toMatchObject({ status: "settled" });
    };

    writeFileSync(planPath, JSON.stringify({ [bot.id]: {
      steps: [{ tool: "wait_until", arguments: { label: "the fixture artifact", kind: "file_exists", path: artifact, follow_up: "Report that the fixture artifact is ready." } }],
      reply: "Watching for the fixture artifact.",
    } }));
    await send("Tell me when the fixture artifact is ready.");
    await expect.poll(status, { timeout: 5_000 }).toMatchObject({ state: "warm", nextPingAt: expect.any(Number) });

    writeFileSync(planPath, JSON.stringify({ [bot.id]: { reply: "The fixture artifact is ready." } }));
    writeFileSync(artifact, "ready");
    const followUp = async () => (await api<{ runs: RoutineRun[] }>("GET", "/api/routines"))
      .runs.find((run) => run.eventSource === "wait" && run.threadId === threadId);
    await expect.poll(async () => (await followUp())?.status, { timeout: 30_000 }).toBe("completed");
    expect.soft(await status()).toBeUndefined();

    writeFileSync(planPath, JSON.stringify({ [bot.id]: { reply: "Continuing the person's work." } }));
    await send("Continue with the next part of my work.");
    expect(await status()).toMatchObject({ state: "warm", nextPingAt: expect.any(Number) });
    expect((await followUp())?.status).toBe("completed");
  } finally {
    await fixture.close();
  }
}, 90_000);

it("ends a check-back's cache window without a routine run and re-arms for the next person turn", async () => {
  // The check-backs' clock moves on a minute once the turn has settled (server/testing/check-back-clock-hooks.mjs).
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_CONTEXT_TOKENS: "100000", OMB_TEST_CHECK_BACK_CLOCK: "1" },
    undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const control = (...args: string[]) => runControlOmb([...args, "--url", url]);
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(url + path, {
      method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result as T;
  };
  try {
    const { bot } = await control("new-bot", "--name", "Check-back cache fixture") as { bot: { id: string; activeTaskId: string } };
    await api("PATCH", `/api/bots/${bot.id}`, { cacheKeepWarm: true });
    const threadId = bot.activeTaskId;
    const planPath = join(dataDir, "room-plan.json");
    const status = async () => (await api<{ bots: WireBot[] }>("GET", "/api/bots?messages=0"))
      .bots.find((candidate) => candidate.id === bot.id)?.tasks?.find((task) => task.threadId === threadId)?.cacheKeepWarm;
    const settled = async () => {
      const result = await control("wait", "--bot", bot.id, "--task", threadId, "--timeout", "30");
      expect(result, JSON.stringify(result)).toMatchObject({ status: "settled" });
    };
    writeFileSync(planPath, JSON.stringify({ [bot.id]: {
      steps: [{ tool: "check_back", arguments: { when: "in 1 minute", note: "Report the fixture result." } }],
      reply: "I will check back in a minute.",
    } }));
    await control("send", "--bot", bot.id, "--task", threadId, "--text", "Check the fixture result in a minute.");
    await settled();
    expect(await status()).toMatchObject({ state: "warm", nextPingAt: expect.any(Number) });

    writeFileSync(planPath, JSON.stringify({ [bot.id]: { reply: "The fixture result is ready." } }));
    const checkBacks = async () => (await api<{ messages: Array<{ checkBack?: { status: string } }> }>("GET", `/api/threads/${threadId}/messages?limit=100`))
      .messages.flatMap((message) => message.checkBack ? [message.checkBack] : []);
    expect(await checkBacks()).toMatchObject([{ status: "pending" }]);
    writeFileSync(join(dataDir, "check-back-clock-ms"), String(60_000));
    await expect.poll(checkBacks, { timeout: 30_000, interval: 250 }).toMatchObject([{ status: "started" }]);
    await settled();
    const { runs } = await api<{ runs: RoutineRun[] }>("GET", "/api/routines");
    expect(runs.filter((run) => run.threadId === threadId)).toEqual([]);
    expect.soft(await status()).toBeUndefined();

    await control("send", "--bot", bot.id, "--task", threadId, "--text", "Continue my work after that check-back.");
    await settled();
    expect(await status()).toMatchObject({ state: "warm", nextPingAt: expect.any(Number) });
  } finally {
    await fixture.close();
  }
}, 150_000);
