// examples/embedded-chat as a buyer runs it: its own process, a real server with a scripted AI provider, and requests like
// the page's. A relay between the two can lose an answer and shows which sessions the example opened.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transformSync } from "esbuild";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { createPlatformClient, createSessionClient } from "../packages/mausbot-sdk/src/index.ts";
import { runHeadless } from "./headless/main.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const root = join(import.meta.dirname, "..");
const poll = { timeout: hostTimeout(40_000), interval: 100 };
type Turn = { id: string; question: string; status: string; reply?: string; fresh: boolean };

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The example's files with the SDK installed beside them, as `npm install` leaves them. */
function installExample(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-chat-"));
  cleanups.push(() => removeTempDir(dir));
  cpSync(join(root, "examples", "embedded-chat"), dir, { recursive: true });
  const sdk = join(dir, "node_modules", "@mausbot", "sdk"), source = join(root, "packages", "mausbot-sdk");
  mkdirSync(join(sdk, "dist"), { recursive: true });
  cpSync(join(source, "package.json"), join(sdk, "package.json"));
  for (const file of readdirSync(join(source, "src")).filter((name) => /^\w+\.ts$/.test(name))) {
    writeFileSync(join(sdk, "dist", file.replace(/ts$/, "js")), transformSync(readFileSync(join(source, "src", file), "utf8"), { loader: "ts" }).code);
  }
  return dir;
}

function start(dir: string, keysFile: string, env: Record<string, string> = {}) {
  const child: ChildProcess = spawn(process.execPath, ["server.mjs", keysFile], {
    cwd: dir, env: { ...process.env, HOST: "", PORT: "0", ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  const said = { text: "" };
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => { said.text += chunk; });
  cleanups.push(() => waitForExit(child, { signal: "SIGTERM" }));
  return { child, said };
}

/** The AI provider: repeats what it was asked, holds its answer while `hold` is set and refuses the key while `refuse` is. */
async function scriptedProvider() {
  const state = { hold: false, refuse: false, asked: [] as string[] };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (!raw) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "scripted" }] }));
    const messages = JSON.parse(raw).messages as Array<{ role: string; content: unknown }>;
    state.asked.push(JSON.stringify(messages.filter(({ role }) => role === "user")));
    while (state.hold && !res.destroyed) await new Promise((resolve) => setTimeout(resolve, 20));
    if (state.refuse) return void res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Incorrect API key provided" } }));
    const content = `You said: ${JSON.stringify(messages.at(-1)!.content)}`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  return { state, url: await listen(server) };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function relay(target: string) {
  const state = { loseNextAnswerTo: "", grants: [] as Array<{ id: string; token: string; subject: string }> };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { host: _host, connection: _connection, "content-length": _length, ...headers } = req.headers;
    const answer = await fetch(target + req.url, {
      method: req.method, headers: headers as Record<string, string>, body: chunks.length ? Buffer.concat(chunks) : undefined,
    }).catch(() => undefined);
    if (!answer) return void res.destroy();
    const text = await answer.text();
    if (req.method === "POST" && req.url!.endsWith("/sessions")) state.grants.push(JSON.parse(text));
    if (state.loseNextAnswerTo && req.method === "POST" && req.url!.endsWith(state.loseNextAnswerTo)) {
      state.loseNextAnswerTo = "";
      return void res.destroy();
    }
    res.writeHead(answer.status, { "content-type": "application/json" }).end(text);
  });
  return { state, url: await listen(server) };
}

