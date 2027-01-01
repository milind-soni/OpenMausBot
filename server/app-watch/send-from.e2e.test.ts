import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { widgetActions } from "../../shared/widget.ts";
import { startBrokerFake, type BrokerFake } from "../testing/broker-fake.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { startFakeConnectedApps, type FakeConnectedApps } from "../testing/fake-connected-apps.ts";
import { launchRestartableServer, type RestartableServer } from "../testing/restartable-server.ts";

// Two Gmail accounts on a real server (temporary home, the fake Claude CLI, a stand-in for Gmail): the bot's own tool calls
// go through the bridge and the relay, and what counts is which emails reached Gmail, and from which account.
const WAIT = { timeout: 30_000 };
const SEND = "GMAIL_SEND_EMAIL";
const scratch = mkdtempSync(join(tmpdir(), "omb-send-from-")), toolCalls = join(scratch, "tool-calls.json"), dump = join(scratch, "dump.json");
const addresses: Record<string, string> = {};
let server: RestartableServer, apps: FakeConnectedApps, broker: BrokerFake, work: string, home: string;

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${server.url}${path}`, {
    method, headers: { origin: server.url, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await response.json();
  expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
  return value;
}
type Chat = { id: string; threadId: string };
const messages = async (chat: Chat) => (await api("GET", `/api/threads/${chat.threadId}/messages?limit=200`)).messages as any[];
const cards = async (chat: Chat) => (await messages(chat)).filter((message) => message.widget);
const idle = () => expect.poll(async () => (await api("GET", "/api/bots")).bots.some((bot: any) => bot.busy), WAIT).toBe(false);
async function newBot(name: string): Promise<Chat> {
  const { bot } = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
  await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full" });
  return { id: bot.id, threadId: bot.threadId };
}
type Call = { account?: string; slug?: string; args?: object };
/** What the bot calls in a turn that says `text`, each on its own. */
const toolCall = (text: string, { account, slug = SEND, args }: Call) => ({ name: "COMPOSIO_MULTI_EXECUTE_TOOL", server: "composio", input: {
  tools: [{ tool_slug: slug, arguments: { recipient_email: "dana@acme.test", subject: text, body: "Hello", ...args }, ...(account ? { account } : {}) }],
} });
const answersWith = (text: string, calls: Call[]) => writeFileSync(toolCalls, JSON.stringify({ [text]: calls.map((call) => toolCall(text, call)) }));
async function turn(chat: Chat, body: object): Promise<void> {
  const before = (await messages(chat)).length;
  await api("POST", `/api/bots/${chat.id}/messages`, { threadId: chat.threadId, ...body });
  await expect.poll(async () => (await messages(chat)).slice(before).some((message) => message.role === "bot" && message.kind === "text" && !message.serverCard), WAIT).toBe(true);
  await idle();
}
async function says(chat: Chat, text: string, ...calls: Call[]): Promise<void> {
  answersWith(text, calls);
  await turn(chat, { text });
}
async function press(chat: Chat, label: string, ...calls: Call[]): Promise<void> {
  const card = (await cards(chat)).at(-1)!, button = widgetActions(card.widget.root).find((one) => one.label === label)!;
  answersWith(label, calls);
  await turn(chat, { sendId: randomBytes(8).toString("hex"), widgetAction: { messageId: card.id, ref: button.ref, rev: card.widget.rev } });
}
const wentOut = () => apps.calls.filter(({ tool }) => /SEND|REPLY/.test(tool) && tool !== "GMAIL_LIST_SEND_AS").map(({ item }) => item.account);
/** The turn that ran last was told which address its chat sends from. */
const toldBefore = () => readFileSync(dump, "utf8").includes("the person sends new emails from me@home.test");
const buttons = async (chat: Chat) => (await cards(chat)).map((card) => widgetActions(card.widget.root).map((one) => one.label));

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  apps = await startFakeConnectedApps();
  apps.answers[SEND] = () => ({ id: `sent-${randomBytes(4).toString("hex")}`, threadId: "t1", labelIds: ["SENT"] });
  apps.answers.GMAIL_GET_PROFILE = (_args, item) => ({ emailAddress: addresses[String(item.account)] });
  broker = await startBrokerFake();
  broker.toolsFrom = apps.url;
  const owner = await broker.install();
  work = broker.account(owner.userId, "gmail", "Work");
  home = broker.account(owner.userId, "gmail", "Home");
  Object.assign(addresses, { [work]: "me@work.test", [home]: "me@home.test" });
  server = await launchRestartableServer({
    env: { ...process.env, FAKE_CLAUDE_TOOL_CALLS_FILE: toolCalls, OMB_COMPOSIO_BROKER_URL: broker.url, OMB_COMPOSIO_BROKER_TOKEN: owner.token },
    configure: (config) => { config.features = { smartSetupChoices: false }; config.instances.claude.environment = { FAKE_CLAUDE_DUMP: dump }; },
  });
  for (const { id } of (await api("GET", "/api/routines")).routines) await api("PATCH", `/api/routines/${id}`, { enabled: false });
}, 60_000);

afterEach(() => { apps.calls.length = 0; });

afterAll(async () => {
  await server?.close();
  await broker?.close();
  await apps?.close();
  await removeTempDir(scratch);
  vi.restoreAllMocks();
});

describe("a person with two Gmail accounts", () => {
  it("is asked once per chat which address to send from: nothing goes out before, one email after the press, the next at once", async () => {
    const chat = await newBot("Writer");
    await says(chat, "Write to Dana", { account: work }, { account: home });
    expect(wentOut()).toEqual([]);
    expect(await buttons(chat)).toEqual([["me@work.test", "me@home.test"]]);

    await press(chat, "me@home.test", { account: home });
    expect(wentOut()).toEqual([home]);
    expect(await buttons(chat)).toEqual([[]]);

    await says(chat, "Now one to Eve", { account: home });
    expect(wentOut()).toEqual([home, home]);
    expect(await cards(chat)).toHaveLength(1);
    expect(toldBefore(), "the bot knew it before its first call").toBe(true);

    const { task } = await api("POST", `/api/bots/${chat.id}/tasks`, { title: "Another chat" }), other = { id: chat.id, threadId: task.threadId };
    await says(other, "Write to Finn", { account: home });
    expect(toldBefore()).toBe(false);
    expect(wentOut()).toEqual([home, home]);
    expect(await buttons(other)).toEqual([["me@work.test", "me@home.test"]]);

    await server.stop();
    await server.start();
    await says(chat, "One more to Gus", { account: home });
    expect(wentOut()).toEqual([home, home, home]);
  }, 120_000);

  it("is asked again when they want another address from now on: one press, one email, and that is the choice", async () => {
    const chat = await newBot("Changes");
    await says(chat, "Write to Hal from me@work.test", { account: work });
    expect(wentOut()).toEqual([]);
    await says(chat, "me@work.test", { account: work });
    expect(wentOut(), "the whole message is the answer").toEqual([work]);
    await says(chat, "Use me@home.test from now on and write to Ira", { account: home });
    expect(wentOut()).toEqual([work]);
    expect(await buttons(chat)).toEqual([[], ["me@work.test", "me@home.test"]]);
    await press(chat, "me@home.test", { account: home });
    await says(chat, "Now one to Joe", { account: home });
    expect(wentOut()).toEqual([work, home, home]);
  }, 90_000);

  /** Gmail's drafts, by id: what each account holds now. */
  const written: Record<string, Record<string, unknown>> = {};
  function gmailKeepsDrafts(): void {
    let made = 0;
    apps.answers.GMAIL_CREATE_EMAIL_DRAFT = (args, item) => {
      const id = `draft-${made += 1}-of-${item.account}`;
      written[id] = args as Record<string, unknown>;
      return { id, message: { id: `m-${id}`, threadId: `t-${id}` } }; // always a new thread, as for a thread id this mailbox does not have
    };
    apps.answers.GMAIL_UPDATE_DRAFT = (args) => {
      const { draft_id: id, ...rest } = args as { draft_id: string };
      Object.assign(written[id]!, rest);
      return { id };
    };
    apps.answers.GMAIL_GET_DRAFT = (args) => {
      const { recipient_email: to, subject, body } = written[(args as { draft_id: string }).draft_id] as Record<string, string>;
      return { message: { messageText: body, payload: { mimeType: "text/plain", headers: [{ name: "To", value: to }, { name: "Subject", value: subject }] } } };
    };
    apps.answers.GMAIL_DELETE_DRAFT = () => ({});
    apps.answers.GMAIL_SEND_DRAFT = () => ({ id: `sent-${randomBytes(4).toString("hex")}`, threadId: "t1", labelIds: ["SENT"] });
  }
  const CREATE = "GMAIL_CREATE_EMAIL_DRAFT", SEND_DRAFT = "GMAIL_SEND_DRAFT";
  const draftOf = async (chat: Chat) => (await messages(chat)).find((message) => message.emailDraft)!;
  const sentDrafts = () => apps.calls.filter(({ tool }) => tool === SEND_DRAFT).map(({ item, arguments: args }) => [item.account, written[(args as { draft_id: string }).draft_id]!.body]);

  it("sends the draft they saw, with what they changed on its card, when they say to send it", async () => {
    gmailKeepsDrafts();
    const chat = await newBot("Seen");
    await says(chat, "Draft a note to Lea", { account: work, slug: CREATE });
    const { id: messageId, emailDraft: { draftId, to, cc, bcc, subject, body } } = await draftOf(chat), base = { to, cc, bcc, subject, body };
    await api("POST", "/api/email-draft", { threadId: chat.threadId, messageId, action: "save", base, draft: { ...base, body: "Hello Lea, as I changed it" } });
    await says(chat, "Send it", { account: work, slug: SEND_DRAFT, args: { draft_id: draftId } });
    expect(sentDrafts()).toEqual([[work, "Hello Lea, as I changed it"]]);
    expect(await cards(chat)).toEqual([]);
    await says(chat, "Now write to Max", { account: work });
    expect(wentOut(), "it was the choice").toEqual([work, work]);
  }, 90_000);

  it("is asked about a draft they never saw; after the press the server moves it, and what goes out once is their own version", async () => {
    gmailKeepsDrafts();
    const chat = await newBot("Held");
    answersWith("Write to Noa by a draft", [{ account: work, slug: CREATE }, { account: work, slug: SEND_DRAFT, args: { draft_id: "draft-1-of-" + work } }]);
    await turn(chat, { text: "Write to Noa by a draft" });
    expect(wentOut()).toEqual([]);
    expect(await buttons(chat)).toEqual([["me@work.test", "me@home.test"]]);
    const { id: messageId, emailDraft: { to, cc, bcc, subject, body } } = await draftOf(chat), base = { to, cc, bcc, subject, body };
    await api("POST", "/api/email-draft", { threadId: chat.threadId, messageId, action: "save", base, draft: { ...base, body: "Hello Noa, as I changed it" } });
    await press(chat, "me@home.test", { account: work, slug: SEND_DRAFT, args: { draft_id: "draft-1-of-" + work } }, { account: home, slug: SEND_DRAFT, args: { draft_id: "draft-2-of-" + home } });
    expect(sentDrafts()).toEqual([[home, "Hello Noa, as I changed it"]]);
    expect(apps.calls.filter(({ tool }) => tool === "GMAIL_DELETE_DRAFT").map(({ item }) => item.account)).toEqual([work]);
    expect((await draftOf(chat)).emailDraft).toMatchObject({ account: home, from: { account: home, name: "me@home.test" }, sentAt: expect.any(Number) });
    expect(await buttons(chat)).toEqual([[]]);
  }, 90_000);

  it("is asked about a new draft that only claims to answer an email, also when they chose another address", async () => {
    gmailKeepsDrafts();
    const chat = await newBot("Claims"), claimed = { slug: CREATE, args: { thread_id: "thread-in-the-other-mailbox" } };
    await says(chat, "Answer Pia by a draft", { account: work, ...claimed }, { account: work, slug: SEND_DRAFT, args: { draft_id: `draft-1-of-${work}` } });
    expect(sentDrafts()).toEqual([]);
    expect((await draftOf(chat)).emailDraft.from).toEqual({ account: work, name: "me@work.test", others: [{ account: home, name: "me@home.test" }] });
    await press(chat, "me@home.test");
    await says(chat, "Answer Quin by a draft", { account: work, ...claimed }, { account: work, slug: SEND_DRAFT, args: { draft_id: `draft-2-of-${work}` } });
    expect(sentDrafts(), "against the pressed address").toEqual([]);
  }, 90_000);

  it("is asked when they typed \"and send it\" before the draft was there to see", async () => {
    gmailKeepsDrafts();
    const chat = await newBot("Quick"), gate = join(scratch, "typed");
    const draft_id = `draft-1-of-${work}`;
    writeFileSync(toolCalls, JSON.stringify({ "and send it": [toolCall("and send it", { account: work, slug: SEND_DRAFT, args: { draft_id } })], "Draft a note to Noa": [{ name: "Bash", input: { command: "true" }, hold: true, release: gate }, toolCall("Draft a note to Noa", { account: work, slug: CREATE })] }));
    await api("POST", `/api/bots/${chat.id}/messages`, { threadId: chat.threadId, text: "Draft a note to Noa" });
    await expect.poll(async () => (await api("GET", "/api/bots")).bots.some((bot: any) => bot.busy), WAIT).toBe(true);
    expect(await api("POST", `/api/bots/${chat.id}/messages`, { threadId: chat.threadId, text: "and send it", followUp: "queue" })).toMatchObject({ queued: true });
    expect(apps.calls.map(({ tool }) => tool)).not.toContain(CREATE);
    writeFileSync(gate, "");
    await expect.poll(async () => (await messages(chat)).filter((message) => message.role === "user").length, WAIT).toBe(2);
    await expect.poll(async () => (await messages(chat)).at(-1)!.role, WAIT).toBe("bot");
    await idle();
    expect((await draftOf(chat)).emailDraft.draftId, "it was made").toBe(draft_id);
    expect(sentDrafts()).toEqual([]);
    expect(await buttons(chat)).toEqual([["me@work.test", "me@home.test"]]);
    await says(chat, "Now I see it, so send the draft", { account: work, slug: SEND_DRAFT, args: { draft_id } });
    expect(sentDrafts()).toEqual([[work, "Hello"]]);
  }, 90_000);

  it("changes where a draft goes from on its card, and Send there is the choice for the chat", async () => {
    gmailKeepsDrafts();
    const chat = await newBot("Drafts");
    await says(chat, "Draft a note to Jo", { account: work, slug: "GMAIL_CREATE_EMAIL_DRAFT" });
    const draft = () => draftOf(chat);
    const { id: messageId, emailDraft: { to, cc, bcc, subject, body, from } } = await draft(), base = { to, cc, bcc, subject, body };
    expect(from).toEqual({ account: work, name: "me@work.test", others: [{ account: home, name: "me@home.test" }] });
    await api("POST", "/api/email-draft", { threadId: chat.threadId, messageId, action: "from", account: home, base, draft: base });
    expect(apps.calls.filter(({ tool }) => /CREATE|DELETE/.test(tool)).map(({ tool, item }) => [tool, item.account])).toEqual([["GMAIL_CREATE_EMAIL_DRAFT", work], ["GMAIL_CREATE_EMAIL_DRAFT", home], ["GMAIL_DELETE_DRAFT", work]]);
    expect((await draft()).emailDraft).toMatchObject({ draftId: `draft-2-of-${home}`, account: home, from: { name: "me@home.test" } });
    await api("POST", "/api/email-draft", { threadId: chat.threadId, messageId, action: "send", draftId: `draft-2-of-${home}`, base });
    expect(wentOut()).toEqual([home]);
    await says(chat, "Now write to Kay", { account: home });
    expect(wentOut()).toEqual([home, home]);
    expect(await cards(chat)).toEqual([]);
  }, 60_000);

  it("is asked nothing for an answer to an email", async () => {
    const chat = await newBot("Answers");
    await says(chat, "Answer Ida", { account: work, slug: "GMAIL_REPLY_TO_THREAD", args: { thread_id: "t9", message_body: "Yes" } });
    expect(wentOut()).toEqual([work]);
    expect(await cards(chat)).toEqual([]);
  }, 60_000);

  it("is asked nothing by a routine, which sends as it always did", async () => {
    const bot = await newBot("Routine"), prompt = "Send the weekly report";
    answersWith(prompt, [{ account: work }]);
    const { routine } = await api("POST", "/api/routines", { name: "Weekly", prompt, botId: bot.id, schedule: { type: "daily", time: "03:00", weekdays: [1] }, enabled: true });
    const { run } = await api("POST", `/api/routines/${routine.id}/run`);
    await expect.poll(async () => (await api("GET", "/api/routines")).runs.find((one: any) => one.id === run.id)?.status, WAIT).toBe("completed");
    expect(wentOut()).toEqual([work]);
  }, 60_000);
});
