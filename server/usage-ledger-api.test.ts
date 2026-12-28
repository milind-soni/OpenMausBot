import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, type VerificationServer } from "../scripts/control-omb.ts";

type Answer = "ack" | "reset" | "hang";

async function startReceiver(answers: Answer[]) {
  const received: Array<{ method: string; contentType: string; body: any }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ method: req.method ?? "", contentType: req.headers["content-type"] ?? "", body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      const answer = answers[received.length - 1];
      if (answer === "ack") res.writeHead(204).end();
      else if (answer === "reset") req.socket.destroy();
    });
  });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  return {
    url: `http://127.0.0.1:${port}/usage`,
    received,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

describe("usage ledger through real turns", () => {
  let session: VerificationServer;

  beforeEach(async () => {
    session = await launchVerificationServer();
  }, 60_000);

  afterEach(async () => {
    console.info(JSON.stringify(session.info));
    await session.close();
  });

  const control = (args: string[]) => runControlOmb([...args, "--url", session.info.url]) as Promise<any>;
  const api = (path: string, init: RequestInit = {}) => fetch(`${session.info.url}${path}`, init);
  const jsonRequest = (body: unknown, token?: string): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const pair = async (label: string, scopes?: string[]) => {
    const opened = (await (await api("/api/auth/pairing", jsonRequest(scopes ? { scopes } : {}))).json()) as { code: string };
    const paired = (await (await api("/api/auth/pair", jsonRequest({ code: opened.code, label }))).json()) as { token: string };
    expect(paired.token).toBeTypeOf("string");
    return paired.token;
  };

  it("writes one row per settled turn naming who asked, and reports it by person, bot and model", async () => {
    const created = await control(["new-bot", "--name", "Ledger probe"]);
    const botId = created.bot.id as string;

    await control(["send", "--bot", botId, "--text", "hello from the owner"]);
    expect(JSON.stringify(await control(["wait", "--bot", botId, "--timeout", "30"]))).toContain("settled");

    const phone = await pair("Ada's phone");
    const sent = await api(`/api/bots/${encodeURIComponent(botId)}/messages`, jsonRequest({ text: "hello from a phone" }, phone));
    expect([200, 201, 202]).toContain(sent.status);
    expect(JSON.stringify(await control(["wait", "--bot", botId, "--timeout", "30"]))).toContain("settled");

    const file = join(session.info.dataDir, "usage", `${new Date().toISOString().slice(0, 7)}.jsonl`);
    await expect.poll(() => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0), { timeout: 10_000 }).toBe(2);
    const rows = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(rows[0]).toMatchObject({
      botId, botName: "Ledger probe", instanceId: "claude", driverKind: "claudeAgent", costUsd: 0.01, trigger: { kind: "owner" },
    });
    expect(rows[0].input).toBeGreaterThanOrEqual(10);
    expect(rows[0].output).toBeGreaterThanOrEqual(1);
    expect(rows[0].model).toBeTypeOf("string");
    expect(rows[1]).toMatchObject({ botId, costUsd: 0.01, trigger: { kind: "user", label: "Ada's phone" } });
    expect(readFileSync(file, "utf8")).not.toContain("hello from");

    const byUser = (await (await api("/api/usage?groupBy=user")).json()) as any;
    expect(byUser.groups.map((g: any) => [g.key, g.turns, g.costUsd])).toEqual(
      expect.arrayContaining([["owner", 1, 0.01], ["user:ada's phone", 1, 0.01]]),
    );
    expect(byUser.total).toMatchObject({ turns: 2, unpriced: 0 });
    expect(byUser.total.costUsd).toBeCloseTo(0.02, 6);
    const byBot = (await (await api("/api/usage?groupBy=bot")).json()) as any;
    expect(byBot.groups).toEqual([expect.objectContaining({ key: `bot:${botId}`, label: "Ledger probe", turns: 2 })]);

    const csv = await api("/api/usage.csv");
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect((await csv.text()).trim().split("\n")).toHaveLength(3);

    const client = await pair("Client phone", ["client"]);
    expect((await api("/api/usage", { headers: { authorization: `Bearer ${client}` } })).status).toBe(403);
    expect((await api("/api/usage.csv", { headers: { authorization: `Bearer ${client}` } })).status).toBe(403);
  }, 120_000);
});