it("answers each user from their own session, survives expiry, a reload, a lost answer and a failure, and shows no key", async () => {
  const dir = installExample();
  const { state: provider, url: providerUrl } = await scriptedProvider();
  const fixture = await launchVerificationServer();
  cleanups.push(() => fixture.close());
  const configured = await fetch(fixture.info.url + "/api/config", { method: "PATCH", headers: { origin: fixture.info.url, "content-type": "application/json" },
    body: JSON.stringify({ openaiCompat: { key: "sk-fixture", url: providerUrl + "/v1", model: "scripted" } }) });
  expect(configured.status).toBe(200);
  const keysFile = join(dir, "north-sales.json");
  const io = { out() {}, err() {}, readStdin: async () => "" };
  expect(await runHeadless(["platform", "provision", "north-sales", "--tenant", "north", "--name", "Piper",
    "--model", "openaiCompat/scripted", "--out", keysFile, "--url", fixture.info.url], { io, env: {} })).toBe(0);
  const keys = JSON.parse(readFileSync(keysFile, "utf8")) as Record<"endpoint" | "key" | "workerKey" | "monitorKey" | "tenant", string>;
  const backend = createPlatformClient({ endpoint: keys.endpoint, tenant: keys.tenant, token: keys.key });
  const between = await relay(new URL(keys.endpoint).origin);
  writeFileSync(keysFile, JSON.stringify({ ...keys, endpoint: between.url + new URL(keys.endpoint).pathname }));

  const { said } = start(dir, keysFile);
  await expect.poll(() => said.text, poll).toContain("accepts these keys");
  const url = /http:\/\/127\.0\.0\.1:\d+/.exec(said.text)![0];

  let received = "";
  const browser = () => {
    let cookie = "";
    return async (path: string, body?: object) => {
      const answer = await fetch(url + path, { method: body ? "POST" : "GET", body: body && JSON.stringify(body),
        headers: { ...(body && { "content-type": "application/json" }), ...(cookie && { cookie }) } });
      const text = await answer.text();
      received += JSON.stringify([...answer.headers]) + text;
      cookie = answer.headers.getSetCookie()[0]?.split(";")[0] ?? cookie;
      return { status: answer.status, text, body: (answer.headers.get("content-type")?.includes("json") ? JSON.parse(text) : {}) as { user?: unknown; turns: Turn[] } };
    };
  };
  const asha = browser(), ben = browser(), stranger = browser();
  const chat = "/api/chat?record=enquiry-41";
  const settled = async (as: typeof asha) => {
    await expect.poll(async () => (await as(chat + "&wait=1")).body.turns.at(-1)!.status, poll).not.toMatch(/sending|working/);
    return (await as(chat)).body.turns.at(-1)!;
  };
  const send = (as: typeof asha, question: string, id: string = randomUUID()) => as("/api/chat", { record: "enquiry-41", id, question });

  expect((await stranger("/")).text).toContain("<title>Enquiries</title>");
  for (const [path, body] of [[chat], ["/north-sales.json"], ["/api/chat", { record: "enquiry-41", id: randomUUID(), question: "Hello" }]] as const) {
    expect((await stranger(path, body)).status).toBe(401);
  }
  await asha("/api/sign-in", { person: "user-asha" });
  await ben("/api/sign-in", { person: "user-ben" });
  for (const path of ["/north-sales.json", "/server.mjs", "/%2e%2e/north-sales.json"]) expect((await asha(path)).status).toBe(404);

  // The session ends while the bot is answering, and the page is reloaded.
  const first = randomUUID();
  provider.hold = true;
  expect((await send(asha, "What is the budget?", first)).body.turns).toMatchObject([{ id: first, status: "working" }]);
  expect((await send(asha, "And another thing")).status).toBe(409);
  expect((await asha(chat)).body.turns).toMatchObject([{ id: first, question: "What is the budget?", status: "working" }]);
  await backend.revokeSession(between.state.grants[0]!.id);
  provider.hold = false;
  const answered = await settled(asha);
  expect(answered.status).toBe("answered");
  expect(answered.reply).toContain("Budget: 18,000");
  expect(between.state.grants.map(({ subject }) => subject)).toEqual(["user-asha", "user-asha"]);

  // The answer to a send is lost: trying again finds the run that did start, in the same conversation.
  const second = randomUUID();
  between.state.loseNextAnswerTo = "/runs";
  expect((await send(asha, "Is a test drive booked?", second)).body.turns.at(-1)).toMatchObject({ id: second, status: "not_sent" });
  await send(asha, "Is a test drive booked?", second);
  expect(await settled(asha)).toMatchObject({ id: second, status: "answered", fresh: false });
  expect(provider.asked.at(-1)).toContain("What is the budget?");
  // `provision` sends a test message of its own.
  const runs = (await backend.list()).runs.filter(({ subject }) => subject === "user-asha");
  expect(runs).toHaveLength(2);
  expect(runs.filter((run) => run.kind === "message" && run.parentId)).toHaveLength(1);

  // Ben may open the same record: he sees nothing of Asha's, whether through the example or with his own session.
  expect((await ben(chat)).body).toEqual({ user: "user-ben", turns: [] });
  expect((await ben("/api/chat?record=enquiry-42")).status).toBe(404);
  await send(ben, "My own question", first);
  expect((await settled(ben)).reply).toContain("My own question");
  expect(provider.asked.at(-1)).not.toContain("Is a test drive booked?");
  expect((await ben(chat)).body.turns).toHaveLength(1);
  const bens = createSessionClient({ endpoint: keys.endpoint, tenant: keys.tenant, token: between.state.grants.find(({ subject }) => subject === "user-ben")!.token });
  for (const run of runs) await expect(bens.get(run.id)).rejects.toMatchObject({ status: 404 });
  expect((await bens.list()).runs).toHaveLength(1);

  // A failure is shown, the cause goes to the operator only, and the next question starts over.
  provider.refuse = true;
  await send(asha, "Will this fail?");
  expect(await settled(asha)).toMatchObject({ status: "failed" });
  await expect.poll(() => said.text, poll).toMatch(/could not answer \(run [\w-]+\): engine_auth/);
  provider.refuse = false;
  await send(asha, "Are you back?");
  expect(await settled(asha)).toMatchObject({ status: "answered", fresh: true });
  expect(provider.asked.at(-1)).toContain("Are you back?");
  expect(provider.asked.at(-1)).not.toContain("What is the budget?");

  // Signing out ends the session on the bot's server too.
  const last = between.state.grants.findLast(({ subject }) => subject === "user-asha")!;
  await asha("/api/sign-out", {});
  expect((await asha(chat)).status).toBe(401);
  const ended = createSessionClient({ endpoint: keys.endpoint, tenant: keys.tenant, token: last.token });
  await expect.poll(() => ended.list().then(() => 200, (error) => error.status), poll).toBe(401);

  expect(between.state.grants.length).toBeGreaterThan(2);
  const secrets = [keys.key, keys.workerKey, keys.monitorKey, ...between.state.grants.map(({ token }) => token)];
  for (const secret of [...secrets, "omp_", "oms_", between.url, "engine_auth", "Incorrect API key"]) expect(received).not.toContain(secret);
  for (const secret of secrets) expect(said.text).not.toContain(secret);
}, hostTimeout(180_000));

