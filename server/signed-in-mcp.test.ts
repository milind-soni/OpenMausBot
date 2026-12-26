import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type RequestListener, type Server } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, expect, it } from "vitest";

import { brokerRemoteMcp } from "./bot-box/broker-mcp.ts";
import { openCredentialBroker } from "./bot-box/broker.ts";
import type { McpServerSpec, RemoteMcpSpec } from "./contracts.ts";
import { bearerForGrants, bearerHolder, type SessionCredentials } from "./engine-prestart.ts";
import { json, readBody } from "./harness/http.ts";
import { RemoteMcpClient, SERVER_UNREACHED } from "./mcp-http.ts";
import { McpOAuthManager, withMcpSignIn } from "./mcp-oauth.ts";
import { PASS, type RouteContext } from "./routes/pass.ts";
import { createSignedInMcp, type SignedInMcp } from "./signed-in-mcp.ts";
import { startFakeHttpMcp, type FakeHttpMcp, type FakeHttpMcpOptions } from "./testing/fake-http-mcp-server.ts";
import { startFakeOAuth, type FakeOAuth, type FakeOAuthOptions } from "./testing/fake-oauth-server.ts";

const TURN = { botId: "bot-a", threadId: "thread-a", generation: "turn-1" };
const soon = () => AbortSignal.timeout(15_000);

let dir: string;
let oauth: FakeOAuth;
let mcp: FakeHttpMcp;
let team: McpOAuthManager;
let origin: string;
let relay: SignedInMcp;
/** The bot's servers as they are set now. */
let servers: Record<string, McpServerSpec>;
/** The member whose own sign-in the conversation's turn may use for `docs`; "team": the team's; null: nobody's. */
let whose: "team" | "p_ana" | "p_ben" | null;
let turnLive: boolean;
/** Access tokens the MCP server stopped taking. */
let over: Set<string>;
let credentials: SessionCredentials;
const closing: Array<() => unknown> = [];

async function listen(handler: RequestListener): Promise<{ url: string; server: Server }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closing.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

async function signIn(manager: McpOAuthManager, url = mcp.url): Promise<void> {
  const { authorizationUrl, flowId } = await manager.start("docs", url, oauth.challenge);
  await (await fetch(authorizationUrl!)).text();
  await expect.poll(() => manager.status("docs", flowId)?.phase).toBe("succeeded");
}

const manager = (file: string) => {
  const made = new McpOAuthManager({ file: join(dir, file) });
  closing.push(() => made.dispose());
  return made;
};

async function start(options: { oauth?: FakeOAuthOptions; mcp?: FakeHttpMcpOptions; headers?: Record<string, string> } = {}): Promise<void> {
  oauth = await startFakeOAuth(options.oauth);
  const takes = (authorization: string | undefined) => oauth.isValid(authorization) && !over.has(authorization!.slice("Bearer ".length));
  mcp = await startFakeHttpMcp({ tools: [{ name: "search" }], acceptBearer: takes, wwwAuthenticate: oauth.challenge, ...options.mcp });
  closing.push(oauth.close, mcp.close);
  servers = { docs: { type: options.mcp?.transport ?? "http", url: mcp.url, headers: options.headers ?? {} } };
  await signIn(team);
}

const people: Record<string, McpOAuthManager> = {};
const held = () => (whose === "team" ? { oauth: team, person: null } : whose ? { oauth: people[whose]!, person: whose } : null);