describe("post-turn hook through real turns", () => {
  let session: VerificationServer;
  let receiver: Awaited<ReturnType<typeof startReceiver>>;

  beforeEach(async () => {
    receiver = await startReceiver(["ack", "reset", "hang"]);
    session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, (config) => {
      config.postTurnHook = { url: receiver.url, timeoutMs: 300 };
    });
  }, 60_000);

  afterEach(async () => {
    try {
      if (session) { console.info(JSON.stringify(session.info)); await session.close(); }
    } finally {
      await receiver.close();
    }
  });

  const control = (args: string[]) => runControlOmb([...args, "--url", session.info.url]) as Promise<any>;
  const usageRows = () => {
    const file = join(session.info.dataDir, "usage", `${new Date().toISOString().slice(0, 7)}.jsonl`);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  };
  const hookLines = () => readFileSync(session.info.logPath, "utf8").split("\n").filter((line) => line.includes("post-turn hook:"));

  it("posts each settled turn's record once, and a callback that fails or never answers costs no usage row", async () => {
    const created = await control(["new-bot", "--name", "Hook probe"]);
    const botId = created.bot.id as string;

    for (const [turn, text] of ["first", "second", "third"].entries()) {
      await control(["send", "--bot", botId, "--text", text]);
      expect(JSON.stringify(await control(["wait", "--bot", botId, "--timeout", "30"]))).toContain("settled");
      await expect.poll(() => usageRows().length, { timeout: 10_000 }).toBe(turn + 1);
    }
    await expect.poll(() => hookLines().length, { timeout: 10_000 }).toBe(2);

    const rows = usageRows();
    await session.close();
    expect(rows.map((row) => row.usageStatus)).toEqual(["complete", "complete", "complete"]);
    expect(receiver.received.map(({ method, contentType, body }) => [method, contentType, body.turnId]))
      .toEqual(rows.map((row) => ["POST", "application/json", row.turnId]));
    for (const { body } of receiver.received) {
      const row = rows.find((candidate) => candidate.turnId === body.turnId)!;
      expect(body).toEqual({
        botId, threadId: row.threadId, turnId: row.turnId, runId: null, usageStatus: "complete",
        input: row.input, cachedInput: row.cachedInput ?? null, output: row.output, reasoning: row.reasoning ?? null,
        costUsd: row.costUsd, costSource: row.costSource ?? null, billing: row.billing ?? null,
        model: row.model, driverKind: row.driverKind, outcome: row.outcome ?? null,
      });
    }
    expect(hookLines()).toEqual([
      expect.stringContaining(`post-turn hook: turn ${rows[1].turnId} of ${rows[1].threadId} failed (`),
      expect.stringContaining(`post-turn hook: turn ${rows[2].turnId} of ${rows[2].threadId} failed (`),
    ]);
  }, 120_000);
});

// Windows ends the server on SIGTERM at once, without its shutdown hooks, so there is no wait to see.
describe.skipIf(process.platform === "win32")("post-turn hook at shutdown", () => {
  let session: VerificationServer;
  let receiver: { url: string; received: unknown[]; delivered: number; release(): void; close(): Promise<void> };

  beforeEach(async () => {
    // A callback that answers only once the test has started the shutdown, so it is still in flight then.
    const received: unknown[] = [];
    let release = () => {};
    const answered = new Promise<void>((resolve) => { release = resolve; });
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.on("close", () => { if (res.writableFinished) receiver.delivered++; });
        void answered.then(() => { if (!res.destroyed) res.writeHead(204).end(); });
      });
    });
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
    receiver = {
      url: `http://127.0.0.1:${port}/usage`, received, delivered: 0,
      release: () => release(),
      close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
    };
    session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, (config) => {
      config.postTurnHook = { url: receiver.url, timeoutMs: 4_000 };
    });
  }, 60_000);

  afterEach(async () => {
    try {
      if (session) { console.info(JSON.stringify(session.info)); await session.close(); }
    } finally {
      await receiver.close();
    }
  });

  const control = (args: string[]) => runControlOmb([...args, "--url", session.info.url]) as Promise<any>;
  const hookLines = () => readFileSync(session.info.logPath, "utf8").split("\n").filter((line) => line.includes("post-turn hook:"));

  it("waits for a callback that is still in flight when the server stops", async () => {
    const created = await control(["new-bot", "--name", "Drain probe"]);
    const botId = created.bot.id as string;

    await control(["send", "--bot", botId, "--text", "hello"]);
    expect(JSON.stringify(await control(["wait", "--bot", botId, "--timeout", "30"]))).toContain("settled");
    await expect.poll(() => receiver.received.length, { timeout: 10_000 }).toBe(1);

    // Nothing has answered it yet, so the shutdown has a callback to wait for.
    expect(receiver.delivered).toBe(0);
    const exited = new Promise((resolve) => session.child.once("close", resolve));
    const closing = session.close();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1_000))]);
    receiver.release();
    await closing;

    expect(receiver.delivered).toBe(1);
    expect(hookLines()).toEqual([]);
  }, 120_000);
});
