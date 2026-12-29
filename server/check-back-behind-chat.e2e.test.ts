// A check-back comes due while the person's own turn runs in its conversation and one more of their messages waits there:
// their message gets the next turn, and the check-back starts when that one ends.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-omb.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("starts a check-back when its conversation is free, after the message the person already sent", async () => {
  const folder = mkdtempSync(join(tmpdir(), "omb-check-back-behind-"));
  const gate = join(folder, "finish");
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_VERSION: "2.0.76", OMB_TEST_CHECK_BACK_CLOCK: "1" });
  const api = async (method: string, path: string, body?: unknown, token?: string) => {
    const response = await fetch(fixture.info.url + path, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    expect(response.ok, `${method} ${path}: ${text}`).toBe(true);
    return JSON.parse(text);
  };
  const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: hostTimeout(30_000), interval: 50 });
  try {
    const { bot } = await api("POST", "/api/bots", { name: "Scout" });
    const send = (text: string, extra = {}) => api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId, ...extra });
    const busy = async () => (await api("GET", "/api/bots?messages=0")).bots.find((candidate: { id: string }) => candidate.id === bot.id).busy;
    const messages = async (): Promise<Array<{ role: string; kind: string; text?: string; checkBack?: { status: string } }>> => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).messages;
    const checkBack = async () => (await messages()).find((message) => message.checkBack)?.checkBack?.status;
    const endedTurns = async () => (await messages()).filter((message) => message.kind === "digest").length;

    await send("Check CI in a minute");
    let token = "";
    await poll(() => { try { token = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN; } catch { return false; } return Boolean(token); }).toBe(true);
    await api("POST", "/api/internal/check-backs", { when: "in 1 minute", note: "see if CI passed" }, token);
    writeFileSync(gate, "finish");
    await poll(busy).toBe(false);
    rmSync(gate);

    await send("FIRST question");
    await poll(busy).toBe(true);
    await send("SECOND question", { followUp: "queue" });
    writeFileSync(join(fixture.info.dataDir, "check-back-clock-ms"), String(60_000));
    // Its timer looks every quarter second here, so by now it has found the conversation busy.
    await new Promise((done) => setTimeout(done, 1_000));
    expect(await checkBack()).toBe("pending");
    const before = await endedTurns();
    writeFileSync(gate, "finish");
    await poll(checkBack).toBe("started");
    expect(await endedTurns() - before, "both of the person's turns came first").toBeGreaterThanOrEqual(2);
    await poll(async () => (await endedTurns()) - before).toBe(3);
    expect((await messages()).filter((message) => /could not start/.test(JSON.stringify(message)))).toEqual([]);
  } finally {
    await fixture.close();
    await removeTempDir(folder);
  }
}, hostTimeout(90_000));