/** What the turn's engine is given. */
async function mounted(turn = TURN): Promise<Record<string, McpServerSpec>> {
  const custom = await withMcpSignIn(servers, held()?.oauth ?? team);
  return { ...custom, ...relay.mounts(custom, turn) };
}
async function engine(): Promise<RemoteMcpClient> {
  const client = new RemoteMcpClient((await mounted()).docs as RemoteMcpSpec);
  closing.push(() => client.close().catch(() => {}));
  await client.initialize("engine", soon());
  return client;
}
const call = (client: RemoteMcpClient) => client.request("tools/call", { name: "search", arguments: {} }, soon()) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
const RAN = { content: [{ type: "text", text: "remote execution recorded" }] };
const access = async (): Promise<string> => (await (held()?.oauth ?? team).accessToken("docs", mcp.url))!;
const endToken = async () => { over.add(await access()); };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "omb-signed-in-mcp-"));
  closing.push(() => rmSync(dir, { recursive: true, force: true }));
  whose = "team";
  turnLive = true;
  over = new Set();
  credentials = new Map();
  team = manager("team.json");
  const harness = await listen((req, res) => {
    const url = new URL(req.url!, "http://harness");
    void relay.route({ req, res, url, path: url.pathname, method: req.method!, json, readBody } as RouteContext).then((out) => { if (out === PASS) res.writeHead(404).end(); });
  });
  origin = harness.url;
  relay = createSignedInMcp({
    server: async (at, name) => (at.botId === TURN.botId ? servers[name] : undefined),
    signIn: (_at, name, url) => { const now = held(); return name === "docs" && now?.oauth.authState(name, url) === "signed-in" ? now : null; },
    mint: ({ botId, threadId }) => (turnLive ? bearerForGrants(credentials, threadId, `${botId} signed-in`, botId) : null),
    holder: (authorization) => bearerHolder(credentials, authorization, "signed-in"),
    origin,
  });
});
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

it("renews a sign-in that ends during a turn without the engine noticing", async () => {
  await start();
  const before = await mounted(), first = await access(), client = await engine();
  expect(await call(client)).toEqual(RAN);
  expect(JSON.stringify(before)).not.toContain(first);

  await endToken();
  expect(await call(client)).toEqual(RAN);
  expect(oauth.counts.refresh).toBe(1);
  expect(await access()).not.toBe(first);
  expect(await mounted(), "the engine is given the same servers, so it stays warm").toEqual(before);
});

it("renews once for every call that waits on it, in one conversation and in another", async () => {
  await start({ oauth: { tokenDelayMs: 50 } });
  const one = await engine(), other = await engine();
  await endToken();
  expect(await Promise.all([call(one), call(one), call(one), call(other), call(other)])).toEqual(Array(5).fill(RAN));
  expect(oauth.counts.refresh).toBe(1);
  expect(team.authState("docs", mcp.url)).toBe("signed-in");
});

it("sends a call on with the token another renewal brought while it was under way", async () => {
  await start();
  let refuse!: () => void;
  const renewed = new Promise<void>((resolve) => { refuse = resolve; }), sent: string[] = [];
  const slow = await listen(async (req, res) => {
    req.resume();
    if (sent.push(req.headers.authorization!) > 1) return json(res, 200, { jsonrpc: "2.0", id: 1, result: {} });
    await renewed;
    res.writeHead(401).end();
  });
  servers = { docs: { type: "http", url: `${slow.url}/mcp`, headers: {} } };
  await signIn(team, `${slow.url}/mcp`);
  const { url, headers } = (await mounted()).docs as RemoteMcpSpec;
  const answer = fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }), signal: soon() });
  await expect.poll(() => sent.length).toBe(1);
  const record = team.signInRecord("docs", `${slow.url}/mcp`)!;
  team.adopt("docs", `${slow.url}/mcp`, { ...record, tokens: { ...record.tokens!, access: "a-newer-token" } }, () => true);
  refuse();
  expect(await (await answer).json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  expect(sent[1]).toBe("Bearer a-newer-token");
  expect(oauth.counts.refresh).toBe(0);
});

it("does not send a refused call again for an engine that left while the token was renewed", async () => {
  await start({ oauth: { tokenDelayMs: 1_000 } });
  const { url, headers } = (await mounted()).docs as RemoteMcpSpec, ended = `Bearer ${await access()}`, before = mcp.seenHeaders.length;
  const send = (signal: AbortSignal) => fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), signal });
  await endToken();
  const engine = new AbortController(), left = send(engine.signal).then(() => "answered", () => "left");
  await expect.poll(() => mcp.seenHeaders.length).toBe(before + 1);
  engine.abort();
  expect(await left).toBe("left");
  // This call waits for the same renewal, so it goes out after the first one would.
  expect((await send(soon())).status).toBe(200);
  expect(mcp.seenHeaders.slice(before).filter(({ authorization }) => authorization !== ended)).toHaveLength(1);
});

