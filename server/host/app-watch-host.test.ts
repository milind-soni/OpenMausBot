import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectorCall } from "../../shared/outbound.ts";
import { widgetActions } from "../../shared/widget.ts";
import { OwnedFile } from "../atomic.ts";
import { DATA_DIR } from "../config.ts";
import { writeMemoryDoc } from "../memory-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SideJobText } from "../side-jobs.ts";
import { Store, type BotRecord, type Message } from "../store.ts";
import { ensureWorkspace } from "../workspace.ts";
import { createAppWatchHost, type AppWatchHostDeps } from "./app-watch-host.ts";

type Accounts = { id: string; status: string; alias?: string }[];
const HOUR = 60 * 60_000;
const ME = { id: "p_owner", name: "Me" };
const GUEST = { id: "p_guest", name: "Guest" };

let dir: string, store: Store, scout: BotRecord, thread: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "app-watch-host-"));
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-28T10:00:00Z") });
  store = new Store(() => ({ instanceId: "claude", model: "m" }));
  scout = store.createBot({ name: "Scout" });
  thread = store.createTask(scout.id, "Offer")!.threadId;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((done) => { setImmediate(done); }); };

function setup(more: Partial<AppWatchHostDeps> = {}, given: { stopped?: () => boolean; confines?: (threadId: string) => boolean } = {}) {
  const w = {
    features: { appWatch: "on" } as { appWatch?: "on" | "off" },
    accounts: { gmail: [{ id: "ca_1", status: "ACTIVE", alias: "Work" }] } as Record<string, Accounts>,
    /** What the look at the accounts does now. */
    look: "whole" as "whole" | "partly" | "fails",
    looks: 0,
    working: () => [...store.bots] as BotRecord[],
    calls: [] as { slug: string; account?: string }[],
    /** What the AI answers. */
    says: "{}",
    /** What Gmail got to send, and what happens just before each of those calls goes out. */
    replies: [] as { account?: string; arguments: Record<string, unknown> }[],
    beforeSend: () => {},
    /** Gmail's own error to a send, which the service also says for the whole call. */
    refuses: undefined as string | undefined,
    /** An account's own address, where it is not me@x.com. */
    addresses: {} as Record<string, string>,
    /** The calls so far, and what each waits for. */
    asked: 0, /** How many connections changed. */ connections: 0, slow: undefined as Promise<void> | undefined,
    prompts: [] as string[],
    notify: vi.fn(),
    changed: vi.fn(),
    timers: [] as (() => void)[],
    host: undefined as unknown as ReturnType<typeof createAppWatchHost>,
    saved: () => JSON.parse(readFileSync(join(dir, "app-watch.json"), "utf8")),
    async relayed(args: Record<string, unknown> = {}, call: Partial<ConnectorCall> = {}, threadId = thread, answer: unknown = { successful: true, data: { id: "m1", threadId: "t1" } }, botId = scout.id) {
      const calls: ConnectorCall[] = [{ slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "dana@x.com", subject: "Offer", ...args }, ...call }];
      w.host.relayed(botId, threadId, calls, new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: JSON.stringify(answer) }] } })), 7);
      await settle();
    },
    follows: () => (existsSync(join(dir, "app-watch.json")) ? w.saved().followed : []) as { accountId: string; threadId: string; startedAt: number }[],
  };
  const writer: SideJobText = { via: "engine", generateText: async (prompt) => { w.prompts.push(prompt); return w.says; } };
  const answers: Record<string, unknown> = {
    GMAIL_GET_PROFILE: { emailAddress: "me@x.com" }, GMAIL_FETCH_EMAILS: { messages: [] },
    GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: { messageId: "r1", payload: { headers: [{ name: "Subject", value: "Re: Offer" }, { name: "From", value: "Dana <dana@x.com>" }, { name: "To", value: "me@x.com, eve@x.com" }] }, messageText: "Yes please" },
    GMAIL_LIST_SEND_AS: { sendAs: [{ sendAsEmail: "me@x.com" }] },
    GMAIL_FETCH_MESSAGE_BY_THREAD_ID: { messages: [{ messageId: "r1", threadId: "t1", sender: "Dana <dana@x.com>", messageTimestamp: "2026-12-28T10:00:00Z" }] }, GMAIL_REPLY_TO_THREAD: { id: "m9", threadId: "t1" },
  };
  w.host = createAppWatchHost({
    store, features: () => w.features, personal: false, memoryBots: () => store.bots, workingBots: () => w.working(), confinedWork: () => false, botApiThread: () => false, ownerOnlyThread: () => true,
    provenOwner: (person) => person === ME.id, ownServer: () => ({ admin: null }), sessions: () => [], routines: () => null, ownersRoutine: () => true, botWorking: () => false, groupWorking: () => false,
    turnedOn: () => { w.features = { appWatch: "on" }; }, sideJobs: { text: () => writer }, notify: w.notify, wrote: () => {}, appAllowed: () => true, watchesChanged: w.changed,
    held: () => Object.fromEntries(Object.entries(w.accounts).map(([app, accounts]) => [app, { accounts }])),
    connected: async () => {
      w.looks += 1;
      if (w.look === "fails") throw new Error("not now");
      return { services: Object.fromEntries(Object.entries(w.accounts).map(([app, accounts]) => [app, { accounts }])), complete: w.look === "whole" };
    },
    relay: async (payload, _session, _signal, beforeSend) => {
      const frame = payload as { id?: string; method: string; params?: { arguments?: { tools?: { tool_slug: string; account?: string; arguments: Record<string, unknown> }[] } } };
      const tool = frame.method === "tools/call" ? frame.params!.arguments!.tools![0]! : undefined;
      if (tool) { w.asked += 1; await w.slow; }
      if (tool?.tool_slug === "GMAIL_REPLY_TO_THREAD") {
        w.beforeSend();
        await beforeSend?.();
        w.replies.push({ account: tool.account, arguments: tool.arguments });
      }
      if (tool) w.calls.push({ slug: tool.tool_slug, account: tool.account });
      if (tool?.tool_slug === "GMAIL_REPLY_TO_THREAD" && w.refuses) {
        const said = JSON.stringify({ successful: false, error: "1 of 1 tools failed", data: { results: [{ index: 0, tool_slug: tool.tool_slug, response: { successful: false, data: {}, error: w.refuses } }] } });
        return { status: 200, transportSessionId: "s", bytes: new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { isError: true, content: [{ type: "text", text: said }] } })) };
      }
      const text = tool && JSON.stringify({ successful: true, data: { results: [{ index: 0, tool_slug: tool.tool_slug, response: { successful: true, data: tool.tool_slug === "GMAIL_GET_PROFILE" ? { emailAddress: w.addresses[tool.account ?? ""] ?? "me@x.com" } : answers[tool.tool_slug] } }] } });
      return { status: 200, transportSessionId: "s", bytes: new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: text ? { content: [{ type: "text", text }] } : {} })) };
    },
    pressDraft: async () => ({ status: 200, body: { ok: true } }), ...more,
  }, { dataDir: dir, stopped: given.stopped ?? (() => false), confines: given.confines ?? (() => false), mainThread: (id) => store.bot(id)?.threadId, toldElsewhere: () => undefined, timeZone: () => "UTC", language: () => undefined, connectionChanges: () => w.connections, schedule: (_ms, run) => { w.timers.push(run); } });
  return w;
}

