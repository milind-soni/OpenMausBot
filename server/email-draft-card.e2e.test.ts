// The draft card's Save and Send in an isolated server (docs/verification/README.md): a disposable data folder, the fake engine, and
// a loopback stand-in for Composio that holds Gmail's drafts. Nothing reaches a real Gmail or the person's own app.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../scripts/control-omb.ts";
import type { EmailDraftEdit } from "../shared/email-draft.ts";
import { SessionRegistry } from "./sessions.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { readRegistry, writeRegistry } from "./testing/registry.ts";

const key = "isolated-email-draft-capability";
type Draft = EmailDraftEdit;
let fixture: VerificationServer;
let child: ChildProcess;
let broker: Server;
let brokerOrigin = "";
let admin = "";
let botId = "";
let threadId = "";
/** Gmail's drafts, as the stand-in holds them. */
const gmail = new Map<string, Draft>();
/** The drafts Gmail sent, in order. */
const sent: Array<Draft & { id: string }> = [];
/** Every Gmail tool call that reached the stand-in, in order. */
const reached: string[] = [];
const evidence: unknown[] = [];
/** One id per draft the stand-in makes, never reused once a sent draft leaves the map. */
let draftSeq = 0;
const readFailures = new Map<string, string>();
let holdSession: Promise<void> | undefined;
let sessionEntered: (() => void) | undefined;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { "content-type": "application/json", authorization: `Bearer ${admin}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000),
  });
  const result = { status: response.status, body: await response.json() as any };
  evidence.push({ method, path, body, result });
  return result;
};
const mint = async (thread = threadId) => {
  const response = await fetch(fixture.info.url + "/api/testing/internal-capability", {
    method: "POST", headers: { "content-type": "application/json", "x-openmausbot-test-capability": key },
    body: JSON.stringify({ botId, threadId: thread, kind: "connectors" }),
  });
  expect(response.status).toBe(201);
  return (await response.json() as any).token as string;
};
/** The bot's own Gmail call, through the server's connector relay. */
const botCall = async (slug: string, args: Record<string, unknown>, thread = threadId) => {
  const response = await fetch(fixture.info.url + "/api/internal/connectors/mcp", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${await mint(thread)}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: slug, arguments: args }] } } }),
  });
  const body = await response.json() as any;
  evidence.push({ botCall: slug, args, status: response.status, isError: body.result?.isError === true });
  expect(response.status).toBe(200);
  expect(body.result?.isError).not.toBe(true);
  return body;
};
const cardsIn = async (thread = threadId) =>
  ((await api("GET", `/api/threads/${thread}/messages?limit=100`)).body.messages as any[]).filter((row) => row.emailDraft);
const draftCard = async (thread = threadId) => (await cardsIn(thread)).at(-1);
const fieldsOf = (card: any): Draft => ({ to: card.emailDraft.to, cc: card.emailDraft.cc, bcc: card.emailDraft.bcc, subject: card.emailDraft.subject, body: card.emailDraft.body });
const save = (card: any, base: Draft, draft: Draft, thread = threadId) => api("POST", "/api/email-draft", { threadId: thread, messageId: card.id, action: "save", base, draft });
const send = (card: any, thread = threadId) => api("POST", "/api/email-draft", { threadId: thread, messageId: card.id, action: "send", draftId: card.emailDraft.draftId, base: fieldsOf(card) });

beforeAll(async () => {
  broker = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader("content-type", "application/json");
    if (req.url?.split("?")[0] === "/v1/connectors/connected") return res.end(JSON.stringify({ services: { gmail: { connected: true } } }));
    if (req.url === "/api/tool_router/session/fixture-session") {
      if (holdSession) { sessionEntered?.(); await holdSession; }
      return res.end(JSON.stringify({ session_id: "fixture-session", mcp: { type: "http", url: brokerOrigin + "/mcp" },
        config: { user_id: "fixture-user", multi_account: { enable: true, max_accounts_per_toolkit: 10, require_explicit_selection: true } } }));
    }
    if (req.url === "/mcp") {
      const tools = body.params?.arguments?.tools;
      if (!Array.isArray(tools)) return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "relay-ok" }] } }));
      const first = tools[0];
      if (first?.tool_slug === "GMAIL_GET_DRAFT" && readFailures.get(first.arguments.draft_id) === "relay") {
        reached.push(first.tool_slug);
        res.setHeader("Content-Length", 20 * 1024 * 1024 + 1);
        return res.end("{}");
      }
      const results = tools.map((tool: any) => {
        reached.push(tool.tool_slug);
        const args = tool.arguments ?? {};
        const respond = (response: unknown) => ({ tool_slug: tool.tool_slug, response });
        if (tool.tool_slug === "GMAIL_CREATE_EMAIL_DRAFT" || tool.tool_slug === "GMAIL_UPDATE_DRAFT") {
          const id = tool.tool_slug === "GMAIL_CREATE_EMAIL_DRAFT" ? `draft-${++draftSeq}` : args.draft_id;
          const was = gmail.get(id);
          if (tool.tool_slug === "GMAIL_UPDATE_DRAFT" && !was) return respond({ successful: false, error: "Draft not found" });
          // An update leaves in Gmail what it omits.
          const kept = (name: string, value: () => unknown, before: unknown) => (args[name] === undefined ? before : value());
          const to = [...kept("recipient_email", () => [args.recipient_email].filter(Boolean), was?.to.slice(0, 1) ?? []) as string[],
            ...kept("extra_recipients", () => args.extra_recipients, was?.to.slice(1) ?? []) as string[]];
          gmail.set(id, { to, cc: kept("cc", () => args.cc, was?.cc ?? []) as string[], bcc: kept("bcc", () => args.bcc, was?.bcc ?? []) as string[],
            subject: kept("subject", () => args.subject, was?.subject ?? "") as string, body: kept("body", () => args.body, was?.body ?? "") as string });
          return respond({ successful: true, data: { id, message: { id: `msg-${id}`, threadId: args.thread_id ?? "gmail-thread" } } });
        }
        if (tool.tool_slug === "GMAIL_SEND_DRAFT") {
          const draft = gmail.get(args.draft_id);
          if (!draft) return respond({ successful: false, error: "Draft not found" });
          gmail.delete(args.draft_id);
          sent.push({ id: args.draft_id, ...draft });
          return respond({ successful: true, data: { id: `msg-${args.draft_id}`, threadId: "gmail-thread" } });
        }
        if (tool.tool_slug === "GMAIL_GET_DRAFT") {
          const failure = readFailures.get(args.draft_id);
          if (failure === "metadata") return respond({ successful: true, data: { id: args.draft_id } });
          if (failure === "preview") return respond({ successful: true, data_preview: {} });
          if (failure) return respond({ successful: false, error: failure });
          const draft = gmail.get(args.draft_id);
          if (!draft) return respond({ successful: false, error: "Draft not found" });
          const headers = [["To", draft.to], ["Cc", draft.cc], ["Bcc", draft.bcc], ["Subject", [draft.subject]]]
            .filter(([, values]) => (values as string[]).some(Boolean)).map(([name, values]) => ({ name, value: (values as string[]).join(", ") }));
          return respond({ successful: true, data: { id: args.draft_id, message: { to: draft.to.join(", "), subject: draft.subject, messageText: draft.body, payload: { headers } } } });
        }
        return respond({ successful: false, error: "not in this fixture" });
      });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ successful: true, data: { results } }) }] } }));
    }
    return res.end(JSON.stringify({ items: [{ slug: "gmail", connected_account: { id: "fixture-account", status: "ACTIVE" } }] }));
  });
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  brokerOrigin = `http://127.0.0.1:${(broker.address() as { port: number }).port}`;
  fixture = await launchVerificationServer();
  const created = await fetch(fixture.info.url + "/api/bots", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Draft card fixture" }) });
  expect(created.status).toBe(201);
  ({ id: botId, threadId } = (await created.json() as any).bot);
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  const bots = readRegistry(fixture.info.dataDir).bots;
  const saved = bots.find((row: any) => row.id === botId);
  saved.approvalMode = "full";
  for (const task of saved.tasks) task.approvalMode = "full";
  writeRegistry(fixture.info.dataDir, { bots });
  const configFile = join(fixture.info.dataDir, "config.json");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.signIn = { admins: ["admin@fixture.test"] };
  config.composio = { apiKey: "ak_isolated_fixture", userId: "fixture-user", sessionId: "fixture-session" };
  writeFileSync(configFile, JSON.stringify(config));
  const sessions = new SessionRegistry({ file: join(fixture.info.dataDir, "sessions.json"), emailScopes: () => ["admin", "client"] });
  admin = sessions.issue({ label: "isolated admin", email: "admin@fixture.test", scopes: ["admin", "client"] }).token;
  sessions.close();
  const log = openSync(fixture.info.logPath, "a", 0o600);
  const env = { ...verificationServerEnvironment({}, fixture.info.dataDir, Number(new URL(fixture.info.url).port)),
    OMB_TEST_INTERNAL_CAPABILITY_KEY: key, OMB_COMPOSIO_API: brokerOrigin + "/api", OMB_COMPOSIO_TOOLKITS_API: brokerOrigin + "/api" };
  child = spawn(process.execPath, verificationServerArgs(env), {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env,
    stdio: ["ignore", log, log],
  });
  closeSync(log);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try { if ((await fetch(fixture.info.url + "/api/health")).ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("isolated email draft server did not start");
}, 40_000);

afterAll(async () => {
  const evidencePath = fixture.info.logPath + ".email-draft-card.json";
  writeFileSync(evidencePath, JSON.stringify({ fixture: fixture.info, evidence, reached, gmail: Object.fromEntries(gmail) }, null, 2));
  await waitForExit(child, { signal: "SIGTERM" });
  await fixture.close();
  await new Promise<void>((resolve) => broker.close(() => resolve()));
  console.info(JSON.stringify({ logPath: fixture.info.logPath, evidencePath, fixtureRemoved: !existsSync(fixture.info.dataDir) }));
});

const first: Draft = { to: ["ana@example.test", "ben@example.test"], cc: ["cy@example.test"], bcc: [], subject: "Launch", body: "Hi both,\nready." };

it("shows the bot's draft as a card, and Save writes the edit to the same Gmail draft", async () => {
  await botCall("GMAIL_CREATE_EMAIL_DRAFT", { user_id: "me", recipient_email: "ana@example.test", extra_recipients: ["ben@example.test"], cc: ["cy@example.test"], subject: "Launch", body: "Hi both,\nready." });
  const card = await draftCard();
  expect(fieldsOf(card)).toEqual(first);
  const before = reached.length;
  const edit = { ...first, subject: "Launch (final)" };
  expect((await save(card, first, edit)).status).toBe(200);
  expect(reached.slice(before)).toEqual(["GMAIL_GET_DRAFT", "GMAIL_UPDATE_DRAFT"]);
  expect(gmail.get(card.emailDraft.draftId)).toEqual(edit);
  expect(fieldsOf(await draftCard())).toEqual(edit);
});

it("saves nothing over a bot's partial update made after the edit started, and the card shows Gmail's version", async () => {
  const card = await draftCard();
  const base = fieldsOf(card);
  // The person opens Edit; the bot then changes only the recipients.
  await botCall("GMAIL_UPDATE_DRAFT", { user_id: "me", draft_id: card.emailDraft.draftId, recipient_email: "ana@example.test", extra_recipients: ["dan@example.test"] });
  const before = reached.length;
  const refused = await save(card, base, { ...base, subject: "Launch (typo fixed)" });
  expect(refused.status).toBe(409);
  expect(refused.body.errorKey).toBe("serverError.emailDraft.changed");
  expect(reached.slice(before)).toEqual(["GMAIL_GET_DRAFT"]);
  expect(gmail.get(card.emailDraft.draftId)).toMatchObject({ to: ["ana@example.test", "dan@example.test"], subject: "Launch (final)" });
  expect(fieldsOf(await draftCard())).toEqual(gmail.get(card.emailDraft.draftId));
});

it("saves nothing over a change made in Gmail itself, and the card shows it", async () => {
  const card = await draftCard();
  const base = fieldsOf(card);
  gmail.set(card.emailDraft.draftId, { ...base, body: "Edited in Gmail." });
  const before = reached.length;
  const refused = await save(card, base, { ...base, subject: "Mine" });
  expect(refused.status).toBe(409);
  expect(reached.slice(before)).toEqual(["GMAIL_GET_DRAFT"]);
  expect(gmail.get(card.emailDraft.draftId)!.subject).toBe("Launch (final)");
  expect((await draftCard()).emailDraft.body).toBe("Edited in Gmail.");
  // Edit again from what the card now shows: it saves.
  const fresh = fieldsOf(await draftCard());
  expect((await save(await draftCard(), fresh, { ...fresh, subject: "Mine" })).status).toBe(200);
  expect(gmail.get(card.emailDraft.draftId)).toEqual({ ...fresh, subject: "Mine" });
});

it("saves nothing when the bot loses Gmail write access while the call is being set up", async () => {
  const card = await draftCard();
  const base = fieldsOf(card);
  const was = gmail.get(card.emailDraft.draftId);
  let release!: () => void;
  holdSession = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { sessionEntered = resolve; });
  const before = reached.length;
  const pressing = save(card, base, { ...base, subject: "Not allowed" });
  await entered;
  // Permissions change after the press was checked, while the relay waits for its session.
  expect((await api("PATCH", `/api/bots/${botId}`, { connectorScopes: { apps: { gmail: "read" } } })).status).toBe(200);
  holdSession = undefined;
  release();
  const refused = await pressing;
  expect(refused.status).toBe(403);
  expect(reached.slice(before)).toEqual([]);
  expect(gmail.get(card.emailDraft.draftId)).toEqual(was);
  expect(fieldsOf(await draftCard())).toEqual(base);
  expect((await api("PATCH", `/api/bots/${botId}`, { connectorScopes: null })).status).toBe(200);
});

it("sends nothing when the bot may only read Gmail", async () => {
  await botCall("GMAIL_CREATE_EMAIL_DRAFT", { user_id: "me", recipient_email: "ana@example.test", subject: "Read-only send", body: "From the card." });
  const card = await draftCard();
  expect((await api("PATCH", `/api/bots/${botId}`, { connectorScopes: { apps: { gmail: "read" } } })).status).toBe(200);
  const before = reached.length, sentBefore = sent.length;
  const refused = await send(card);
  expect(refused.status).toBe(403);
  expect(refused.body.errorKey).toBe("serverError.emailDraft.sendNotAllowed");
  expect(reached.slice(before)).toEqual([]);
  expect(sent).toHaveLength(sentBefore);
  expect((await api("PATCH", `/api/bots/${botId}`, { connectorScopes: null })).status).toBe(200);
});

it("saves nothing from a card in a room, and nothing reaches Gmail", async () => {
  const made = await api("POST", "/api/groups", { name: "Draft room", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } });
  expect(made.status).toBe(201);
  const room = made.body.group.threadId as string;
  await botCall("GMAIL_CREATE_EMAIL_DRAFT", { user_id: "me", recipient_email: "ana@example.test", subject: "Room draft", body: "From the room." }, room);
  const card = await draftCard(room);
  expect(card.emailDraft.subject).toBe("Room draft");
  const was = gmail.get(card.emailDraft.draftId);
  const before = reached.length;
  const refused = await save(card, fieldsOf(card), { ...fieldsOf(card), subject: "Saved from the room" }, room);
  expect(refused.status).toBe(404);
  expect(refused.body.errorKey).toBe("serverError.emailDraft.notHere");
  expect(reached.slice(before)).toEqual([]);
  expect(gmail.get(card.emailDraft.draftId)).toEqual(was);
});