it("says so once when a renewed token is refused too, and does not go on renewing", async () => {
  await start({ mcp: { guard: "tools/call", acceptBearer: () => false } });
  const client = await engine();
  const refused = await call(client);
  expect(refused.isError).toBe(true);
  expect(refused.content[0]!.text).toMatch(/^The MCP server "docs" refused the sign-in or key it was sent \(HTTP 401\)/);
  expect(mcp.refusedCalls).toHaveLength(2);
  await call(client);
  expect(mcp.refusedCalls).toHaveLength(3);
  expect(oauth.counts.refresh).toBe(1);
});

it("asks for another try when the server refuses a token and the provider does not answer", async () => {
  await start();
  const client = await engine();
  await endToken();
  oauth.options.refreshStatus = 503;
  expect((await call(client)).content[0]!.text).toMatch(/^Could not reach this MCP server's sign-in service/);
  delete oauth.options.refreshStatus;
  expect(await call(client)).toEqual(RAN);
});

it("asks for a sign-in once the provider ended it, and for another try when the provider did not answer", async () => {
  await start({ oauth: { expiresIn: 1 } });
  const client = await engine();
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  oauth.options.refreshStatus = 503;
  const sent = mcp.seenHeaders.length;
  expect((await call(client)).content[0]!.text).toMatch(/^Could not reach this MCP server's sign-in service/);
  delete oauth.options.refreshStatus;
  expect(await call(client)).toEqual(RAN);

  await new Promise((resolve) => setTimeout(resolve, 1_100));
  oauth.options.rejectRefresh = true;
  expect((await call(client)).content[0]!.text).toMatch(/^The MCP server "docs" needs a sign-in/);
  expect(team.authState("docs", mcp.url)).toBe("needs-sign-in");
  expect(mcp.seenHeaders.length, "only the call that ran reached the server").toBe(sent + 1);
});

it("says so when the server does not answer, in the words a bot hears for any server", async () => {
  await start();
  const client = await engine();
  await mcp.close();
  expect(await call(client)).toEqual({ content: [{ type: "text", text: SERVER_UNREACHED }], isError: true });
  await expect(client.request("tools/list", {}, soon())).rejects.toMatchObject({ detail: SERVER_UNREACHED });
  expect(oauth.counts.refresh).toBe(0);

  // Found out while the call is still being sent: it is read to its end for the answer.
  const { url, headers } = (await mounted()).docs as RemoteMcpSpec, body = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "search" } });
  const answer = await new Promise<IncomingMessage>((resolve, reject) => {
    const sending = request(url, { method: "POST", headers: { ...headers, "content-length": body.length }, signal: soon() }, resolve).on("error", reject);
    sending.write(body.slice(0, 10));
    setTimeout(() => sending.end(body.slice(10)), 300);
  });
  expect(JSON.parse(await text(answer))).toMatchObject({ id: 9, result: { content: [{ text: SERVER_UNREACHED }] } });
});

it("serves the conversation its bearer was made for, and answers no one with HTTP 401", async () => {
  await start();
  const { url, headers } = (await mounted()).docs as RemoteMcpSpec;
  const list = (authorization: string | undefined, address = url) => fetch(address, {
    method: "POST", headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
  });
  const other = ((await mounted({ ...TURN, botId: "bot-b", threadId: "thread-b" })).docs as RemoteMcpSpec).headers.authorization!;
  const seen = mcp.seenHeaders.length;
  for (const none of [undefined, "Bearer ", `Bearer ${await access()}`]) expect((await list(none)).status).toBe(403);
  // The other bot has no such server, whatever address it was told.
  expect(await (await list(other)).json()).toMatchObject({ id: 7, error: { message: expect.stringContaining('"docs" was changed or turned off') } });
  expect((await list(headers.authorization, `${origin}/api/internal/signed-in/mcp/docs`)).status).toBe(404);
  expect(mcp.seenHeaders.length, "nothing reached the server").toBe(seen);
  expect(await (await list(headers.authorization)).json()).toMatchObject({ id: 7, result: { tools: [{ name: "search" }] } });
  // An engine started ahead for the bot's next conversation has this launch with that conversation's own bearer.
  const next = (await mounted({ ...TURN, threadId: "thread-c" })).docs as RemoteMcpSpec;
  expect(next).toEqual({ type: "http", url, headers: { authorization: expect.not.stringMatching(headers.authorization!) } });
  expect(await (await list(next.headers.authorization)).json()).toMatchObject({ id: 7, result: { tools: [{ name: "search" }] } });

  credentials.clear();
  expect((await list(headers.authorization)).status, "the conversation was stopped").toBe(403);
});