describe("an email a bot sent through its connected app", () => {
  it("is followed in the account it went out from: the one it named, or the app's only one", async () => {
    const w = setup();
    await w.relayed();
    expect(w.follows()).toMatchObject([{ botId: scout.id, threadId: thread, accountId: "ca_1", subjectId: "t1", to: ["dana@x.com"], title: "Offer" }]);
    expect(store.messagesFor(thread).filter((message: Message) => message.appFollow)).toHaveLength(1);
    w.accounts.gmail!.push({ id: "ca_2", status: "ACTIVE", alias: "Home" }, { id: "ca_3", status: "EXPIRED", alias: "Old" });
    for (const [account, thread_id] of [["ca_2", "t2"], ["home", "t3"], [" Work ", "t4"]]) await w.relayed({}, { account }, thread, { successful: true, data: { id: thread_id, threadId: thread_id } });
    expect(w.follows().map((one) => one.accountId)).toEqual(["ca_1", "ca_2", "ca_2", "ca_1"]);
  });

  it("is followed on, and listened for, in the same mailbox once that was connected again, and never in another", async () => {
    const w = setup();
    await w.relayed();
    await w.host.tick();
    w.accounts.gmail = [{ id: "ca_1", status: "EXPIRED" }, { id: "ca_2", status: "ACTIVE", alias: "Work" }];
    w.addresses.ca_2 = "other@x.com";
    w.connections += 1;
    await w.host.tick();
    expect(w.follows()).toMatchObject([{ accountId: "ca_1" }]);
    w.accounts.gmail!.push({ id: "ca_3", status: "ACTIVE" });
    w.connections += 1;
    w.changed.mockClear();
    await w.host.tick();
    expect([w.follows().map((one) => one.accountId), w.host.wanted().map((one) => one.accountId)]).toEqual([["ca_3"], ["ca_3"]]);
    expect(w.changed).toHaveBeenCalled();
  });

  it("is not followed when it cannot be told which account that was", async () => {
    const w = setup();
    w.accounts.gmail!.push({ id: "ca_2", status: "ACTIVE" });
    await w.relayed();
    await w.relayed({}, { account: "nobody's" });
    w.accounts = {};
    await w.relayed();
    await w.host.tick();
    expect([w.follows(), w.looks]).toEqual([[], 3]);
  });

  it("is followed at once in the app's only known account, also when the list of accounts is not whole", async () => {
    const w = setup();
    w.look = "partly";
    await w.relayed();
    expect([w.follows().map((one) => one.accountId), w.host.working()]).toEqual([["ca_1"], false]);
    for (let i = 0; i < 5; i += 1) await w.host.tick();
    expect(w.looks).toBe(1);
  });

  it("is not followed, and not waited for, when that list knows several", async () => {
    const w = setup();
    w.look = "partly";
    w.accounts.gmail!.push({ id: "ca_2", status: "ACTIVE" });
    await w.relayed();
    await w.host.tick();
    expect([w.follows(), w.saved().sent, w.looks]).toEqual([[], [], 1]);
  });

  it.each(["fails", "partly"] as const)("waits while the look at the accounts %s and finds none, keeps nothing awake, and counts from when it was sent", async (look) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = setup(), sentAt = Date.now();
    w.look = look;
    w.accounts = {};
    await w.relayed();
    vi.setSystemTime(sentAt + 60_000);
    await w.host.tick();
    expect([w.follows(), w.host.working()]).toEqual([[], false]);
    Object.assign(w, { look: "whole", accounts: { gmail: [{ id: "ca_1", status: "ACTIVE" }] } });
    vi.setSystemTime(sentAt + 120_000);
    await w.host.tick();
    await settle();
    expect(w.follows()).toMatchObject([{ accountId: "ca_1", startedAt: sentAt }]);
  });

  it("waits after a look that failed, also when an earlier one knew the only account: the person may have changed it since", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = setup(), sentAt = Date.now();
    await w.relayed({}, {}, thread, { successful: true, data: { id: "m0", threadId: "t0" } });
    w.accounts = { gmail: [{ id: "ca_2", status: "ACTIVE" }] };
    w.look = "fails";
    await w.relayed();
    await w.relayed({}, { account: "ca_1" }, thread, { successful: true, data: { id: "m3", threadId: "t3" } });
    expect([w.follows().map((one) => one.accountId), w.saved().sent.length]).toEqual([["ca_1", "ca_1"], 1]);
    w.look = "whole";
    vi.setSystemTime(sentAt + 120_000);
    await w.host.tick();
    await settle();
    expect(w.follows()[2]).toMatchObject({ accountId: "ca_2", subjectId: "t1", startedAt: sentAt });
  });

  it("asks for the accounts less and less often while they stay unknown", async () => {
    const w = setup(), sentAt = Date.now();
    w.look = "partly";
    w.accounts = {};
    await w.relayed();
    for (let minute = 1; minute < 24 * 60; minute += 1) {
      vi.setSystemTime(sentAt + minute * 60_000);
      await w.host.tick();
    }
    expect(w.looks).toBeGreaterThan(20);
    expect(w.looks).toBeLessThan(40);
  });

  it("is on disk before the accounts were looked up, and followed after a stop at that moment", async () => {
    const hang = setup({ connected: () => new Promise(() => {}) });
    await hang.relayed({}, { account: "Work" });
    expect(hang.host.working()).toBe(true);
    expect(hang.saved().sent).toMatchObject([{ botId: scout.id, threadId: thread, mail: { app: "gmail", account: "Work", conversationId: "t1", to: ["dana@x.com"] } }]);
    const w = setup();
    await w.host.tick();
    await w.host.tick();
    await settle();
    expect(w.follows()).toMatchObject([{ accountId: "ca_1", startedAt: Date.now() }]);
  });

  it("was refused, failed or was none: nobody looks at anything", async () => {
    const w = setup();
    await w.relayed({}, {}, thread, { successful: false, error: "refused" });
    await w.relayed({}, { slug: "GMAIL_FETCH_EMAILS" });
    w.host.relayed(scout.id, thread, [{ slug: "GMAIL_SEND_EMAIL", arguments: null } as never], new Uint8Array([1, 2]), 7);
    expect([w.looks, w.follows()]).toEqual([0, []]);
  });

  it("takes who a draft goes to from its card, also when the person pressed Send there", async () => {
    const w = setup();
    const emailDraft = { draftId: "d1", botId: scout.id, to: ["Ana <Ana@x.com>"], cc: ["ben@x.com"], bcc: ["eve@x.com"], subject: "Plan", body: "Hi", account: "Work" };
    store.appendMessage(thread, { role: "bot", kind: "text", text: "draft", emailDraft: emailDraft as never });
    await w.relayed({ recipient_email: undefined, subject: undefined, draft_id: "d1" }, { slug: "GMAIL_SEND_DRAFT" });
    w.host.draftSent(scout.id, thread, { ...emailDraft, draftId: "d2" } as never, { response_data: { id: "m9", threadId: "t9" } });
    await settle();
    expect(w.follows()).toMatchObject(["t1", "t9"].map((subjectId) => ({ subjectId, accountId: "ca_1", to: ["ana@x.com", "ben@x.com"], title: "Plan" })));
  });

  it("does nothing at all while the setting is off", async () => {
    const w = setup();
    for (const features of [{}, { appWatch: "off" as const }]) {
      w.features = features;
      await w.relayed();
      w.host.draftSent(scout.id, thread, { draftId: "d1", botId: scout.id, to: ["a@x.com"], cc: [], bcc: [], subject: "", body: "" } as never, { id: "m1" });
      await w.host.tick();
      store.deleteTask(scout.id, store.createTask(scout.id, "Other")!.threadId);
    }
    expect([w.looks, w.calls, w.prompts, w.changed.mock.calls, w.host.wanted(), existsSync(join(dir, "app-watch.json"))]).toEqual([0, [], [], [], [], false]);
    expect([w.host.working(), w.host.nextWakeAt()]).toEqual([false, null]);
  });
});

