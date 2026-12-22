// A bot's durable inbox on a real server with a scripted fake engine: messages wait without running the bot, then the
// bot reads, replies to and finishes one from an ordinary chat through bot_inbox; the sender polls the reply.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

it("stores messages without running the bot, and the bot handles one from any chat", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000) });
    const value = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(value)}`).toBe(true);
    return value;
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const planPath = join(dataDir, "room-plan.json");
  const providerTurns = (): Array<{ botId: string; evidence: Array<{ step?: unknown; response: any }> }> => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  try {
    const bot = (await cli("new-bot", "--name", "Scout")).bot;
    const off = await api("GET", `/api/bots/${bot.id}/bot-inbox`);
    expect(off).toMatchObject({ enabled: false, address: `inbox:${bot.id}`, canManage: true, unread: 0, entries: [] });

    const on = await api("POST", `/api/bots/${bot.id}/bot-inbox`, { enabled: true });
    expect(on.key).toMatch(/^bik_/);
    expect(on.url).toBe(`${new URL(url).protocol}//127.0.0.1:${Number(new URL(url).port) + 1}/hooks/bot-inbox/${bot.id}/messages`);
    expect(readFileSync(join(dataDir, "bot-inbox.json"), "utf8")).not.toContain(on.key);

    const delivered = await fetch(on.url, {
      method: "POST",
      headers: { authorization: `Bearer ${on.key}`, "content-type": "application/json" },
      body: JSON.stringify({ sender: "advisor", message: "Please review the draft." }),
    });
    expect(delivered.status).toBe(202);
    const stored = await delivered.json() as { id: string; status: string };
    expect(stored).toMatchObject({ id: expect.any(String), status: "stored" });

    // No model turn started: no scripted turn ran and the bot's only task is still its main chat.
    expect(providerTurns()).toHaveLength(0);
    const parked = (await api("GET", "/api/bots?messages=0")).bots.find((candidate: any) => candidate.id === bot.id);
    expect(parked.busy).toBeFalsy();
    expect(parked.tasks).toHaveLength(1);
    const view = await api("GET", `/api/bots/${bot.id}/bot-inbox`);
    expect(view).toMatchObject({ unread: 1, entries: [{ id: stored.id, sender: "advisor", text: "Please review the draft.", status: "unread" }] });

    const plans: Record<string, { turns: unknown[] }> = {
      [bot.id]: { turns: [{
        steps: [
          { tool: "bot_inbox", arguments: { action: "list" }, expectError: false },
          { tool: "bot_inbox", arguments: { action: "read", id: stored.id }, expectError: false },
          { tool: "bot_inbox", arguments: { action: "reply", id: stored.id, text: "Reviewed; looks good." }, expectError: false },
          { tool: "bot_inbox", arguments: { action: "done", id: stored.id }, expectError: false },
        ],
        reply: "Handled the message in the inbox.",
      }] },
    };
    writeFileSync(planPath, JSON.stringify(plans));
    await cli("send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "Please check your inbox.");
    expect((await cli("wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "30")).status).toBe("settled");

    const turn = providerTurns().at(-1)!;
    expect(turn.botId).toBe(bot.id);
    const answers = turn.evidence.filter((entry) => entry.step).map((entry) => entry.response.result as { isError?: boolean; content?: Array<{ text: string }> });
    expect(answers).toHaveLength(4);
    expect(answers.every((answer) => !answer.isError)).toBe(true);
    const text = (index: number) => answers[index]!.content![0]!.text;
    expect(JSON.parse(text(0))).toMatchObject({ enabled: true, unread: 1, entries: [{ id: stored.id, sender: "advisor" }] });
    expect(text(1)).toContain("[UNTRUSTED BOT INBOX MESSAGE]");
    expect(text(1)).toContain("Please review the draft.");
    expect(text(2)).toContain("Reply saved");
    expect(text(3)).toContain("marked done");

    const polled = await fetch(`${on.url}/${stored.id}`, { headers: { authorization: `Bearer ${on.key}` } });
    expect(polled.status).toBe(200);
    expect(await polled.json()).toMatchObject({ id: stored.id, sender: "advisor", status: "done", reply: { text: "Reviewed; looks good.", by: "bot" } });
    expect((await api("GET", `/api/bots/${bot.id}/bot-inbox`)).entries[0]).toMatchObject({ status: "done", reply: { text: "Reviewed; looks good." } });

    await api("PATCH", `/api/bots/${bot.id}/bot-inbox`, { allowSenders: ["advisor"] });
    const refused = await fetch(on.url, { method: "POST", headers: { authorization: `Bearer ${on.key}`, "content-type": "application/json" },
      body: JSON.stringify({ sender: "stranger", message: "Not allowed." }) });
    expect(refused.status).toBe(403);

    const send = (body: unknown) => fetch(on.url, { method: "POST", headers: { authorization: `Bearer ${on.key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const first = await send({ sender: "advisor", message: "Retry me.", deliveryId: "retry-1" });
    const again = await send({ sender: "advisor", message: "Retry me.", deliveryId: "retry-1" });
    expect(first.status).toBe(202);
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual(await first.json());
    expect((await api("GET", `/api/bots/${bot.id}/bot-inbox`)).entries.filter((entry: any) => entry.id === "retry-1")).toHaveLength(1);
    expect((await send({ sender: "advisor", message: "A different message.", deliveryId: "retry-1" })).status).toBe(409);
    await send({ sender: "advisor", message: "Twice." });
    await send({ sender: "advisor", message: "Twice." });
    expect((await api("GET", `/api/bots/${bot.id}/bot-inbox`)).entries.filter((entry: any) => entry.text === "Twice.")).toHaveLength(2);
    expect(providerTurns()).toHaveLength(1);
  } finally {
    await fixture.close();
  }
}, hostTimeout(120_000));

it("keeps its key, settings and messages across a restart", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  let child: ChildProcess = fixture.child;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000) });
    const value = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(value)}`).toBe(true);
    return value;
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  try {
    const bot = (await cli("new-bot", "--name", "Scout")).bot;
    const on = await api("POST", `/api/bots/${bot.id}/bot-inbox`, { enabled: true });
    await api("PATCH", `/api/bots/${bot.id}/bot-inbox`, { allowSenders: ["advisor"], notify: false });
    const delivered = await fetch(on.url, { method: "POST", headers: { authorization: `Bearer ${on.key}`, "content-type": "application/json" },
      body: JSON.stringify({ sender: "advisor", message: "Before the restart." }) });
    expect(delivered.status).toBe(202);
    const stored = await delivered.json() as { id: string };

    await waitForExit(child, { signal: "SIGTERM" });
    const env = verificationServerEnvironment({}, dataDir, Number(new URL(url).port));
    const log = openSync(fixture.info.logPath, "a", 0o600);
    child = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 30_000 }).toBe(true);

    const view = await api("GET", `/api/bots/${bot.id}/bot-inbox`);
    expect(view).toMatchObject({ enabled: true, allowSenders: ["advisor"], notify: false, unread: 1 });
    expect(view.entries[0]).toMatchObject({ id: stored.id, sender: "advisor", text: "Before the restart.", status: "unread" });
    const polled = await fetch(`${on.url}/${stored.id}`, { headers: { authorization: `Bearer ${on.key}` } });
    expect(polled.status).toBe(200);
    expect(await polled.json()).toMatchObject({ id: stored.id, status: "unread" });
    const next = await fetch(on.url, { method: "POST", headers: { authorization: `Bearer ${on.key}`, "content-type": "application/json" },
      body: JSON.stringify({ sender: "advisor", message: "After the restart." }) });
    expect(next.status).toBe(202);
    expect((await api("GET", `/api/bots/${bot.id}/bot-inbox`)).entries).toHaveLength(2);
  } finally {
    if (child !== fixture.child) await waitForExit(child, { signal: "SIGTERM" });
    await fixture.close();
  }
}, hostTimeout(120_000));