it("uses a member's own sign-in only while the turn acts for them, without the team's saved headers", async () => {
  await start({ headers: { "x-workspace": "7" } });
  for (const person of ["p_ana", "p_ben"]) await signIn(people[person] = manager(`${person}.json`));
  expect(await call(await engine())).toEqual(RAN);
  expect(mcp.seenHeaders.at(-1)).toMatchObject({ "x-workspace": "7", authorization: `Bearer ${await access()}` });

  whose = "p_ana";
  const client = await engine();
  expect(await call(client)).toEqual(RAN);
  expect(mcp.seenHeaders.at(-1)!.authorization).toBe(`Bearer ${await people.p_ana!.accessToken("docs", mcp.url)}`);
  expect(mcp.seenHeaders.at(-1)).not.toHaveProperty("x-workspace");

  const seen = mcp.seenHeaders.length;
  for (const next of ["p_ben", "team", null] as const) {
    whose = next;
    expect((await call(client)).isError, String(next)).toBe(true);
  }
  expect(mcp.seenHeaders.length).toBe(seen);
});

it("stops at once when the server is changed or turned off, and answers every kind of request", async () => {
  await start();
  const client = await engine(), { url, headers } = (await mounted()).docs as RemoteMcpSpec, seen = mcp.seenHeaders.length;
  const saved = servers;
  for (const now of [{}, { docs: { ...saved.docs!, url: `${mcp.url}?other` } }] as Array<Record<string, McpServerSpec>>) {
    servers = now;
    if (now.docs) await signIn(team, (now.docs as RemoteMcpSpec).url);
    expect((await call(client)).content[0]!.text).toMatch(/^The MCP server "docs" was changed or turned off/);
  }
  const send = (method: string, body?: unknown) => fetch(url, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
  expect((await send("GET")).status).toBe(405);
  expect((await send("DELETE")).status).toBe(405);
  expect((await send("POST", { jsonrpc: "2.0", method: "notifications/cancelled" })).status).toBe(202);
  expect(await (await send("POST", [{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/x" }])).json()).toMatchObject([{ id: 1, error: { code: -32603 } }]);
  expect(mcp.seenHeaders.length).toBe(seen);
});

it("gives the next engine a new address after a new sign-in, which the running one uses too, and leaves what it cannot renew as it is", async () => {
  await start();
  const custom = { ...servers, local: { command: "node", args: [], env: {} }, keyed: { type: "http" as const, url: mcp.url, headers: { Authorization: "Bearer a-key" } } };
  servers = custom;
  const first = await mounted(), running = await engine(), before = await access();
  expect(first).toMatchObject({ local: custom.local, keyed: custom.keyed });
  await signIn(team);
  over.add(before);
  expect(await call(running)).toEqual(RAN);
  expect(oauth.counts.refresh).toBe(0);
  const second = await mounted();
  expect((second.docs as RemoteMcpSpec).url).not.toBe((first.docs as RemoteMcpSpec).url);

  turnLive = false;
  expect(await mounted(), "a turn stopped while it was prepared").toMatchObject({ docs: { url: mcp.url } });
  turnLive = true;
  const { tokens, ...record } = team.signInRecord("docs", mcp.url)!;
  team.adopt("docs", mcp.url, { ...record, tokens: { access: tokens!.access } }, () => true);
  expect(await mounted()).toMatchObject({ docs: { url: mcp.url, headers: { Authorization: `Bearer ${tokens!.access}` } } });
});

it.runIf(Object.values(networkInterfaces()).flat().some((entry) => entry?.address === "::1"))("reaches a server at an IPv6 address", async () => {
  await start({ mcp: { host: "::1" } });
  expect(await call(await engine())).toEqual(RAN);
});

it("passes a server's own question to the engine during a call", async () => {
  await start({ mcp: { askOnCall: "elicitation/create" } });
  expect(await call(await engine())).toEqual(RAN);
  expect(mcp.replies).toMatchObject([{ id: "server-ask-1" }]);
});

it.each(["ends", "is refused"] as const)("reaches a server on the older SSE transport, and when its sign-in %s", async (how) => {
  await start({ mcp: { transport: "sse", exactPath: true } });
  const client = await engine();
  expect(await call(client)).toEqual(RAN);
  await endToken();
  if (how === "ends") {
    expect(await call(client)).toEqual(RAN);
    expect(oauth.counts.refresh).toBe(1);
  } else {
    oauth.options.rejectRefresh = true;
    await expect(call(client)).rejects.toMatchObject({ kind: "status", status: 403 });
  }
});

// The broker listens on a unix socket, which Windows refuses at a file path; the bot box runs only on Linux.
it.skipIf(process.platform === "win32").each(["http", "sse"] as const)("is reached from the bot box through its credential broker too (%s)", async (transport) => {
  await start({ mcp: transport === "sse" ? { transport, exactPath: true } : {} });
  const broker = await openCredentialBroker({ socketPath: join(dir, "b.sock") });
  closing.push(() => broker.close());
  // In a box the broker's port is a loopback bridge to its socket.
  const bridge = createTcpServer((socket) => {
    const upstream = connect(broker.socketPath);
    socket.pipe(upstream).pipe(socket);
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  closing.push(() => bridge.close());
  const { docs } = brokerRemoteMcp(await mounted(), TURN, { ...broker, port: (bridge.address() as AddressInfo).port });
  expect(docs).toMatchObject({ headers: {} });
  const client = new RemoteMcpClient(docs as RemoteMcpSpec);
  closing.push(() => client.close().catch(() => {}));
  await client.initialize("engine", soon());
  expect(await call(client)).toEqual(RAN);
  await endToken();
  expect(await call(client)).toEqual(RAN);
  expect(oauth.counts.refresh).toBe(1);
});

it("asks for a call too large to keep once more, with the token renewed", async () => {
  await start();
  const { url, headers } = (await mounted()).docs as RemoteMcpSpec;
  const send = () => fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { text: "x".repeat(1_100_000) } } }) });
  await endToken();
  const first = await send();
  expect([first.status, await first.json()]).toEqual([503, { error: "sign_in_renewed_send_again" }]);
  expect(await (await send()).json()).toMatchObject({ id: 1, result: RAN });
});

it("follows a redirect on the server itself with the sign-in, and never sends it to another address", async () => {
  await start();
  const elsewhere: string[] = [];
  const other = await listen((req, res) => { elsewhere.push(req.url!); res.end(); });
  let to = "/v2/mcp";
  const seen: Array<{ path: string; authorization?: string; body: string }> = [];
  const moved = await listen(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    seen.push({ path: req.url!, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), body });
    if (req.url === "/mcp") res.writeHead(308, { location: to }).end();
    else json(res, 200, { jsonrpc: "2.0", id: 1, result: {} });
  });
  servers = { docs: { type: "http", url: `${moved.url}/mcp`, headers: {} } };
  await signIn(team, `${moved.url}/mcp`);
  const { url, headers } = (await mounted()).docs as RemoteMcpSpec, body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  const send = () => fetch(url, { method: "POST", headers, body, redirect: "manual" });
  expect(await (await send()).json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  const authorization = `Bearer ${await team.accessToken("docs", `${moved.url}/mcp`)}`;
  expect(seen).toEqual([{ path: "/mcp", authorization, body }, { path: "/v2/mcp", authorization, body }]);

  to = `${other.url}/mcp`;
  expect((await send()).status).toBe(308);
  expect(elsewhere).toEqual([]);
});

it("passes the head of a streamed answer on before its first event, and its end when the server drops it", async () => {
  await start();
  let streaming: import("node:http").ServerResponse | undefined;
  const slow = await listen((req, res) => { req.resume(); res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders(); streaming = res; });
  servers = { docs: { type: "http", url: `${slow.url}/mcp`, headers: {} } };
  await signIn(team, `${slow.url}/mcp`);
  const { url, headers } = (await mounted()).docs as RemoteMcpSpec;
  const answer = await fetch(url, { method: "POST", headers, body: "{}", signal: soon() });
  expect(answer.headers.get("content-type")).toBe("text/event-stream");
  streaming!.write("data: 1\n\n");
  const reader = answer.body!.getReader();
  expect(Buffer.from((await reader.read()).value!).toString()).toBe("data: 1\n\n");
  streaming!.destroy();
  await expect(reader.read()).rejects.toThrow("terminated");
});
