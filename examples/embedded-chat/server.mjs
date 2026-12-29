// A chat box inside your own product: `node server.mjs north-sales.json`, then open the address it prints.
//
// The browser talks only to this server. The bot's keys and the short session made from them stay here, because a MausBot
// server takes calls from backends, not from web pages, and a token that never leaves cannot leak from a page.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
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

// One bot per customer, by the customer's tenant: each file is one that `openmausbot platform provision` wrote. In
// production read these four values from your secret manager. The workerKey and monitorKey in it are not needed here.
const directory = new Map();
for (const file of process.argv.length > 2 ? process.argv.slice(2) : ["north-sales.json"]) {
  try {
    const { id, tenant, endpoint, key } = JSON.parse(readFileSync(file, "utf8"));
    if (!id || !tenant || !endpoint || !key) throw new Error("it needs id, tenant, endpoint and key");
    if (directory.has(tenant)) throw new Error(`another file is for the tenant ${tenant} too, and this example uses one bot for each`);
    directory.set(tenant, { installation: id, tenant, endpoint, token: key });
  } catch (error) {
    // The words of a JSON error quote the file, and it holds keys.
    stop(`Could not use the keys file ${file} (${error instanceof SyntaxError ? "it is not JSON" : error.code ?? error.message}). Use: node server.mjs north-sales.json`);
  }
}
const backendFor = createTenantRouter(async (tenant) => directory.get(tenant));

/** The signed-in user, or undefined. Whatever your product answers, only a user with an id and a tenant is let in. */
async function signedIn(req) {
  const user = await product.signedInUser(req);
  if (text(user?.id) && text(user?.tenant)) return user;
  if (user) console.error("signedInUser answered without `id` and `tenant` as text, so this request counts as signed out.");
}

/** Tells the page when someone else signed in. Two customers can each have a user 7, so the id alone does not. */
const identity = (user) => `${user.tenant}/${user.id}`;

// One conversation per customer, user and record. KEEP THESE IN YOUR DATABASE: here they last until this server stops.
// The bot's server gives you each reply again, but never the question your user typed.
const conversations = new Map();

/** What the bot's server takes as the id of a user or a record. */
const ID = /^[A-Za-z0-9_][A-Za-z0-9_.:@/-]{0,127}$/;

