// examples/embedded-chat as a buyer runs it: its own process, a real server with a scripted AI provider, and requests like
// the page's. A relay between the two can lose an answer and shows which sessions the example opened.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { buildSync } from "esbuild";
import { Window } from "happy-dom";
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
  cpSync(join(source, "package.json"), join(sdk, "package.json"));
  buildSync({ entryPoints: [join(source, "src", "index.ts")], outfile: join(sdk, "dist", "index.js"), bundle: true, format: "esm", platform: "node" });
  return dir;
}

function listenTo(child: ChildProcess) {
  const said = { text: "" };
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => { said.text += chunk; });
  return said;
}

function start(dir: string, keysFiles: string[], env: Record<string, string> = {}) {
  const child: ChildProcess = spawn(process.execPath, ["server.mjs", ...keysFiles], {
    cwd: dir, env: { ...process.env, HOST: "", PORT: "0", ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  const said = listenTo(child);
  cleanups.push(() => waitForExit(child, { signal: "SIGTERM" }));
  const address = async () => {
    await expect.poll(() => said.text, poll).toContain("Open http");
    return /http:\/\/127\.0\.0\.1:\d+/.exec(said.text)![0];
  };
  return { child, said, address };
}

/** The AI provider: repeats what it was asked for 110 tokens, holds its answer while `hold` is set and refuses the key while `refuse` is. */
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
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`);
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

it("answers each user from their own session, survives expiry, a reload, a lost answer, a failure and a limit, and shows no key", async () => {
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

  const { said, address } = start(dir, [keysFile]);
  await expect.poll(() => said.text, poll).toContain("accepts these keys");
  const url = await address();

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
  expect((await ben(chat)).body).toMatchObject({ turns: [] });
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

  // At the customer's limit the question is stopped, and asked again once the limit is raised, it goes on in the same conversation.
  const limit = async (limits: object | null) => expect((await fetch(fixture.info.url + "/api/usage/caps/customers", { method: "PUT", headers: { origin: fixture.info.url, "content-type": "application/json" }, body: JSON.stringify({ tenant: "north", limits }) })).status).toBe(200);
  const third = randomUUID(), asked = provider.asked.length;
  await limit({ monthlyTokens: 1 });
  for (let tries = 0; tries < 2; tries += 1) expect((await send(asha, "Which colour?", third)).body.turns.at(-1)).toMatchObject({ id: third, status: "usage_limit", fresh: false });
  await expect.poll(() => said.text, poll).toMatch(/could not answer \(run [\w-]+\): usage_limit/);
  expect(provider.asked).toHaveLength(asked);
  await limit(null);
  await send(asha, "Which colour?", third);
  expect(await settled(asha)).toMatchObject({ id: third, status: "answered", fresh: false });
  expect(provider.asked.at(-1)).toContain("Are you back?");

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

/** A product of the buyer's own in place of your-product.mjs. The header `x-user` stands for its session cookie, and with
 * `slow` it answers later, as one that asks a database does. */
const ownProduct = (slow: boolean) => `
const users = {
  "north 7": { id: "7", tenant: "north", name: "Nora" }, "south 7": { id: "7", tenant: "south", name: "Sam" },
  "west 7": { id: "7", tenant: "west", name: "Wim" }, "plus": { id: "asha+work@example.com", tenant: "north", name: "Asha" },
  "null": null, "true": true, "text": "north 7", "nothing in it": {}, "no tenant": { id: "7" }, "number": { id: 7, tenant: "north" }, "blank": { id: " ", tenant: "north" },
};
const record = { id: "41", title: "Enquiry 41", facts: ["Budget: 18,000"] };
const answer = (value) => ${slow} ? new Promise((done) => setTimeout(done, 10, value)) : value;
export const signInPage = "https://product.example/sign-in";
export const signedInUser = ({ headers }) => headers["x-user"] === "broken" ? answer().then(() => { throw new Error("the database is away"); }) : answer(users[headers["x-user"]]);
export const signOut = async (req, res) => { await answer(); res.setHeader("set-cookie", "own=; Max-Age=0"); };
export const recordFor = (user, id) => answer(id === record.id ? record : undefined);
export const recordsFor = () => answer([record]);
export const promptFor = (user, { facts }, question) => answer(facts.join() + " " + question);
`;

/** The bot's server as far as those tests need one, with a bot for every tenant. `run` is how a question goes, `refuse`
 * turns questions away, and `full` pages that want to wait. While `hold` is set, the next answer about a run is kept back
 * until the test calls `release`. */
async function standInPlatform() {
  const state = { calls: [] as Array<{ call: string; key: unknown; parentId?: string }>, run: { status: "running" } as Record<string, string>,
    refuse: false, full: false, hold: false, release() {} };
  let runs = 0;
  const url = await listen(createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const tenant = String(req.headers["x-omb-tenant"]), path = req.url!.replace("/hooks/platform/v1/bot", "").replace(/\?.*/, "");
    state.calls.push({ call: `${tenant} ${path}`, key: req.headers["idempotency-key"], ...(raw && { parentId: JSON.parse(raw).parentId }) });
    const answer = (body: object, status = 200) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (path === "/installation") return answer({ id: tenant, tenant });
    if (path === "/sessions") return answer({ id: `of-${tenant}`, token: `oms_${tenant}` });
    if (path === "/events") return state.full ? answer({ error: "watch_limit" }, 429) : void setTimeout(answer, 100, { events: [] });
    if (path === "/runs" && state.refuse) return answer({ error: "busy" }, 429);
    const run = { id: path === "/runs" ? `run-${++runs}` : path.slice("/runs/".length), kind: "message", ...state.run };
    if (!state.hold || path === "/runs") return answer(run);
    Object.assign(state, { hold: false, release: () => answer(run) });
  }));
  const called = () => state.calls.map(({ call }) => call);
  return { state, called, url };
}

async function startOwn(slow: boolean) {
  const dir = installExample(), { url, ...platform } = await standInPlatform();
  writeFileSync(join(dir, "your-product.mjs"), ownProduct(slow));
  const { said, address } = start(dir, ["north", "south"].map((tenant) => {
    writeFileSync(join(dir, tenant + ".json"), JSON.stringify({ id: tenant, tenant, endpoint: url + "/hooks/platform/v1/bot", key: "omp_" + tenant }));
    return tenant + ".json";
  }));
  const at = await address();
  const as = (user: string) => async (path: string, body?: object) => {
    const answer = await fetch(at + path, { method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: { "x-user": user, ...(body && { "content-type": "application/json" }) } });
    return { status: answer.status, cookies: answer.headers.getSetCookie(), body: await answer.json() as Record<string, any> };
  };
  return { ...platform, said, as, at };
}

/** The page with its own script, as `user` of `ownProduct` has it open. Nothing is laid out. */
async function openPage(at: string, user: string) {
  const [, body, script] = /<\/style>([^]*)<script[^>]*>([^]*)<\/script>/.exec(readFileSync(join(root, "examples", "embedded-chat", "index.html"), "utf8"))!;
  const { document, location, history } = new Window({ url: at });
  document.body.innerHTML = body!;
  const given = { document, location, history, addEventListener() {},
    Option: function (textContent: string, value: string) { return Object.assign(document.createElement("option"), { textContent, value }); },
    fetch: (path: string, init?: RequestInit) => fetch(at + path, { ...init, headers: { ...init?.headers, "x-user": user } }) };
  const Script = (async () => {}).constructor as new (...code: string[]) => (...values: unknown[]) => Promise<void>;
  await new Script(...Object.keys(given), script!)(...Object.values(given));
  const turns = document.getElementById("turns")!;
  return {
    says: () => turns.textContent,
    ask(question: string) {
      (document.getElementById("question") as unknown as { value: string }).value = question;
      (document.getElementById("ask") as unknown as { requestSubmit(): void }).requestSubmit();
    },
    tryAgain: () => turns.querySelector("button")!.click(),
  };
}

it("keeps two customers apart whose users and records have the same ids", async () => {
  const { called, as } = await startOwn(false);
  const north = as("north 7"), south = as("south 7");
  const send = { record: "41", id: randomUUID(), question: "What did North offer?" };
  expect((await north("/api/chat", send)).body.turns).toMatchObject([{ question: send.question, status: "working" }]);
  expect((await south("/api/chat?record=41")).body.turns).toEqual([]);
  expect((await north("/api/me")).body.user.id).not.toBe((await south("/api/me")).body.user.id);

  // Each question goes to that customer's own bot, and signing out ends no session of the other customer's user 7.
  await south("/api/chat", { ...send, question: "And South?" });
  expect(called().filter((call) => call.endsWith("/runs"))).toEqual(["north /runs", "south /runs"]);
  await south("/api/sign-out", {});
  await expect.poll(called, poll).toContain("south /sessions/of-south/revoke");
  expect(called()).not.toContain("north /sessions/of-north/revoke");
  expect((await north("/api/chat?record=41")).body.turns).toMatchObject([{ question: send.question }]);
}, hostTimeout(60_000));

it("lets in only a user with an id and a tenant, however long the product takes to say who it is", async () => {
  const { called, said, as } = await startOwn(true);
  const send = () => ({ record: "41", id: randomUUID(), question: "What is the budget?" });
  for (const nobody of ["nobody", "null", "true", "text", "nothing in it", "no tenant", "number", "blank"]) {
    expect((await as(nobody)("/api/chat?record=41")).status, nobody).toBe(401);
    expect((await as(nobody)("/api/chat", send())).status, nobody).toBe(401);
    expect((await as(nobody)("/api/me")).body, nobody).toEqual({ people: [], signInPage: "https://product.example/sign-in" });
  }
  expect(said.text).toContain("signedInUser");
  expect(called()).not.toContain("north /sessions");
  expect((await as("broken")("/api/chat?record=41")).status).toBe(500);
  expect(said.text).toMatch(/Error: the database is away\n\s+at .*your-product\.mjs/);

  // What the bot's server would refuse is said here, where it can be put right.
  for (const [user, why] of [["plus", "up to 128 letters"], ["west 7", 'no keys file for the tenant "west"']] as const) {
    expect(await as(user)("/api/chat?record=41"), user).toMatchObject({ status: 500, body: { error: "not_set_up" } });
    expect(said.text).toContain(why);
  }

  // A user gets in, but not to a record the product does not give them, and starts one question at a time.
  const north = as("north 7");
  expect((await north("/api/me")).body.user).toMatchObject({ name: "Nora", records: [{ id: "41" }] });
  expect((await north("/api/chat?record=41")).body.turns).toEqual([]);
  expect((await north("/api/chat?record=42")).status).toBe(404);
  expect((await north("/api/chat", { ...send(), record: "42" })).status).toBe(404);
  expect((await Promise.all([send(), send()].map((body) => north("/api/chat", body)))).map(({ status }) => status).sort()).toEqual([200, 409]);
  expect((await north("/api/sign-out", {})).cookies).toEqual(["own=; Max-Age=0"]);
}, hostTimeout(60_000));

it("says that the bot is busy and asks again under the right key, whether the question was refused or waited in vain", async () => {
  const { state, called, said, as } = await startOwn(false);
  const north = as("north 7"), first = randomUUID(), id = randomUUID();
  const ask = async (question: string, id: string) => (await north("/api/chat", { record: "41", id, question })).body.turns.at(-1);
  state.run = { status: "completed", reply: "18,000" };
  expect(await ask("What is the budget?", first)).toMatchObject({ id: first, status: "answered" });

  // Refused: there is no run, so the same key goes again.
  state.refuse = true;
  expect(await ask("Which car?", id)).toMatchObject({ id, status: "busy" });
  state.refuse = false;
  // Waiting for a place counts as being worked on, for as long as it takes.
  state.run = { status: "starting" };
  expect(await ask("Which car?", id)).toMatchObject({ id, status: "working" });
  const news = north("/api/chat?record=41&wait=1");
  await expect.poll(called, poll).toContain("north /events");
  state.run = { status: "failed", failure: "busy" };
  expect((await news).body.turns.at(-1)).toMatchObject({ id, status: "busy" });
  await expect.poll(() => said.text, poll).toContain("could not answer (run run-2): busy");
  // Waited in vain: the key now stands for a run that failed, so the question goes under a new one.
  state.run = { status: "completed", reply: "An estate" };
  expect(await ask("Which car?", id)).toMatchObject({ id, status: "answered", reply: "An estate", fresh: false });

  const sent = state.calls.filter(({ call }) => call === "north /runs");
  expect(sent.map(({ key }) => key)).toEqual([first, id, id, expect.not.stringMatching(id)]);
  // The bot got none of the others, so each goes on from the first answer.
  expect(sent.map(({ parentId }) => parentId)).toEqual([undefined, "run-1", "run-1", "run-1"]);
}, hostTimeout(60_000));

it("shows that the customer's limit is reached, and goes on from a question it stopped only where that is in the conversation", async () => {
  const { state, as, at } = await startOwn(false);
  const tab = await openPage(at, "north 7");
  await expect.poll(tab.says, poll).toContain("Ask a question");
  const north = as("north 7"), sent = () => state.calls.filter(({ call }) => call === "north /runs").map(({ parentId }) => parentId);
  const ask = async (question: string) => {
    const { status, body } = await north("/api/chat", { record: "41", id: `the-${question}`, question });
    expect(status).toBe(200);
    return body.turns.map((turn: Turn) => [turn.status, turn.fresh]);
  };
  const stopped = { status: "failed", failure: "usage_limit" };
  state.run = stopped;
  tab.ask("first");
  await expect.poll(tab.says, poll).toContain("The assistant has reached its usage limit. Please try again later.");
  tab.tryAgain();
  await expect.poll(() => sent().length, poll).toBe(2);
  await expect.poll(async () => (await north("/api/chat?record=41")).body.turns.at(-1).status, poll).toBe("usage_limit");
  await ask("second");
  state.run = { status: "completed", reply: "18,000" };
  await ask("third");
  state.run = stopped;
  await ask("fourth");
  await ask("fourth");
  state.run = { status: "completed", reply: "Red" };
  expect(await ask("fifth")).toEqual([["usage_limit", false], ["usage_limit", false], ["answered", false], ["usage_limit", false], ["answered", false]]);
  expect(sent()).toEqual([undefined, undefined, undefined, undefined, "run-4", "run-5", "run-6"]);
}, hostTimeout(60_000));

it("takes a new question once an earlier one is answered, also when no page waits for that answer", async () => {
  const { state, as } = await startOwn(false);
  const ask = (question: string) => as("north 7")("/api/chat", { record: "41", id: randomUUID(), question });
  // The connection dropped while this was sent, or the page is gone.
  await ask("What is the budget?");
  expect(await ask("Which car?")).toMatchObject({ status: 409, body: { error: "still_answering" } });
  state.run = { status: "completed", reply: "18,000" };
  expect(await ask("Which car?")).toMatchObject({ status: 200, body: { turns: [{ status: "answered", reply: "18,000" }, { question: "Which car?", status: "answered", fresh: false }] } });
  expect(state.calls.at(-1)).toMatchObject({ call: "north /runs", parentId: "run-1" });
}, hostTimeout(60_000));

it("shows the answer to a question that was sent again after a later one from another tab", async () => {
  const { state, as, at } = await startOwn(false);
  const tab = await openPage(at, "north 7");
  await expect.poll(tab.says, poll).toContain("Ask a question");
  state.refuse = true;
  tab.ask("Which car?");
  await expect.poll(tab.says, poll).toContain("busy");
  state.refuse = false;
  state.run = { status: "completed", reply: "18,000" };
  await as("north 7")("/api/chat", { record: "41", id: randomUUID(), question: "What is the budget?" });
  state.run = { status: "running" };
  tab.tryAgain();
  await expect.poll(tab.says, poll).toContain("18,000");
  expect(tab.says()).toContain("Thinking");
  state.run = { status: "completed", reply: "An estate" };
  await expect.poll(tab.says, poll).toContain("An estate");
  expect(tab.says()).not.toContain("Thinking");
}, hostTimeout(60_000));

it("asks the AI once when a late answer is about the first try of a question that was sent again", async () => {
  const { state, called, as } = await startOwn(false);
  const north = as("north 7"), send = () => north("/api/chat", { record: "41", id: "which-car", question: "Which car?" });
  const wait = () => north("/api/chat?record=41&wait=1");
  state.run = { status: "starting" };
  await send();
  // Two tabs hear that it waited in vain. One is told at once and tries again, the other one's news is slow.
  Object.assign(state, { run: { status: "failed", failure: "busy" }, hold: true });
  const slow = wait();
  await expect.poll(() => state.hold, poll).toBe(false);
  expect((await wait()).body.turns).toMatchObject([{ status: "busy" }]);
  state.run = { status: "running" };
  expect((await send()).body.turns).toMatchObject([{ status: "working" }]);
  state.run = { status: "completed", reply: "An estate" };
  state.release();
  expect((await slow).body.turns).toMatchObject([{ status: "answered", reply: "An estate" }]);
  await send();
  expect(called().filter((call) => call === "north /runs")).toHaveLength(2);
}, hostTimeout(60_000));

it("goes on waiting for the answer when the bot's server lets no more pages wait", async () => {
  const { state, called, said, as } = await startOwn(false);
  const north = as("north 7");
  state.full = true;
  await north("/api/chat", { record: "41", id: randomUUID(), question: "What is the budget?" });
  const news = north("/api/chat?record=41&wait=1");
  await expect.poll(called, poll).toContain("north /events");
  state.run = { status: "completed", reply: "18,000" };
  expect(await news).toMatchObject({ status: 200, body: { turns: [{ status: "answered", reply: "18,000" }] } });
  expect(said.text).not.toContain("did not take a call");
}, hostTimeout(60_000));

it("keeps the stand-in sign-in on this computer", async () => {
  const dir = installExample();
  // Nothing listens there: starting needs no bot server.
  writeFileSync(join(dir, "keys.json"), JSON.stringify({ id: randomUUID(), tenant: "north", endpoint: "http://127.0.0.1:9/hooks/platform/v1/north-sales", key: "omp_example" }));
  for (const HOST of ["0.0.0.0", "::", "192.0.2.10"]) {
    const { child, said } = start(dir, ["keys.json"], { HOST });
    await expect.poll(() => child.exitCode, poll).toBe(1);
    expect(said.text).toContain("stand-in sign-in");
    expect(said.text).not.toContain("Open http");
  }
  const { said, address } = start(dir, ["keys.json"]);
  const url = new URL(await address());
  const ask = (headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
    request(url, { headers }, (res) => { res.resume(); resolve(res.statusCode!); }).on("error", reject).end();
  });
  expect(await ask({})).toBe(200);
  expect(await ask({ origin: url.origin })).toBe(200);
  expect(await ask({ host: "chat.example.test" })).toBe(403);
  // What a browser elsewhere sends through a proxy that adds nothing and puts this server's address in `host`.
  expect(await ask({ origin: "http://chat.example.test" })).toBe(403);
  for (const name of ["forwarded", "via", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "cf-connecting-ip"]) {
    expect(await ask({ [name]: "203.0.113.9" }), name).toBe(403);
  }
  // As some proxies pass a request on when they are given nothing but an address.
  const plain = connect(Number(url.port), url.hostname).setEncoding("utf8");
  plain.end(`GET / HTTP/1.0\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`);
  let answer = "";
  for await (const chunk of plain) answer += chunk;
  expect(answer).toContain(" 403 ");
  expect(said.text).toContain("only a browser on this computer");
  await expect.poll(() => said.text, poll).toContain("did not take a call");
  expect(said.text).not.toContain("omp_example");
}, hostTimeout(60_000));

/** try.mjs as a person runs it in a folder. The `npm` on its PATH installs this checkout's SDK and, in place of the MausBot
 * server, a small program that notes how it was started. `cut` names the program that hangs half way, until it is stopped. */
function demo() {
  const example = installExample(), cwd = realpathSync(mkdtempSync(join(tmpdir(), "omb-try-")));
  cleanups.push(() => removeTempDir(cwd));
  const log = join(example, "log"), bin = join(example, "bin"), folder = join(cwd, "mausbot-chat-demo");
  const cut = (program: string) => writeFileSync(join(example, "cut"), program);
  cut("");
  writeFileSync(log, "");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), `#!/bin/sh\nexec '${process.execPath}' '${join(example, "npm.cjs")}' "$@"\n`, { mode: 0o755 });
  const shared = `
const fs = require("node:fs"), args = process.argv.slice(2), after = (name) => args[args.indexOf(name) + 1];
const cut = fs.readFileSync(${JSON.stringify(join(example, "cut"))}, "utf8"), wait = () => setTimeout(() => process.exit(), 120_000);
const note = (program) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ program, args, env: process.env }) + "\\n");
`;
  writeFileSync(join(example, "npm.cjs"), `${shared}
const server = "node_modules/openmausbot";
// npm can leave a package alone whose folder is there, whole or not.
if (!fs.existsSync(server)) {
  fs.mkdirSync(server, { recursive: true });
  fs.writeFileSync(server + "/cli.js", cut === "npm" ? "process.exit(1)" : fs.readFileSync(${JSON.stringify(join(example, "openmausbot.cjs"))}));
}
fs.cpSync(${JSON.stringify(join(example, "node_modules"))}, "node_modules", { recursive: true });
note("npm");
if (cut === "npm") wait();
`);
  writeFileSync(join(example, "openmausbot.cjs"), `${shared}
note("openmausbot " + args[0]);
const bot = process.env.OMB_DATA_DIR + "/north-sales";
if (args[0] === "serve") {
  // The real one reads its settings again.
  process.on("SIGHUP", () => {});
  require("node:http").createServer((req, res) => res.end("{}")).listen(Number(after("--port")), "127.0.0.1");
  wait();
} else if (args[0] === "platform" && args[1] === "provision" && fs.existsSync(bot)) {
  console.error("a bot with the id north-sales already exists here");
  process.exit(1);
} else if (args[0] === "platform") {
  fs.mkdirSync(bot, { recursive: true });
  if (cut === "openmausbot") wait();
  else fs.writeFileSync(after("--out"), JSON.stringify({ id: "north", tenant: "north", endpoint: "http://127.0.0.1:9/hooks/platform/v1/north-sales", key: "omp_example" }));
}
`);
  /** Its own process group, as a terminal gives it, so a test can signal all of it as a terminal does. */
  const run = (env: Record<string, string> = {}) => {
    const child = spawn(process.execPath, [join(example, "try.mjs")], {
      cwd, detached: true, env: { ...process.env, BROWSER: "none", ...env, PATH: bin + delimiter + process.env.PATH }, stdio: ["ignore", "pipe", "pipe"],
    });
    const said = listenTo(child);
    const signal = (name: NodeJS.Signals | 0) => { try { return process.kill(-child.pid!, name); } catch { return false; } };
    cleanups.push(() => { signal("SIGKILL"); return waitForExit(child); });
    const gone = () => expect.poll(() => signal(0), poll).toBe(false);
    const ready = async () => {
      await expect.poll(() => said.text, poll).toMatch(/Ready: http|stopped|failed|could not/);
      expect(said.text).toContain("Ready: http");
      return /Ready: (\S+)/.exec(said.text)![1]!;
    };
    return { child, said, signal, gone, ready };
  };
  const started = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { program: string; env: Record<string, string> });
  return { folder, cut, run, started };
}
const onUnix = it.skipIf(process.platform === "win32");

onUnix("gives the demo's server none of the person's programs, keys or settings", async () => {
  const { folder, run, started } = demo();
  const personal = Object.fromEntries(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "OMB_PUBLIC_URL", "OPENMAUSBOT_TOKEN", "NODE_ENV"].map((name) => [name, "personal"]));
  await run(personal).ready();
  const servers = started().filter(({ program }) => program.startsWith("openmausbot"));
  expect(servers.map(({ program }) => program)).toEqual(["openmausbot serve", "openmausbot engine", "openmausbot platform"]);
  for (const { program, env } of servers) {
    expect(Object.keys(env).filter((name) => env[name] === "personal"), program).toEqual([]);
    expect(env.HOME!.startsWith(folder), program).toBe(true);
    // One folder, inside the demo's, with no program in it.
    expect(env.PATH!.startsWith(folder), program).toBe(true);
    expect(readdirSync(env.PATH!), program).toEqual([]);
  }
}, hostTimeout(60_000));

