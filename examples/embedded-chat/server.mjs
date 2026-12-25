// A chat box inside your own product: `node server.mjs north-sales.json`, then open the address it prints.
//
// The browser talks only to this server. The bot's keys and the short session made from them stay here, because a MausBot
// server takes calls from backends, not from web pages, and a token that never leaves cannot leak from a page.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createSessionClient, createTenantRouter, MausBotError } from "@mausbot/sdk";
import * as product from "./your-product.mjs";

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 3000);
const LOCAL = ["localhost", "127.0.0.1", "::1", "[::1]"];

function stop(why) {
  console.error(why);
  process.exit(1);
}

if (product.standIn && !LOCAL.includes(HOST)) {
  stop(`Not starting on ${HOST}: your-product.mjs still has the stand-in sign-in, which lets anyone in as anyone. Replace it first.`);
}

// The file `openmausbot platform provision` wrote. In production read these four values from your secret manager. The
// file's workerKey and monitorKey have other jobs and are not needed here.
let bot;
try {
  const { id, tenant, endpoint, key } = JSON.parse(readFileSync(process.argv[2] ?? "north-sales.json", "utf8"));
  if (!id || !tenant || !endpoint || !key) throw new Error("it needs id, tenant, endpoint and key");
  bot = { installation: id, tenant, endpoint, token: key };
} catch (error) {
  stop(`Could not read the keys file (${error.code ?? error.message}). Use: node server.mjs north-sales.json`);
}

// One customer here. With more, look up each customer's bot by its tenant id, and take the tenant from the signed-in user.
const directory = new Map([[bot.tenant, bot]]);
const backendFor = createTenantRouter(async (tenant) => directory.get(tenant));

// One conversation per user and record. KEEP THESE IN YOUR DATABASE: here they last until this server stops. The bot's
// server gives you each reply again, but never the question your user typed.
const conversations = new Map();

function conversationFor(user, record) {
  const key = JSON.stringify([user.id, record.id]);
  if (!conversations.has(key)) conversations.set(key, { tenant: bot.tenant, subject: user.id, resource: record.id, turns: [], cursor: 0 });
  return conversations.get(key);
}

/** A session that can only read and chat as this user on this record. The bot's server enforces that, not this file. */
async function openSession({ tenant, subject, resource }) {
  const backend = await backendFor(tenant);
  const grant = await backend.createSession({ subject, resource, permissions: ["read", "chat"], ttlSeconds: 300 });
  const { endpoint } = directory.get(tenant);
  return { id: grant.id, client: createSessionClient({ endpoint, tenant, token: grant.token }) };
}

/** Calls the bot as this user. A session ends after five minutes or when the bot's server restarts: the call then
 * answers 401, and one new session and one more try settle it. */
async function asUser(conversation, call, signal) {
  for (let renewed = false; ; renewed = true) {
    signal?.throwIfAborted();
    const opening = (conversation.session ??= openSession(conversation));
    try {
      return await call((await opening).client);
    } catch (error) {
      const refused = error instanceof MausBotError && error.status === 401;
      const opened = await opening.then(() => true, () => false);
      if ((refused || !opened) && conversation.session === opening) conversation.session = undefined;
      if (!refused || !opened || renewed) throw error;
    }
  }
}

const isOpen = (turn) => ["sending", "working", "waiting_for_staff"].includes(turn.status);
const STATUS = { starting: "working", running: "working", operator_required: "waiting_for_staff", completed: "answered" };

function update(conversation, turn, run) {
  const wasOpen = isOpen(turn);
  turn.runId = run.id;
  turn.status = STATUS[run.status] ?? "failed";
  if (run.kind === "message" && run.reply !== undefined) turn.reply = run.reply;
  if (wasOpen && turn.status === "failed") void logFailure(conversation, run.id);
}

/** Your user sees that it failed; your team sees why. Only the bot's key may read the cause, a session may not. */
async function logFailure({ tenant }, runId) {
  const cause = await backendFor(tenant).then((backend) => backend.get(runId)).then((run) => run.failure, () => undefined);
  console.error(`The bot could not answer (run ${runId}): ${cause ?? "see the bot server's log"}`);
}

/** Never print the error itself: a network error can carry the request. */
function report(error) {
  console.error(`The bot's server did not take a call: ${error instanceof MausBotError ? error.message : error.cause?.code ?? error.name}`);
}

/** Sends a turn, or sends it again after an unclear answer. The key makes the second send return the first one's run. */
async function deliver(conversation, turn) {
  turn.status = "sending";
  const send = () => asUser(conversation, (client) => client.send(turn.body, { idempotencyKey: turn.id }));
  try {
    const run = await send().catch((error) => {
      // The conversation moved on without us, for example an admin deleted it: start a new one.
      if (error.code !== "not_latest" || !turn.body.parentId) throw error;
      delete turn.body.parentId;
      return send();
    });
    update(conversation, turn, run);
  } catch (error) {
    report(error);
    turn.status = error.status === 429 ? "busy" : "not_sent";
  }
}

/** Returns once the open turn has news, or after about ten seconds. `signal` ends the wait when the page goes away. */
async function waitForNews(conversation, turn, signal) {
  const until = Date.now() + 10_000;
  const before = turn.status;
  while (turn.runId && isOpen(turn)) {
    const after = conversation.cursor;
    update(conversation, turn, await asUser(conversation, (client) => client.get(turn.runId, { signal }), signal));
    if (turn.status !== before || Date.now() >= until) return;
    const { events } = await asUser(conversation, (client) => client.events(after, { wait: 10, signal }), signal);
    conversation.cursor = Math.max(conversation.cursor, events.at(-1)?.cursor ?? 0);
  }
}

