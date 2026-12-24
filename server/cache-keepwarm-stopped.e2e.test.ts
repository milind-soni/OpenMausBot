import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import type { WireBot } from "../shared/wire.ts";
import type { RoutineRun } from "./routines.ts";

it("preserves a stopped cache window's diagnostics in the task projection after an automated turn", async () => {
  const fixture = await launchVerificationServer({
    ...process.env,
    OMB_TEST_KEEPWARM_CLOCK: "1",
    FAKE_CLAUDE_CONTEXT_TOKENS: "100000",
    FAKE_CLAUDE_PING_USAGE: JSON.stringify({ input_tokens: 4, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 10_000, output_tokens: 3 }),
  }, undefined, undefined, undefined, undefined, { scripted: true });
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
    const { bot } = await control("new-bot", "--name", "Stopped cache fixture") as { bot: { id: string; activeTaskId: string } };
    await api("PATCH", `/api/bots/${bot.id}`, { cacheKeepWarm: true });
    const threadId = bot.activeTaskId;
    const planPath = join(dataDir, "room-plan.json");
    const artifact = join(dataDir, "stopped-cache-ready.txt");
    const status = async () => (await api<{ bots: WireBot[] }>("GET", "/api/bots?messages=0"))
      .bots.find((candidate) => candidate.id === bot.id)?.tasks?.find((task) => task.threadId === threadId)?.cacheKeepWarm;

    writeFileSync(planPath, JSON.stringify({ [bot.id]: {
      steps: [{ tool: "wait_until", arguments: { label: "the stopped cache fixture", kind: "file_exists", path: artifact, follow_up: "Report that the stopped cache fixture is ready." } }],
      reply: "Watching for the stopped cache fixture.",
    } }));
    await control("send", "--bot", bot.id, "--task", threadId, "--text", "Tell me when the stopped cache fixture is ready.");
    const settled = await control("wait", "--bot", bot.id, "--task", threadId, "--timeout", "30");
    expect(settled, JSON.stringify(settled)).toMatchObject({ status: "settled" });
    await expect.poll(status, { timeout: 15_000 }).toMatchObject({
      state: "stopped",
      stopped: "the ping read 100k and wrote 10k tokens: the cache was already gone",
      last: { at: expect.any(Number), read: 100_000, write: 10_000, costUsd: 0.05 },
    });
    const stopped = await status();
    expect(stopped).not.toHaveProperty("nextPingAt");

    writeFileSync(planPath, JSON.stringify({ [bot.id]: { reply: "The stopped cache fixture is ready." } }));
    writeFileSync(artifact, "ready");
    const followUp = async () => (await api<{ runs: RoutineRun[] }>("GET", "/api/routines"))
      .runs.find((run) => run.eventSource === "wait" && run.threadId === threadId);
    await expect.poll(async () => (await followUp())?.status, { timeout: 30_000 }).toBe("completed");
    expect(await status()).toEqual(stopped);
  } finally {
    await fixture.close();
  }
}, 90_000);