function conversationFor(user, record) {
  const { tenant, id: subject } = user, { id: resource } = record;
  if (!directory.has(tenant)) {
    throw refusal(500, "not_set_up", `There is no keys file for the tenant "${tenant}", only for ${[...directory.keys()].join(", ")}. Correct the user's tenant, or start with that customer's keys file too.`);
  }
  for (const [whose, id] of [["user", subject], ["record", resource]]) {
    if (typeof id !== "string" || !ID.test(id)) {
      throw refusal(500, "not_set_up", `The bot's server does not take this ${whose}'s id. It has to be text of up to 128 letters, digits and _ . : @ / - and to start with a letter, a digit or _. Use the id from your database.`);
    }
  }
  // Without the tenant, user 7 of one customer would read what user 7 of another one wrote.
  const key = JSON.stringify([tenant, subject, resource]);
  if (!conversations.has(key)) conversations.set(key, { tenant, subject, resource, turns: [], cursor: 0 });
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
/** The causes a session may read. "busy": the question waited for a free place, in vain, and never reached the bot.
 * "usage_limit": this customer has used up the limit you set for it. */
const CAUSES = ["busy", "usage_limit"];
/** A later question goes on from this one. One that the limit stopped is in its conversation too, unless it was the first. */
const goesOn = ({ status, body }) => status === "answered" || (status === "usage_limit" && body.parentId !== undefined);

function update(conversation, turn, run) {
  const wasOpen = isOpen(turn);
  turn.runId = run.id;
  turn.status = STATUS[run.status] ?? (CAUSES.includes(run.failure) ? run.failure : "failed");
  if (run.kind === "message" && run.reply !== undefined) turn.reply = run.reply;
  if (wasOpen && [...CAUSES, "failed"].includes(turn.status)) void logFailure(conversation, run.id);
}

/** Your user sees that it failed; your team sees why. Only the bot's key may read the cause, a session may not. */
async function logFailure({ tenant }, runId) {
  const cause = await backendFor(tenant).then((backend) => backend.get(runId)).then((run) => run.failure, () => undefined);
  console.error(`The bot could not answer (run ${runId}): ${cause ?? "see the bot server's log"}`);
}

/** Says why a call failed, with the stack when neither the bot's server nor the network was the cause. Never prints the
 * error itself: it can carry the request, with the key in its headers. */
function report(error) {
  const why = error instanceof MausBotError ? error.message : error.cause?.code ?? error.cause?.message ?? error.stack;
  console.error(`The bot's server did not take a call: ${/bearer/i.test(why) ? "the key has a character that cannot be sent" : why}`);
}

/** Sends a turn, or sends it again. As long as no run is known the key stays the same, so a question that did arrive
 * cannot run twice. A turn that has a run got no answer: its key would only bring that run back, so it gets a new one. */
async function deliver(conversation, turn) {
  if (goesOn(turn)) turn.body.parentId = turn.runId;
  if (turn.runId) Object.assign(turn, { runId: undefined, key: randomUUID() });
  turn.status = "sending";
  const send = () => asUser(conversation, (client) => client.send(turn.body, { idempotencyKey: turn.key }));
  try {
    const run = await send().catch((error) => {
      // The last answer cannot be continued: a later question failed, or the conversation is gone. Start a new one.
      if (!turn.body.parentId || (error.code !== "not_latest" && error.status !== 404)) throw error;
      delete turn.body.parentId;
      return send();
    });
    update(conversation, turn, run);
  } catch (error) {
    report(error);
    turn.status = error.status === 429 ? "busy" : "not_sent";
  }
}

/** Asks how an open turn stands. If it was sent again meanwhile, from another tab, the answer is about a run it no longer has. */
async function lookUp(conversation, turn, signal) {
  const { runId } = turn;
  const run = await asUser(conversation, (client) => client.get(runId, { signal }), signal);
  if (turn.runId === runId) update(conversation, turn, run);
}

/** Returns once the open turn has news, or after about ten seconds. `signal` ends the wait when the page goes away. */
async function waitForNews(conversation, turn, signal) {
  const until = Date.now() + 10_000;
  const before = turn.status;
  while (turn.runId && isOpen(turn)) {
    const after = conversation.cursor;
    await lookUp(conversation, turn, signal);
    if (turn.status !== before || Date.now() >= until) return;
    const { events } = await asUser(conversation, (client) => client.events(after, { wait: 10, signal }), signal).catch((error) => {
      // The bot's server lets only so many pages wait at once. This one asks again in a moment instead.
      if (error.status !== 429) throw error;
      return sleep(3000, { events: [] }, { signal });
    });
    conversation.cursor = Math.max(conversation.cursor, events.at(-1)?.cursor ?? 0);
  }
}

/** What the page may know. `fresh` marks where the bot started over and no longer knows what was said above. */
function shown(user, { turns }) {
  const startsOver = ({ body }, index) => !body.parentId && turns.slice(0, index).some(({ status }) => ["answered", "failed"].includes(status));
  return {
    user: identity(user),
    turns: turns.map((turn, index) => ({ id: turn.id, question: turn.question, status: turn.status, reply: turn.reply, fresh: startsOver(turn, index) })),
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

/** A browser can send anything. What is not text counts as empty, so no object from outside gets into your queries. */
const text = (value) => (typeof value === "string" ? value.trim() : "");

/** An answer other than 200. The page gets the code, and `why` goes to this server's output. */
const refusal = (status, code, why) => Object.assign(new Error(code), { refusal: { status, code, why } });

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

const PROXY_HEADERS = ["forwarded", "via", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "cf-connecting-ip"];

/** Refuses what most proxies and tunnels pass on, because the stand-in lets anyone in. One that adds nothing to a request
 * cannot always be told from this computer, so put none in front of this server while the stand-in is here. */
function fromThisComputer({ httpVersion, headers }) {
  // Some proxies speak HTTP/1.0 to the server behind them. No browser does.
  if (httpVersion === "1.0" || PROXY_HEADERS.some((name) => name in headers)) return false;
  // Others add nothing and replace the host, but what a browser sends still names the address its page came from.
  const isHere = (address) => LOCAL.includes(address.replace(/^https?:\/\//, "").replace(/:\d+$/, ""));
  return isHere(headers.host ?? "") && isHere(headers.origin ?? headers.host);
}

async function answer(req, res) {
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  if (product.standIn && !fromThisComputer(req)) {
    throw refusal(403, "stand_in_sign_in", "Refused a request that came through a proxy or for another address. Until your own sign-in is in your-product.mjs, only a browser on this computer gets in.");
  }
  const url = new URL(req.url, "http://localhost");
  const route = `${req.method} ${url.pathname}`;

  // Only the page itself is ever served, never a file by its name: the keys file may be in this folder.
  if (route === "GET /") return sendPage(res);
  if (product.standIn && route === "POST /api/sign-in") {
    if (!await product.signIn(res, text((await readJson(req)).person))) throw refusal(400, "unknown_person");
    return send(res, 200, {});
  }

  // `await` on everything your product answers: a promise that is not waited for looks like a user, and lets anyone in.
  const user = await signedIn(req);
  if (route === "GET /api/me") {
    return send(res, 200, {
      user: user && { id: identity(user), name: user.name, records: await product.recordsFor(user) },
      people: product.standIn ? product.people : [], signInPage: product.signInPage,
    });
  }
  if (!user) throw refusal(401, "signed_out");

  if (route === "POST /api/sign-out") {
    await readJson(req);
    await product.signOut(req, res);
    for (const conversation of conversations.values()) {
      const { session, tenant, subject } = conversation;
      if (tenant !== user.tenant || subject !== user.id || !session) continue;
      conversation.session = undefined;
      void Promise.all([backendFor(tenant), session]).then(([backend, { id }]) => backend.revokeSession(id)).catch(report);
    }
    return send(res, 200, {});
  }

  if (route === "GET /api/chat") {
    const chosen = await product.recordFor(user, text(url.searchParams.get("record")));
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
    const chosen = await product.recordFor(user, text(input.record));
    if (!chosen) throw refusal(404, "no_such_record");
    const id = text(input.id), question = text(input.question);
    if (!question || question.length > 4000 || !/^[\w-]{8,64}$/.test(id)) throw refusal(400, "invalid_question");
    const message = await product.promptFor(user, chosen, question);
    const conversation = conversationFor(user, chosen);
    // The page that asked an earlier question may be gone. Nobody else asks how it stands, and it would block this one.
    const earlier = conversation.turns.find((entry) => entry.id !== id && entry.runId && isOpen(entry));
    if (earlier) await lookUp(conversation, earlier).catch(report);
    // No `await` from here until the turn is stored, or two questions sent at once would both start.
    let turn = conversation.turns.find((entry) => entry.id === id);
    if (turn && turn.question !== question) throw refusal(409, "id_already_used");
    // One question at a time, because the bot continues from its last answer.
    if (conversation.turns.some((entry) => entry !== turn && isOpen(entry))) throw refusal(409, "still_answering");
    if (!turn) {
      const parentId = conversation.turns.findLast(goesOn)?.runId;
      turn = { id, key: id, question, body: { message, parentId }, status: "not_sent" };
      conversation.turns.push(turn);
    }
    if ([...CAUSES, "not_sent"].includes(turn.status)) await deliver(conversation, turn);
    return send(res, 200, shown(user, conversation));
  }

  throw refusal(404, "not_found");
}

const server = createServer((req, res) => {
  answer(req, res).catch((error) => {
    // The stack and not the error, which would also print all that hangs on it, such as a request with its headers.
    const { status, code, why } = error?.refusal ?? { status: 500, code: "internal", why: error?.stack ?? String(error) };
    if (why) console.error(why);
    if (res.headersSent) return res.destroy();
    send(res, status, { error: code });
  });
});
server.on("error", (error) => stop(`Could not listen on ${HOST}:${PORT} (${error.code}). Set PORT to another one.`));
server.listen(PORT, HOST, () => {
  console.log(`Open http://${HOST.includes(":") ? `[${HOST}]` : HOST}:${server.address().port}`);
  for (const tenant of directory.keys()) backendFor(tenant).then(() => console.log(`The bot of tenant ${tenant} accepts these keys.`), report);
});