it("keeps the bot's answer from Gmail when the card can't be written", async () => {
  const cardsBefore = (await cardsIn()).length;
  // Another connection holds the transcript database's write lock, so the server's card write fails.
  const lock = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  lock.exec("BEGIN IMMEDIATE");
  let answer: any;
  try {
    answer = await botCall("GMAIL_CREATE_EMAIL_DRAFT", { user_id: "me", recipient_email: "ana@example.test", subject: "Not shown", body: "Card write fails." });
  } finally {
    lock.exec("ROLLBACK");
    lock.close();
  }
  const id = JSON.parse(answer.result.content[0].text).data.results[0].response.data.id as string;
  expect(gmail.get(id)?.subject).toBe("Not shown");
  expect(id).toBe(`draft-${draftSeq}`);
  expect(await cardsIn()).toHaveLength(cardsBefore);
});

it("sends the Gmail draft after checking it still matches the card, and the card shows it was sent", async () => {
  await botCall("GMAIL_CREATE_EMAIL_DRAFT", { user_id: "me", recipient_email: "ana@example.test", cc: ["cy@example.test"], subject: "Send me", body: "Ready to go." });
  const card = await draftCard();
  const before = reached.length;
  expect((await send(card)).status).toBe(200);
  expect(reached.slice(before)).toEqual(["GMAIL_GET_DRAFT", "GMAIL_SEND_DRAFT"]);
  expect(sent.at(-1)).toEqual({ id: card.emailDraft.draftId, to: ["ana@example.test"], cc: ["cy@example.test"], bcc: [], subject: "Send me", body: "Ready to go." });
  expect(gmail.has(card.emailDraft.draftId)).toBe(false);
  const after = await draftCard();
  expect(after.emailDraft.sentAt).toBeTruthy();
  expect(after.text).toContain("Email sent");
  // A second press cannot send it again.
  const again = await send(card);
  expect(again.status).toBe(409);
  expect(again.body.errorKey).toBe("serverError.emailDraft.alreadySent");
});

