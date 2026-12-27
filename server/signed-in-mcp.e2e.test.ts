import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-omb.ts";
import { RemoteMcpClient } from "./mcp-http.ts";
import { startFakeHttpMcp } from "./testing/fake-http-mcp-server.ts";
import { startFakeOAuth } from "./testing/fake-oauth-server.ts";

it("a server someone signed in to keeps working when the sign-in's token ends during a task, on the same engine", async () => {
  const over = new Set<string>();
  const oauth = await startFakeOAuth();
  const mcp = await startFakeHttpMcp({ tools: [{ name: "search" }], wwwAuthenticate: oauth.challenge, acceptBearer: (authorization) => oauth.isValid(authorization) && !over.has(authorization!) });
  const scratch = mkdtempSync(join(tmpdir(), "omb-signed-in-mcp-"));
  const gate = join(scratch, "finish"), launches = join(scratch, "launches.jsonl"), startedUp = join(scratch, "started-up.json");
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_CLAUDE_LAUNCHES: launches,
    FAKE_CLAUDE_MCP_RECONNECT: join(scratch, "relists.jsonl"), FAKE_CLAUDE_INIT_DUMP: startedUp, OMB_ENGINE_PRESTART: "unmetered" });
  const send = (method: string, path: string, body?: unknown, authorization?: string) => fetch(fixture.info.url + path, {
    method, headers: { "content-type": "application/json", ...(authorization ? { authorization } : { origin: fixture.info.url }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const api = async (method: string, path: string, body?: unknown, expected = 200) => {
    const response = await send(method, path, body), result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result).slice(0, 400)}`).toBe(expected);
    return result;
  };
  const clients: RemoteMcpClient[] = [];
  /** The test makes an engine's calls, with the server exactly as the engine was given it. */
  const connect = async (mount: any) => {
    const client = new RemoteMcpClient(mount);
    clients.push(client);
    await client.initialize("engine", AbortSignal.timeout(20_000));
    return () => client.request("tools/call", { name: "search", arguments: {} }, AbortSignal.timeout(20_000)) as Promise<any>;
  };
  /** The bots' engines started so far, each with the servers it was given (none once its files are gone). */
  const engines = () => readFileSync(launches, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pid: number; argv: string[] }).map(({ pid, argv }) => {
    const config = argv[argv.indexOf("--mcp-config") + 1]!;
    return { pid, servers: (argv.includes("--mcp-config") && existsSync(config) ? JSON.parse(readFileSync(config, "utf8")).mcpServers : {}) as Record<string, any> };
  });
  try {
    await api("POST", "/api/mcp/servers", { name: "docs", type: "http", url: mcp.url }, 201);
    await api("PATCH", "/api/mcp/servers/docs", { enabled: true });
    const { auth } = await api("POST", "/api/mcp/servers/docs/sign-in");
    await (await fetch(auth.authorizationUrl)).text();
    await expect.poll(async () => (await api("GET", "/api/mcp/servers")).servers[0].auth, { timeout: 20_000 }).toBe("signed-in");

    const iris = (await api("POST", "/api/bots", { name: "Iris" }, 201)).bot;
    const turn = async (text: string, sendId: string, threadId = iris.threadId, to = `/api/bots/${iris.id}`) => {
      rmSync(gate, { force: true });
      await api("POST", `${to}/messages`, { threadId, text, sendId }, 202);
      let engine: any;
      await expect.poll(() => {
        engine = existsSync(fixture.fixtureDumpPath) ? JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) : null;
        return JSON.stringify(engine?.prompt ?? "");
      }, { timeout: 20_000 }).toContain(text);
      return engine as { pid: number; mcpConfig: { mcpServers: Record<string, any> } };
    };
    const endTurn = async () => {
      writeFileSync(gate, "");
      await expect.poll(async () => (await api("GET", "/api/bots")).bots.find((bot: any) => bot.id === iris.id)?.busy, { timeout: 20_000 }).toBe(false);
    };
    const ran = { content: [{ type: "text", text: "remote execution recorded" }] };

    const first = await turn("Read the docs", "signed-in-mcp-e2e-send-0001");
    const { docs, agents } = first.mcpConfig.mcpServers, call = await connect(docs);
    expect(await call()).toEqual(ran);
    const token = mcp.seenHeaders.at(-1)!.authorization!;
    over.add(token);
    expect(await call(), "the task goes on after the token ended").toEqual(ran);
    expect(oauth.counts.refresh).toBe(1);
    expect(JSON.stringify(first.mcpConfig), "the engine never holds the sign-in").not.toContain(token.slice("Bearer ".length));

    // Its bearer opens these servers and nothing else, and no other bearer opens them.
    const agentsBearer = `Bearer ${agents.env.OMB_COMMS_TOKEN}`, path = new URL(docs.url).pathname;
    expect((await send("GET", "/api/internal/agents", undefined, agentsBearer)).status).toBe(200);
    expect((await send("GET", "/api/internal/agents", undefined, docs.headers.authorization)).status).toBe(403);
    expect((await send("POST", path, { jsonrpc: "2.0", id: 1, method: "tools/list" }, agentsBearer)).status).toBe(403);
    const reached = mcp.seenHeaders.length;
    expect((await fetch(docs.url, { headers: { ...docs.headers, "x-forwarded-for": "203.0.113.9" } })).status, "from another computer").toBe(403);
    expect(mcp.seenHeaders.length).toBe(reached);

    await endTurn();
    expect(await call(), "between two turns").toEqual(ran);
    const second = await turn("Read them again", "signed-in-mcp-e2e-send-0002");
    expect(second.pid, "a renewal starts no new engine").toBe(first.pid);

    // The engine of the bot's next conversation starts before its first message, reaches the server, and takes the message.
    const { task } = await api("POST", `/api/bots/${iris.id}/tasks`, { select: false }, 201);
    let spare: ReturnType<typeof engines>[number] | undefined;
    await expect.poll(() => (spare = engines().find((engine) => engine.pid !== first.pid && engine.servers.docs))?.pid, { timeout: 20_000 }).toBeDefined();
    const { pid, servers } = spare!;
    expect(await (await connect(servers.docs))()).toEqual(ran);
    // A message takes only an engine that has started up.
    await expect.poll(() => JSON.parse(readFileSync(startedUp, "utf8")).pid, { timeout: 20_000 }).toBe(pid);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const ahead = await turn("Read them in another chat", "signed-in-mcp-e2e-send-0003", task.threadId);
    expect(ahead.pid).toBe(pid);
    expect(ahead.mcpConfig.mcpServers.docs).toEqual(servers.docs);

    // In a room too, with a bearer of the room's own.
    await endTurn();
    const bob = (await api("POST", "/api/bots", { name: "Bob" }, 201)).bot;
    const { group } = await api("POST", "/api/groups", { name: "Studio", memberIds: [iris.id, bob.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: iris.id } } }, 201);
    const there = (await turn("Read them in the room", "signed-in-mcp-e2e-send-0004", group.threadId, `/api/groups/${group.id}`)).mcpConfig.mcpServers.docs;
    expect(there).toEqual({ ...docs, headers: { authorization: expect.stringMatching(/^Bearer /) } });
    expect(there.headers.authorization).not.toBe(docs.headers.authorization);
    expect(await (await connect(there))()).toEqual(ran);

    await api("PATCH", "/api/mcp/servers/docs", { enabled: false });
    expect(await call()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("was changed or turned off") }] });
    await api("PATCH", "/api/mcp/servers/docs", { enabled: true });
    expect(await call()).toEqual(ran);
    await api("POST", `/api/bots/${iris.id}/interrupt`, { threadId: iris.threadId });
    await expect(call(), "after a Stop").rejects.toMatchObject({ status: 403 });
  } finally {
    for (const client of clients) await client.close().catch(() => {});
    await fixture.close();
    await mcp.close();
    await oauth.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);