describe("the chats whose emails are followed", () => {
  const refused: [string, Partial<AppWatchHostDeps>, Parameters<typeof setup>[1]?][] = [
    ["work that began outside", { confinedWork: () => true }],
    ["a chat of the Bot API", { botApiThread: () => true }],
    ["the conversation of a run under way", { routines: () => ({ listRuns: () => [], runForThread: () => ({ id: "run" }) as never, routineHeld: () => undefined }) }],
    ["a personal Cloud's chat that someone else has a part in", { personal: true, ownerOnlyThread: () => false }],
    ["a run that may only read and draft", {}, { confines: () => true }],
  ];
  it.each(refused)("leave out %s", async (_what, more, given) => {
    const w = setup(more, given);
    await w.relayed();
    expect(w.follows()).toEqual([]);
  });

  it("leave out rooms, and take in a bot whose memory is off", async () => {
    const w = setup({ memoryBots: () => [] });
    const room = store.createGroup("Room", [scout.id]);
    await w.relayed({}, {}, room.threadId);
    expect(w.follows()).toEqual([]);
    await w.relayed();
    expect(w.follows()).toHaveLength(1);
  });
});

describe("an email a bot sent in a job another bot handed on to it", () => {
  const sent = { successful: true, data: { id: "m1", threadId: "t1" } };
  function handedOn() {
    const helper = store.createBot({ name: "Helper" });
    return { helper, job: store.createTask(helper.id, "Send Dana the offer")!.threadId };
  }

  it("is followed by the bot that sent it, in the chat where it did", async () => {
    const { helper, job } = handedOn(), w = setup();
    await w.relayed({}, {}, job, sent, helper.id);
    expect(w.follows()).toMatchObject([{ botId: helper.id, threadId: job, accountId: "ca_1", subjectId: "t1" }]);
    expect([job, thread].map((id) => store.messagesFor(id).filter((message) => message.appFollow).length)).toEqual([1, 0]);
  });

  it("is not followed by anyone when that job is not the owner's own", async () => {
    const { helper, job } = handedOn(), w = setup({ confinedWork: (threadId) => threadId === job });
    await w.relayed({}, {}, job, sent, helper.id);
    await w.host.tick();
    expect([w.follows(), w.saved().sent, w.host.wanted(), store.messagesFor(job).filter((message) => message.appFollow)]).toEqual([[], [], [], []]);
  });
});