it("sends nothing when Gmail changed since the card, and shows Gmail's version", async () => {
  await botCall("GMAIL_CREATE_EMAIL_DRAFT", { user_id: "me", recipient_email: "ana@example.test", subject: "Changed", body: "The card's copy." });
  const card = await draftCard();
  gmail.set(card.emailDraft.draftId, { ...fieldsOf(card), subject: "Changed in Gmail" });
  const before = reached.length;
  const refused = await send(card);
  expect(refused.status).toBe(409);
  expect(refused.body.errorKey).toBe("serverError.emailDraft.sendChanged");
  expect(reached.slice(before)).toEqual(["GMAIL_GET_DRAFT"]);
  expect(sent.some((one) => one.id === card.emailDraft.draftId)).toBe(false);
  expect((await draftCard()).emailDraft.subject).toBe("Changed in Gmail");
});

it("refuses to send an HTML draft whose body the card cannot compare, and makes no send call", async () => {
  await botCall("GMAIL_CREATE_EMAIL_DRAFT", { user_id: "me", recipient_email: "ana@example.test", subject: "HTML draft", body: "<p>Hi Ana,</p>", is_html: true });
  const card = await draftCard();
  expect(card.emailDraft.html).toBe(true);
  const before = reached.length;
  const refused = await send(card);
  expect(refused.status).toBe(409);
  expect(refused.body.errorKey).toBe("serverError.emailDraft.htmlUnsendable");
  expect(reached.slice(before)).toEqual([]);
});

it.each(["relay", "Message too large", "preview", "metadata"])("blocks Send when the draft read returns %s", async (failure) => {
  await botCall("GMAIL_CREATE_EMAIL_DRAFT", { user_id: "me", recipient_email: "ana@example.test", subject: "Large draft", body: "Review me." });
  const card = await draftCard();
  readFailures.set(card.emailDraft.draftId, failure);
  const before = reached.length;
  const refused = await send(card);
  expect(refused.status).toBe(502);
  expect(reached.slice(before)).toEqual(["GMAIL_GET_DRAFT"]);
  expect((await draftCard()).emailDraft.sentAt).toBeUndefined();
  if (failure !== "metadata") expect(refused.body.error).toContain("Nothing was sent. Choose “Open in Gmail”");
  expect(refused.body.errorKey).toBe(failure === "metadata" ? "serverError.emailDraft.sendUnreadable" : "serverError.emailDraft.sendTooLarge");
});