it("downloads every file it needs", () => {
  const folder = join(root, "examples", "embedded-chat");
  const needed = readdirSync(folder).filter((name) => !["README.md", "try.mjs"].includes(name)).sort();
  const listed = (file: string, list: RegExp) => list.exec(readFileSync(join(folder, file), "utf8"))![1]!.match(/[\w-]+\.\w+/g)!.sort();
  expect(listed("try.mjs", /FILES = \[(.+)\]/)).toEqual(needed);
  expect(listed("README.md", /for f in ([^;]+); do/)).toEqual(needed);
});

it("keeps the stand-in sign-in on this computer", async () => {
  const dir = installExample();
  // Nothing listens there: starting needs no bot server.
  writeFileSync(join(dir, "keys.json"), JSON.stringify({ id: randomUUID(), tenant: "north", endpoint: "http://127.0.0.1:9/hooks/platform/v1/north-sales", key: "omp_example" }));
  for (const HOST of ["0.0.0.0", "::", "192.0.2.10"]) {
    const { child, said } = start(dir, "keys.json", { HOST });
    await expect.poll(() => child.exitCode, poll).toBe(1);
    expect(said.text).toContain("stand-in sign-in");
    expect(said.text).not.toContain("Open http");
  }
  const { said } = start(dir, "keys.json");
  await expect.poll(() => said.text, poll).toContain("Open http");
  const url = new URL(/http:\/\/127\.0\.0\.1:\d+/.exec(said.text)![0]);
  const ask = (headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
    request(url, { headers }, (res) => { res.resume(); resolve(res.statusCode!); }).on("error", reject).end();
  });
  expect(await ask({})).toBe(200);
  expect(await ask({ host: "chat.example.test" })).toBe(403);
  expect(await ask({ "x-forwarded-for": "203.0.113.9" })).toBe(403);
  await expect.poll(() => said.text, poll).toContain("did not take a call");
  expect(said.text).not.toContain("omp_example");
}, hostTimeout(60_000));