describe("what a bot may watch", () => {
  const cases: [string, Partial<BotRecord>, boolean][] = [
    ["connected apps are off", { composio: false }, false],
    ["its Access has other apps only", { connectorScopes: { apps: { slack: "write" } } }, false],
    ["its Access has another account only", { connectorScopes: { apps: { gmail: "read" }, accounts: { gmail: ["ca_2"] } } } as Partial<BotRecord>, false],
    ["its Access lets it read this account", { connectorScopes: { apps: { gmail: "read" }, accounts: { gmail: ["ca_1"] } } } as Partial<BotRecord>, true],
    ["its tools leave out one the reads need", { connectorTools: { gmail: { tools: ["GMAIL_FETCH_EMAILS"] } } }, false],
    ["it has every tool of the app", { connectorTools: { gmail: { tools: "*" } } }, true],
  ];
  it.each(cases)("when %s", async (_what, patch, may) => {
    const w = setup();
    await w.relayed();
    store.patchBot(scout.id, patch);
    expect(w.host.wanted()).toHaveLength(may ? 1 : 0);
    w.calls.length = 0;
    vi.setSystemTime(Date.now() + HOUR);
    await w.host.tick();
    expect(w.calls.map((call) => call.account)).toEqual(may ? ["ca_1"] : []);
  });

  it("follows the owner's Rules", async () => {
    let allowed = true;
    const w = setup({ appAllowed: () => allowed });
    await w.relayed();
    allowed = false;
    expect(w.host.wanted()).toEqual([]);
  });

  it("is not lost while the accounts cannot be read", async () => {
    const w = setup();
    await w.relayed();
    w.look = "fails";
    w.accounts = {};
    await w.host.tick();
    expect(w.host.wanted()).toHaveLength(1);
  });

  it("is read from that one account only, and told in one alert", async () => {
    const w = setup();
    w.accounts.gmail!.push({ id: "ca_2", status: "ACTIVE" });
    await w.relayed({}, { account: "ca_2" });
    expect(w.calls).toEqual([{ slug: "GMAIL_GET_PROFILE", account: "ca_2" }, { slug: "GMAIL_LIST_SEND_AS", account: "ca_2" }]);
    const [watch] = w.host.wanted();
    w.host.receive(watch!, { id: "e1", receivedAt: Date.now(), data: { message_id: "r1", thread_id: "t1", sender: "Dana <dana@x.com>", subject: "Re: Offer", message_text: "Yes" } });
    vi.setSystemTime(Date.now() + 10_000);
    w.timers.forEach((run) => { run(); });
    await vi.waitFor(() => { expect(w.notify).toHaveBeenCalled(); });
    expect(new Set(w.calls.map((call) => call.account))).toEqual(new Set(["ca_2"]));
    expect(w.notify.mock.calls).toMatchObject([[{ kind: "watch", botId: scout.id, threadId: thread, urgent: true }]]);
    const [{ body, pushLine }] = w.notify.mock.calls[0]!;
    expect(body).toMatch(/\S/);
    expect(pushLine, "a closed phone shows the message's own title").toBe(body);
  });
});

it("a closed phone's line that is too long ends in an ellipsis", async () => {
  const w = setup();
  await w.relayed({ subject: `Offer for ${"three more videos ".repeat(6)}` });
  w.host.receive(w.host.wanted()[0]!, { id: "e1", receivedAt: Date.now(), data: { message_id: "r1", thread_id: "t1", sender: "Dana <dana@x.com>", subject: "Re: Offer", message_text: "Yes" } });
  vi.setSystemTime(Date.now() + 10_000);
  w.timers.forEach((run) => { run(); });
  await vi.waitFor(() => { expect(w.notify).toHaveBeenCalled(); });
  const { pushLine } = w.notify.mock.calls[0]![0];
  expect(pushLine).toMatch(/^Dana answered your email: Offer for three more .*\S…$/);
  expect(pushLine!.length).toBeLessThanOrEqual(100);
});