onUnix("starts over after a first start that was cut off", async () => {
  const { cut, run, started } = demo();
  // While npm installs, by a signal to the demo alone, and while the server makes the bot, by Ctrl+C.
  cut("npm");
  const first = run();
  await expect.poll(() => started().at(-1)?.program, poll).toBe("npm");
  first.child.kill();
  await first.gone();
  cut("openmausbot");
  const second = run();
  await expect.poll(() => started().at(-1)?.program, poll).toBe("openmausbot platform");
  second.signal("SIGINT");
  await second.gone();
  cut("");
  await run().ready();
  expect(started().filter(({ program }) => program === "npm")).toHaveLength(2);
}, hostTimeout(90_000));

onUnix.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("leaves nothing running after %s", async (name) => {
  const { signal, gone, ready } = demo().run();
  await ready();
  signal(name);
  await gone();
}, hostTimeout(90_000));

onUnix("runs once at a time, and only in a folder it made", async () => {
  const { folder, run, started } = demo();
  mkdirSync(folder);
  writeFileSync(join(folder, "notes.txt"), "mine");
  const refused = run();
  await expect.poll(() => refused.child.exitCode, poll).toBe(1);
  expect(refused.said.text).toContain("not from this demo");
  expect(readdirSync(folder)).toEqual(["notes.txt"]);
  expect(started()).toEqual([]);

  const other = demo();
  const first = other.run();
  const address = await first.ready();
  const second = other.run();
  await expect.poll(() => second.child.exitCode, poll).toBe(1);
  expect(second.said.text).toContain(`already running: ${address}`);
  expect((await fetch(address)).status).toBe(200);
  first.signal("SIGINT");
  await first.gone();
  await other.run().ready();
}, hostTimeout(120_000));