/** What the page may know. `fresh` marks where the bot started over and no longer knows what was said above. */
function shown(user, { turns }) {
  return {
    user: user.id,
    turns: turns.map(({ id, question, status, reply, body }, index) => ({ id, question, status, reply, fresh: index > 0 && !body.parentId })),
  };
}

async function readJson(req) {
  // A form on another site cannot send this type, so it cannot post as your user.
  if (!req.headers["content-type"]?.startsWith("application/json")) throw refusal(415, "expected_json");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32_768) throw refusal(413, "too_long");
    chunks.push(chunk);
  }
  try {
    return Object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    throw refusal(400, "invalid_json");
  }
}

const refusal = (status, code) => Object.assign(new Error(code), { refusal: { status, code } });

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function sendPage(res) {
  const nonce = randomBytes(16).toString("base64");
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `default-src 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  }).end(readFileSync(new URL("index.html", import.meta.url), "utf8").replaceAll("NONCE", nonce));
}

/** With the stand-in in place, a tunnel or a proxy must not open it to others either. */
function fromThisComputer(req) {
  if (req.headers.forwarded || req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"]) return false;
  return LOCAL.includes((req.headers.host ?? "").replace(/:\d+$/, ""));
}

async function answer(req, res) {
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  if (product.standIn && !fromThisComputer(req)) return send(res, 403, { error: "stand_in_sign_in" });
  const url = new URL(req.url, "http://localhost");
  const route = `${req.method} ${url.pathname}`;

  // Only the page itself is ever served, never a file by its name: the keys file may be in this folder.
  if (route === "GET /") return sendPage(res);
  if (product.standIn && route === "POST /api/sign-in") {
    if (!product.signIn(res, (await readJson(req)).person)) throw refusal(400, "unknown_person");
    return send(res, 200, {});
  }

  const user = product.signedInUser(req);
  if (route === "GET /api/me") {
    return send(res, 200, { user: user && { id: user.id, name: user.name, records: product.recordsFor(user) }, people: product.standIn ? product.people : [] });
  }
  if (!user) throw refusal(401, "signed_out");

  if (route === "POST /api/sign-out") {
    await readJson(req);
    product.signOut(req, res);
    for (const conversation of conversations.values()) {
      const { session, tenant } = conversation;
      if (conversation.subject !== user.id || !session) continue;
      conversation.session = undefined;
      void Promise.all([backendFor(tenant), session]).then(([backend, { id }]) => backend.revokeSession(id)).catch(report);
    }
    return send(res, 200, {});
  }

  if (route === "GET /api/chat") {
    const chosen = product.recordFor(user, url.searchParams.get("record"));
    if (!chosen) throw refusal(404, "no_such_record");
    const conversation = conversationFor(user, chosen);
    const open = conversation.turns.find(isOpen);
    if (open && url.searchParams.has("wait")) {
      const gone = new AbortController();
      res.once("close", () => gone.abort());
      try {
        await waitForNews(conversation, open, gone.signal);
      } catch (error) {
        if (gone.signal.aborted) return;
        report(error);
        // Deleted on the bot's server: no answer will come.
        if (error.status !== 404) throw refusal(502, "bot_unreachable");
        open.status = "failed";
      }
    }
    return send(res, 200, shown(user, conversation));
  }

  if (route === "POST /api/chat") {
    const input = await readJson(req);
    const chosen = product.recordFor(user, input.record);
    if (!chosen) throw refusal(404, "no_such_record");
    const question = typeof input.question === "string" ? input.question.trim() : "";
    if (!question || question.length > 4000 || !/^[\w-]{8,64}$/.test(input.id)) throw refusal(400, "invalid_question");
    const conversation = conversationFor(user, chosen);
    let turn = conversation.turns.find((entry) => entry.id === input.id);
    if (turn && turn.question !== question) throw refusal(409, "id_already_used");
    // One question at a time: the bot continues from its last answer.
    if (conversation.turns.some((entry) => entry !== turn && isOpen(entry))) throw refusal(409, "still_answering");
    if (!turn) {
      const last = conversation.turns.at(-1);
      const body = { message: product.promptFor(user, chosen, question) };
      // Only an answered turn can be continued. After a failure the bot starts over.
      if (last?.status === "answered") body.parentId = last.runId;
      turn = { id: input.id, question, body };
      conversation.turns.push(turn);
    }
    if (!turn.runId && turn.status !== "sending") await deliver(conversation, turn);
    return send(res, 200, shown(user, conversation));
  }

  throw refusal(404, "not_found");
}

const server = createServer((req, res) => {
  answer(req, res).catch((error) => {
    if (!error.refusal) console.error(error.name);
    if (res.headersSent) return res.destroy();
    send(res, error.refusal?.status ?? 500, { error: error.refusal?.code ?? "internal" });
  });
});
server.on("error", (error) => stop(`Could not listen on ${HOST}:${PORT} (${error.code}). Set PORT to another one.`));
server.listen(PORT, HOST, () => {
  console.log(`Open http://${HOST.includes(":") ? `[${HOST}]` : HOST}:${server.address().port}`);
  backendFor(bot.tenant).then(() => console.log(`The bot of tenant ${bot.tenant} accepts these keys.`), report);
});