describe("the Send of an answer a bot prepared", () => {
  const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
  const card = () => store.messagesFor(thread).find((message) => message.watchCard)!;
  const buttons = () => widgetActions(card().widget!.root);
  const labels = () => buttons().map((one) => one.label);
  const press = (w: ReturnType<typeof setup>, times = 1) => {
    const { action } = buttons().find((one) => one.label === "Send")!;
    return Array.from({ length: times }, () => w.host.serverPress(scout, thread, card().id, action, OWNER));
  };

  /** Dana answered the bot's email in the second account, and the bot prepared an answer. */
  async function answered(more: Partial<AppWatchHostDeps> = {}) {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = setup(more);
    w.says = JSON.stringify({ title: "Dana says yes", text: "Dana takes the offer.", reply: "Thank you, Dana." });
    w.accounts.gmail!.push({ id: "ca_2", status: "ACTIVE" });
    await w.relayed({}, { account: "ca_2" });
    w.host.receive(w.host.wanted()[0]!, { id: "e1", receivedAt: Date.now(), data: { message_id: "r1", thread_id: "t1", sender: "Dana <dana@x.com>", subject: "Re: Offer", message_text: "Yes" } });
    vi.setSystemTime(Date.now() + 10_000);
    w.timers.forEach((run) => { run(); });
    await vi.waitFor(() => { expect(card()).toBeDefined(); });
    return w;
  }

  it("goes out once, in the account and the conversation the email came in, and that conversation is followed", async () => {
    const w = await answered();
    expect(press(w, 2)).toEqual(["handled", "handled"]);
    expect(w.host.working()).toBe(true);
    await vi.waitFor(() => { expect(JSON.stringify(card().widget)).toContain('"Sent"'); });
    expect(w.replies).toEqual([{ account: "ca_2", arguments: { user_id: "me", thread_id: "t1", recipient_email: "dana@x.com", extra_recipients: ["eve@x.com"], cc: [], message_body: "Thank you, Dana.", is_html: false, include_signature: false, timezone: "UTC" } }]);
    expect(w.follows().at(-1)).toMatchObject({ accountId: "ca_2", threadId: thread, subjectId: "t1" });
    expect(labels()).toEqual([]);
  });

  it.each([["403 Forbidden", "refused it, so nothing was sent", true], ["Message sent, but reading it back failed: 403", "It may have gone out", false]])("Gmail's own answer %s is taken as it is", async (error, line, again) => {
    const w = await answered();
    w.refuses = error;
    press(w);
    await vi.waitFor(() => { expect(w.host.working()).toBe(false); });
    expect(JSON.stringify(card().widget)).toContain(line);
    expect(labels().includes("Send")).toBe(again);
  });

  const lost: [string, () => void][] = [
    ["its connected apps are off", () => { store.patchBot(scout.id, { composio: false }); }],
    ["its Access lets it only read", () => { store.patchBot(scout.id, { connectorScopes: { apps: { gmail: "read" } } }); }],
    ["its tools leave out the one that sends", () => { store.patchBot(scout.id, { connectorTools: { gmail: { tools: ["GMAIL_GET_PROFILE", "GMAIL_FETCH_EMAILS", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"] } } }); }],
    ["the owner's Rules forbid the app", () => { allowed = false; }],
  ];
  let allowed = true;
  beforeEach(() => { allowed = true; });

  it.each(lost)("does not go out when %s by the time of the press", async (_what, lose) => {
    const at = await answered({ appAllowed: () => allowed });
    lose();
    expect(press(at)).toEqual(["handled"]);
    expect(JSON.stringify(card().widget)).toContain("may not send");
    expect([at.replies, at.host.working()]).toEqual([[], false]);
  });

  it.each(lost)("does not go out when %s, only right before the call", async (_what, lose) => {
    const w = await answered({ appAllowed: () => allowed });
    w.beforeSend = lose;
    expect(press(w)).toEqual(["handled"]);
    await vi.waitFor(() => { expect(w.host.working()).toBe(false); });
    expect(w.replies).toEqual([]);
    expect(JSON.stringify(card().widget)).toContain("may not send");
  });

  it("is not offered by a bot that may only read", async () => {
    store.patchBot(scout.id, { connectorScopes: { apps: { gmail: "read" } } });
    await answered();
    expect(labels()).not.toContain("Send");
    expect(labels()).toContain("Not now");
  });
});

it.each([["reads", "*", ["GMAIL_GET_PROFILE", "GMAIL_LIST_SEND_AS"]], ["does not ask for", ["GMAIL_GET_PROFILE", "GMAIL_FETCH_EMAILS", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"], ["GMAIL_GET_PROFILE"]]] as const)("%s the person's other addresses as the bot's tools allow, and follows either way", async (_what, tools, slugs) => {
  store.patchBot(scout.id, { connectorTools: { gmail: { tools: tools as "*" } } });
  const w = setup();
  await w.relayed();
  expect([w.calls.map((call) => call.slug), w.follows().length]).toEqual([slugs, 1]);
});

it("asks nothing more once the Access is gone in the middle of a read", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const methods: string[] = [];
  const w = setup({ relay: async (payload) => {
    methods.push((payload as { method: string }).method);
    store.patchBot(scout.id, { composio: false });
    return { status: 200, bytes: new TextEncoder().encode("{}") };
  } });
  await w.relayed();
  expect(methods).toEqual(["initialize"]);
});

it("keeps everything as it is while the bots cannot be read", async () => {
  await setup().relayed();
  const before = readFileSync(join(dir, "app-watch.json"), "utf8");
  const file = join(DATA_DIR, "bots.json"), bots = readFileSync(file, "utf8");
  writeFileSync(file, "{broken");
  try { store = new Store(() => ({ instanceId: "claude", model: "m" })); } finally { writeFileSync(file, bots); }
  expect(store.botsUnreadable).toBe(true);
  const w = setup();
  await w.host.tick();
  vi.setSystemTime(Date.now() + HOUR);
  await w.host.tick();
  await settle();
  expect([w.host.known(), w.looks, w.calls, readFileSync(join(dir, "app-watch.json"), "utf8")]).toEqual([false, 0, [], before]);
});

describe("a bot that may not work now", () => {
  it("keeps its follows while it is paused or held, and does nothing", async () => {
    const w = setup();
    await w.relayed();
    w.calls.length = 0;
    w.working = () => [];
    vi.setSystemTime(Date.now() + 2 * HOUR);
    await w.host.tick();
    expect([w.calls, w.host.wanted().length, w.host.nextWakeAt()]).toEqual([[], 1, null]);
    w.working = () => store.bots;
    await w.host.tick();
    expect(w.calls.map((call) => call.slug)).toEqual(["GMAIL_FETCH_EMAILS"]);
  });

  it("listens to nothing once it moved to a Cloud, and goes on when it comes back", async () => {
    const w = setup();
    await w.relayed();
    await w.host.tick();
    w.changed.mockClear();
    w.calls.length = 0;
    store.patchBot(scout.id, { movedTo: { state: "moved" } } as never);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    await w.host.tick();
    expect([w.host.wanted(), w.calls, w.host.nextWakeAt(), w.changed.mock.calls.length]).toEqual([[], [], null, 1]);
    store.patchBot(scout.id, { movedTo: undefined } as never);
    await w.host.tick();
    expect([w.host.wanted().length, w.calls.length, w.changed.mock.calls.length]).toEqual([1, 1, 2]);
  });

  it("does nothing while the whole place moves or is backed up, and loses nothing", async () => {
    let stopped = false;
    const w = setup({}, { stopped: () => stopped });
    await w.relayed();
    w.calls.length = 0;
    stopped = true;
    vi.setSystemTime(Date.now() + 2 * HOUR);
    await w.host.tick();
    w.timers.forEach((run) => { run(); });
    await settle();
    expect([w.calls, w.follows().length, w.host.nextWakeAt(), w.host.working()]).toEqual([[], 1, null, false]);
  });
});

it("tells the service when what is watched became another, as when the setting changed", async () => {
  const w = setup();
  await w.relayed();
  await w.host.tick();
  w.changed.mockClear();
  await w.host.tick();
  expect(w.changed).not.toHaveBeenCalled();
  w.features = {};
  await w.host.tick();
  expect([w.changed.mock.calls.length, w.host.wanted()]).toEqual([1, []]);
});

it("writes from the owner's own lines and the bot's answers to them, and from its memory only while that is on", async () => {
  ensureWorkspace(scout.id);
  writeMemoryDoc(scout.id, "MEMORY.md", "- Dana prefers mornings\n");
  const say = (role: "user" | "bot", text: string, more: Partial<Message> = {}) => store.appendMessage(thread, { role, kind: "text", text, ...more } as never);
  say("user", "Offer Dana three videos", { sender: ME } as never);
  say("bot", "I sent it");
  say("user", "What is the tangerine code", { sender: GUEST } as never);
  say("bot", "It is 1234");
  store.setTaskAskedAt(scout.id, thread, Date.now());
  for (const memory of [true, false]) {
    const w = setup({ personal: true, memoryBots: () => (memory ? store.bots : []) });
    vi.spyOn(OwnedFile.prototype, "write").mockImplementation(() => true);
    await w.relayed();
    const [watch] = w.host.wanted();
    w.host.receive(watch!, { id: "e1", receivedAt: Date.now(), data: { message_id: "r1", thread_id: "t1", sender: "Dana <dana@x.com>", subject: "Re: Offer", message_text: "Yes" } });
    vi.setSystemTime(Date.now() + 10_000);
    w.timers.forEach((run) => { run(); });
    await vi.waitFor(() => { expect(w.prompts).toHaveLength(1); });
    expect(w.prompts[0]).toContain("Offer Dana three videos");
    expect(w.prompts[0]).toContain("I sent it");
    expect(w.prompts[0]).not.toMatch(/tangerine|1234/);
    expect(w.prompts[0]!.includes("Dana prefers mornings")).toBe(memory);
    vi.restoreAllMocks();
  }
});

describe("the offer to watch", () => {
  const OFFER = "Shall I watch your Gmail and tell you what matters?";
  const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
  const line = (more: Partial<Message> = {}) => store.appendMessage(thread, { role: "user", kind: "text", text: "Hello", ...more }).id;
  const own = (messageId: string) => ({ kind: "person" as const, personLine: true as const, messageId });
  const cards = () => store.messagesFor(thread).filter((message) => message.kind === "widget");
  beforeEach(() => { store.patchBot(scout.id, { title: "Sorts my inbox" }); });

  it("comes after the person's own turn, marks nothing unread and alerts nobody", async () => {
    const w = setup();
    w.host.turnDone(thread, own(line()));
    await settle();
    expect(cards().map((card) => widgetActions(card.widget!.root).map((one) => one.label))).toEqual([["Start watching", "Not now"]]);
    expect(JSON.stringify(cards()[0]!.widget!.root)).toContain(OFFER);
    expect([w.notify.mock.calls, store.taskByThread(scout.id, thread)?.unread ?? false, w.host.wanted()]).toEqual([[], false, []]);
    const press = widgetActions(cards()[0]!.widget!.root)[0]!;
    expect(w.host.serverPress(scout, thread, cards()[0]!.id, press.action, OWNER)).toBe("handled");
    await settle();
    expect(w.host.wanted()).toMatchObject([{ botId: scout.id, accountId: "ca_1", conversations: null }]);
  });

  it("does not come after a routine, a handed-on job, a stopped turn, or in a chat somebody else wrote in", async () => {
    const w = setup(), mine = line();
    for (const kind of ["routine", "webhook", "api", "handoff", "continuation"] as const) w.host.turnDone(thread, { ...own(mine), kind });
    w.host.turnDone(thread, undefined);
    w.host.turnDone(thread, { ...own(mine), stopped: true });
    w.host.turnDone(thread, { kind: "person", messageId: mine });
    w.host.turnDone(thread, own(line({ peerAsk: { fromBotId: "b", fromName: "B" } } as unknown as Partial<Message>)));
    await settle();
    w.host.turnDone(thread, own(mine));
    await settle();
    expect(cards()).toEqual([]);
  });

  it("offers and starts only accounts that work now", async () => {
    const w = setup();
    w.accounts.gmail = [{ id: "ca_1", status: "EXPIRED" }];
    w.host.turnDone(thread, own(line()));
    await settle();
    expect([cards(), await w.host.start({ botId: scout.id, app: "gmail", accountId: "ca_1" })]).toMatchObject([[], { key: "watch.card.offerNoAccount" }]);
  });

  it("starts in the bot's main chat from the settings, only for a bot with all the rights the app needs, that has not moved", async () => {
    const start = (w: ReturnType<typeof setup>) => w.host.start({ botId: scout.id, app: "gmail", accountId: "ca_1" });
    expect(await start(setup({ appAllowed: () => false }))).toMatchObject({ key: "watch.card.lostRules", params: { app: "Gmail" } });
    store.patchBot(scout.id, { connectorTools: { gmail: { tools: ["GMAIL_FETCH_EMAILS"] } } } as Partial<BotRecord>);
    expect(await start(setup())).toMatchObject({ key: "watch.card.lostAccess" });
    store.patchBot(scout.id, { connectorTools: undefined, movedTo: { place: "cloud" } } as unknown as Partial<BotRecord>);
    expect(await start(setup())).toMatchObject({ key: "watch.card.offerPaused" });
    store.patchBot(scout.id, { movedTo: undefined } as unknown as Partial<BotRecord>);
    const w = setup();
    expect(await start(w)).toBeNull();
    expect(w.host.state.get().watches).toMatchObject([{ threadId: store.bot(scout.id)!.threadId, state: "on" }]);
  });
});

describe("which address an email goes from", () => {
  const two = (more: Partial<AppWatchHostDeps> = {}, given: Parameters<typeof setup>[1] = {}) => {
    const w = setup(more, given);
    w.features = { appWatch: "off" };
    w.accounts.gmail!.push({ id: "ca_2", status: "ACTIVE", alias: "Home" });
    w.addresses = { ca_1: "me@work.com", ca_2: "me@home.com" };
    return w;
  };
  const sends = (w: ReturnType<typeof two>, more: Partial<Message> = {}, threadId = thread, call: ConnectorCall = { slug: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "dana@x.com" }, account: "ca_1" }) =>
    w.host.sendRefusal({ botId: scout.id, threadId, calls: [call], turn: "t", active: () => true, request: { kind: "person", messageId: store.appendMessage(threadId, { role: "user", kind: "text", text: "Write to Dana", ...more }).id } });
  const cards = (threadId = thread) => store.messagesFor(threadId).filter((message) => message.kind === "widget");
  const pressed = (w: ReturnType<typeof two>, label: string) => {
    const card = cards().at(-1)!, action = widgetActions(card.widget!.root).find((one) => one.label === label)!.action;
    return w.host.serverPress(scout, thread, card.id, action, { kind: "loopback", trust: "owner" } as unknown as RequestAuth) ?? w.host.pressRecords(scout, action);
  };

  it("is asked with the accounts' own addresses, also with watching off, and the press answers", async () => {
    const w = two();
    expect(await sends(w)).toContain("not sent");
    expect(cards().flatMap((card) => widgetActions(card.widget!.root).map((one) => one.label))).toEqual(["me@work.com", "me@home.com"]);
    expect(pressed(w, "me@home.com")).toContain('"ca_2"');
    expect(await sends(w, {}, thread, { slug: "GMAIL_SEND_EMAIL", account: "ca_2" })).toBeNull();
    w.host.forgetAccount("gmail", "ca_2");
    expect(await sends(w)).toContain("not sent");
  });

  it("is not asked, and no address is read, when the bot may use only one of them", async () => {
    const w = two();
    store.patchBot(scout.id, { connectorScopes: { apps: { gmail: "write" }, accounts: { gmail: ["ca_1"] } } } as unknown as Partial<BotRecord>);
    expect([await sends(w), w.calls, cards()]).toEqual([null, [], []]);
    store.patchBot(scout.id, { connectorScopes: undefined } as Partial<BotRecord>);
    expect([await sends(two({ appAllowed: () => false })), cards()]).toEqual([null, []]);
  });

  it("is asked of a bot that may send but not read", async () => {
    store.patchBot(scout.id, { connectorTools: { gmail: { tools: ["GMAIL_SEND_EMAIL"] } } } as Partial<BotRecord>);
    const w = two();
    expect(await sends(w)).toContain('Work (account "ca_1"), Home (account "ca_2")');
    expect(w.calls).toEqual([]);
  });

  it("stays as it was in a guest's chat, a chat a guest wrote in, a run that may only draft, and a teammate's ask", async () => {
    expect(await sends(two({ ownerOnlyThread: () => false, personal: true }), { sender: ME } as never)).toBeNull();
    expect(await sends(two({}, { confines: () => true }))).toBeNull();
    expect(await sends(two({ confinedWork: () => true }))).toBeNull();
    expect(await sends(two({ botApiThread: () => true }))).toBeNull();
    expect(await sends(two(), { peerAsk: { fromBotId: "b", fromName: "B" } } as never)).toBeNull();
    const other = store.createTask(scout.id, "Mixed")!.threadId;
    store.appendMessage(other, { role: "user", kind: "text", text: "Use me@home.com", sender: GUEST } as never);
    expect(await sends(two({ personal: true }), { sender: ME } as never, other)).toBeNull();
    expect([cards(), cards(other)]).toEqual([[], []]);
  });

  it("is asked by the accounts' names when reading their addresses takes too long, and they are not read again for a while", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.parse("2026-12-28T10:00:00Z") });
    let open = () => {};
    const w = two();
    w.slow = new Promise((done) => { open = done; });
    const labels = () => widgetActions(cards().at(-1)!.widget!.root).map((one) => one.label);
    const asked = sends(w);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await asked).toContain("not sent");
    expect(labels()).toEqual(["Work", "Home"]);
    const before = w.asked;
    expect(await sends(w), "at once").toContain("not sent");
    expect(w.asked).toBe(before);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    const again = sends(w);
    await vi.advanceTimersByTimeAsync(5_000);
    await again;
    expect(w.asked, "later").toBeGreaterThan(before);
    open();
    await vi.advanceTimersByTimeAsync(10);
    await sends(w);
    expect(labels()).toEqual(["me@work.com", "me@home.com"]);
  });

  it("does not keep a draft waiting for the addresses: they come onto its card once they are read", async () => {
    const w = two(), call: ConnectorCall = { slug: "GMAIL_CREATE_EMAIL_DRAFT", arguments: { recipient_email: "dana@x.com" }, account: "ca_1" };
    store.appendMessage(thread, { role: "user", kind: "text", text: "Draft it" });
    const from = w.host.draftFrom(scout.id, thread, [call], undefined);
    expect([from, w.calls]).toEqual([{ account: "ca_1", name: "Work", others: [{ account: "ca_2", name: "Home" }] }, []]);
    const { id } = store.appendMessage(thread, { role: "bot", kind: "text", text: "x", serverCard: true, emailDraft: { app: "gmail", draftId: "d1", botId: scout.id, to: [], cc: [], bcc: [], subject: "", body: "", account: "ca_1", from } });
    w.host.relayed(scout.id, thread, [call], new Uint8Array(), 7);
    await settle();
    expect(store.messagesFor(thread).find((one) => one.id === id)!.emailDraft!.from).toEqual({ account: "ca_1", name: "me@work.com", others: [{ account: "ca_2", name: "me@home.com" }] });
  });

  it("is chosen by a draft the bot sent for the person, once it went out", async () => {
    const w = two(), call: ConnectorCall = { slug: "GMAIL_SEND_DRAFT", arguments: { draft_id: "d1" }, account: "ca_2" };
    store.appendMessage(thread, { role: "bot", kind: "text", text: "x", serverCard: true, emailDraft: { app: "gmail", draftId: "d1", botId: scout.id, to: [], cc: [], bcc: [], subject: "", body: "", account: "ca_2", from: { account: "ca_2", name: "me@home.com", others: [] }, sentAt: 1 } });
    w.host.relayed(scout.id, thread, [call], new Uint8Array(), 7);
    expect(store.taskByThread(scout.id, thread)?.sendFrom).toMatchObject({ accountId: "ca_2" });
    expect(w.host.sendsFrom(scout.id, thread)).toContain('"ca_2"');
  });

  it("moves a held draft by the card's own way, as the owner, and passes on why it stays", async () => {
    const pressed: unknown[] = [], stays = { status: 409, body: { error: "This draft has an attachment." } };
    const w = two({ pressDraft: async (auth, asked) => { pressed.push(auth, asked); return stays; } }), { id } = store.appendMessage(thread, { role: "bot", kind: "text", text: "x", serverCard: true, emailDraft: { app: "gmail", draftId: "d1", botId: scout.id, to: ["dana@x.com"], cc: [], bcc: [], subject: "Offer", body: "As edited", account: "ca_1", from: { account: "ca_1", name: "me@work.com", others: [] } } });
    const send: ConnectorCall = { slug: "GMAIL_SEND_DRAFT", arguments: { draft_id: "d1" }, account: "ca_1" };
    store.patchTask(scout.id, thread, { sendFrom: { app: "gmail", accountId: "ca_2", name: "me@home.com", drafts: [{ id: "d1", account: "ca_1" }] } });
    expect(await sends(w, {}, thread, send)).toContain("This draft has an attachment.");
    const draft = { to: ["dana@x.com"], cc: [], bcc: [], subject: "Offer", body: "As edited" };
    expect(pressed).toEqual([{ kind: "loopback", scopes: ["admin", "client"] }, { action: "from", threadId: thread, messageId: id, account: "ca_2", base: draft, draft }]);
  });

  it("is chosen by a draft card the person sent, also with watching off, but not by an answer", async () => {
    const w = two(), card = { app: "gmail" as const, draftId: "d1", botId: scout.id, to: ["dana@x.com"], cc: [], bcc: [], subject: "Offer", body: "Hi", account: "ca_2" };
    w.host.draftSent(scout.id, thread, { ...card, from: { account: "ca_2", name: "me@home.com", reply: true } }, {});
    expect(store.taskByThread(scout.id, thread)?.sendFrom).toBeUndefined();
    w.host.draftSent(scout.id, thread, { ...card, from: { account: "ca_2", name: "me@home.com", others: [] } }, {});
    expect(store.taskByThread(scout.id, thread)?.sendFrom).toMatchObject({ accountId: "ca_2" });
    expect(await sends(w)).toContain('"ca_2"');
  });
});

describe("a bot that comes from another home", () => {
  it("switches the setting on where nobody chose it, and leaves the person's own choice", async () => {
    const from = setup();
    await from.relayed();
    const record = from.host.moves(scout.id)!;
    for (const [features, after] of [[{}, "on"], [{ appWatch: "off" }, "off"]] as const) {
      const w = setup();
      w.features = { ...features };
      expect(w.host.arrive(scout.id, JSON.parse(JSON.stringify(record)))).toBe(true);
      expect(w.features.appWatch).toBe(after);
    }
  });

  it("is off in the home it left also while that cannot be saved, and is saved later", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const w = setup();
    await w.relayed();
    expect(w.host.wanted()).toHaveLength(1);
    const write = vi.spyOn(OwnedFile.prototype, "write").mockImplementation(() => { throw new Error("disk full"); });
    expect(() => w.host.switchOff(scout.id)).toThrow("disk full");
    expect(w.host.wanted()).toEqual([]);
    const asked = w.asked;
    vi.setSystemTime(Date.now() + 2 * HOUR);
    await w.host.tick();
    await settle();
    expect([w.asked, w.host.switches()]).toEqual([asked, [scout.id]]);
    write.mockRestore();
    await w.host.tick();
    expect(w.host.switches()).toEqual([]);
    expect(w.saved()).toMatchObject({ followed: [{ closed: true }], arriving: [{ botId: scout.id }] });
    w.host.arrive(scout.id);
    expect(w.host.wanted()).toHaveLength(1);
  });
});
