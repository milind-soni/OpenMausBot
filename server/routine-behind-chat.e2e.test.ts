// An event comes while the person's own turn runs and one more of their messages waits. Their message gets the next turn,
// then the event's run starts: in the conversation its trigger keeps, and on a bot that may work in one thread at a time.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-omb.ts";
import type { RoutineRun } from "./routines.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it.each([
  { name: "in the conversation they share", sameConversation: true },
  { name: "on a bot that works in one thread at a time", sameConversation: false, threads: 1 },
])("answers the person's waiting message before the event's run that waited behind their turn, $name", async ({ sameConversation, threads }) => {
  const folder = mkdtempSync(join(tmpdir(), "omb-behind-chat-"));
  const gate = join(folder, "finish");
  writeFileSync(gate, "finish");
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate }, undefined, undefined, undefined, undefined, undefined, [], undefined, undefined,
    (config) => { if (threads) config.threads = { maxConcurrentPerBot: threads }; });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    expect(response.ok, `${method} ${path}: ${text}`).toBe(true);
    return JSON.parse(text);
  };
  const poll = <T>(read: () => Promise<T>) => expect.poll(read, { timeout: hostTimeout(30_000), interval: 100 });
  try {
    const { bot } = await api("POST", "/api/bots", { name: "Deployer" });
    const { credential } = await api("POST", "/api/webhooks", { name: "Deploys", prompt: "EVENT", botId: bot.id, sameConversation });
    const deliver = async (n: number) => expect((await fetch(credential.url, {
      method: "POST", body: JSON.stringify({ n }),
      headers: { authorization: `Bearer ${credential.secret}`, "content-type": "application/json", "idempotency-key": `event-${n}` },
    })).status).toBe(202);
    const runs = async (): Promise<RoutineRun[]> => (await api("GET", "/api/routines?from=0")).runs;
    const busy = async () => (await api("GET", "/api/bots?messages=0")).bots.find((candidate: { id: string }) => candidate.id === bot.id).busy;

    await deliver(1);
    await poll(async () => (await runs())[0]?.status).toBe("completed");
    await poll(busy).toBe(false);
    const threadId = (await runs())[0]!.threadId!;

    rmSync(gate);
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "FIRST question", threadId });
    await poll(busy).toBe(true);
    await api("POST", `/api/bots/${bot.id}/messages`, { text: "SECOND question", threadId, followUp: "queue" });
    await deliver(2);
    await poll(async () => (await runs()).some((run) => run.status === "queued" && run.deferredAt != null)).toBe(true);
    writeFileSync(gate, "finish");
    await poll(async () => (await runs()).filter((run) => run.status === "completed").length).toBe(2);

    const eventRun = (await runs()).find((run) => run.deferredAt != null)!;
    expect(eventRun.threadId === threadId).toBe(sameConversation);
    const { messages } = await api("GET", `/api/threads/${threadId}/messages?limit=100`) as { messages: Array<{ role: string; kind: string; text?: string; at: number }> };
    const endedTurns = messages.filter((message) => message.kind === "digest" && message.at <= eventRun.startedAt!);
    expect(endedTurns, "the first event's turn and both of the person's").toHaveLength(3);
    expect(messages.filter((message) => message.role === "user" && /question/.test(message.text ?? "")).map((message) => message.text)).toEqual(["FIRST question", "SECOND question"]);
    expect(messages.filter((message) => /could not start/.test(JSON.stringify(message)))).toEqual([]);
  } finally {
    await fixture.close();
    await removeTempDir(folder);
  }
}, hostTimeout(90_000));
