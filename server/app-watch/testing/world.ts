// A person's bots, chats, mailboxes and AI, for tests of the engine: the clock, the timers, the reads and the AI are
// fakes, and everything else is the real thing on a folder of its own.
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "vitest";

import { OwnedFile, renameWithRetry } from "../../atomic.ts";
import { prepareWidgetPress } from "../../chat-widgets.ts";
import { createConnectedReads, type EmailHeader, type ReplyHeaders } from "../../connected-reads.ts";
import type { RequestAuth } from "../../request-auth.ts";
import type { SideJobTextOptions } from "../../side-jobs.ts";
import type { BotRecord, Message, TaskRecord } from "../../store.ts";
import type { AppWatchDeps } from "../context.ts";
import { createAppWatch } from "../engine.ts";
import type { WatchData } from "../state.ts";
import type { AppReads, SentMail } from "../types.ts";
import { watchWords } from "../card.ts";
import { widgetActions } from "../../../shared/widget.ts";

const realWrite = OwnedFile.prototype.write;
/** The folders of the worlds whose disk is full. */
const full = new Set<string>();
/** The real write on a full disk: writing the bytes fails, on every system and for root too (a folder's mode stops neither
 * Windows nor root). */
function writeToFullDisk(file: OwnedFile, text: string): boolean {
  const bytes = vi.spyOn(fs, "writeFileSync").mockImplementation(() => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); });
  syncBuiltinESMExports();
  try {
    return realWrite.call(file, text);
  } finally {
    bytes.mockRestore();
    syncBuiltinESMExports();
  }
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
export const ME = "me@x.com";
export const OWNER = { kind: "loopback", trust: "owner" } as unknown as RequestAuth;
export const GUEST = { kind: "session", scopes: ["bots"], session: { id: "guest" } } as unknown as RequestAuth;

export interface Mail { id: string; threadId: string; at: number; from: string; subject: string; body: string; headers: { name: string; value: string }[]; folder: "inbox" | "sent" | "drafts" | "archive"; people?: Partial<ReplyHeaders> }
type Verdict = "now" | "roundup" | "nothing" | { verdict: "now"; due: string };
type Kind = "decide" | "write" | "quiet";

/** Berlin's clock in December 2026; the 28th is a Monday. */
export const at = (local: string) => Date.parse(`${local.includes("T") ? local : `2026-12-28T${local}`}:00+01:00`);
const labels = ({ folder }: Mail) => (folder === "drafts" ? ["DRAFT"] : folder === "archive" ? [] : [folder.toUpperCase()]);
const kindOf = (prompt: string): Kind => (prompt.includes('{"decisions"') ? "decide" : prompt.includes('{"followUps"') ? "quiet" : "write");
/** The titles a decide prompt lists, in its order. */
export const askedAbout = (prompt: string) => [...prompt.matchAll(/^Item \d+\nFrom: .*\nTitle: (.*)$/gm)].map((match) => match[1]!);

export function world(options: { start?: string; zone?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "app-watch-engine-"));
  // A test with two worlds has one clock.
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"], now: at(options.start ?? "10:00") });
  // Without the real one's wait for the disk, which took most of the time of every test here.
  vi.spyOn(OwnedFile.prototype, "write").mockImplementation(function (this: OwnedFile, text) {
    if (full.has(dirname(this.path))) return writeToFullDisk(this, text);
    writeFileSync(`${this.path}.tmp`, text);
    renameWithRetry(`${this.path}.tmp`, this.path);
    this.loaded(text);
    return true;
  });
  let count = 0;
  let timers: { due: number; run: () => Promise<void> }[] = [];
  const bots: BotRecord[] = [];
  const chats = new Map<string, Message[]>();
  const mailboxes = new Map<string, Mail[]>();
  const path = (threadId: string) => chats.get(threadId) ?? [];
  const append = (threadId: string, message: Partial<Message>): Message => {
    const full = { id: `m${++count}`, at: Date.now(), role: "bot", kind: "text", ...message } as Message;
    chats.set(threadId, [...path(threadId), full]);
    return full;
  };
  const task = (botId: string, threadId: string) => bots.find((one) => one.id === botId)?.tasks?.find((one) => one.threadId === threadId);

  const w = {
    dir, bots, zone: options.zone ?? "Europe/Berlin", on: true, /** The person chose the setting here, whatever it is. */ chose: true,
    paused: new Set<string>(), forbidden: new Set<string>(), noAccess: new Set<string>(), /** Apps the place's rules forbid. */ ruledOut: new Set<string>(), mute: new Set<string>(),
    /** The account behind a name a bot used; null: that cannot be looked up now. */
    accounts: new Map<string, string | null>(),
    /** The connected accounts by app; `whole`: false while some may be missing. A throw: the list cannot be read. */
    connected: { gmail: [{ id: "ca_1" }] } as Record<string, { id: string; name?: string }[]>,
    whole: true,
    onList: (): void | Promise<void> => {},
    /** The addresses of accounts that are not `ME`. */
    addresses: new Map<string, string>(),
    /** What the inbox check did with an email, by its id. */
    elsewhere: (_itemId: string): "settled" | "held" | undefined => undefined,
    /** Reads that fail now, by name. */
    down: new Set<string>(),
    /** Accounts whose sign-in ran out. */
    gone: new Set<string>(),
    reads: [] as string[],
    calls: [] as { botId: string; account: string; kind: Kind; prompt: string }[],
    alerts: [] as { bot: string; threadId: string; title: string; urgent: boolean }[],
    order: [] as string[],
    /** How often the service was told that what is watched changed. */
    changes: 0,
    changed: (): void => {},
    wrote: (): void => {},
    loseTimers: false,
    /** The answers that went out. */
    sends: [] as { botId: string; accountId: string; slug: string; args: Record<string, unknown> }[],
    /** Runs before a Send goes out, and right after it went out: a throw there is a lost answer. */
    beforeSend: (): void | Promise<void> => {},
    onSend: (): void | Promise<void> => {},
    /** Bots that lack this tool. */
    lacks: new Map<string, string>(),
    /** The mailbox does not show yet what a Send sent. */
    lag: false,
    /** Other addresses the person sends from. */
    aliases: [] as string[],
    /** How many messages of a conversation come at once, and whether it is too large for the service to give at all. */
    threadPage: Infinity,
    large: false,
    /** Every page of a list says that there is more. */
    crowded: false,
    verdict: (_title: string): Verdict => "now",
    /** What the AI answers; undefined: the usual. A throw is a failed call. */
    answer: (_kind: Kind, _prompt: string, _botId: string): string | undefined => undefined,
    /** Runs in the middle of a call, or of a read. */
    during: (_kind: Kind): void => {},
    onCall: (_kind: Kind, _botId: string): void | Promise<void> => {},
    onRead: (_name: string): void | Promise<void> => {},
    engine: undefined as unknown as ReturnType<typeof createAppWatch>,
    store: undefined as unknown as AppWatchDeps["store"],

    time: (local: string) => { vi.setSystemTime(at(local)); },
    saved: (): WatchData => JSON.parse(readFileSync(join(dir, "app-watch.json"), "utf8")),
    count: (kind: Kind, botId?: string) => w.calls.filter((call) => call.kind === kind && (!botId || call.botId === botId)).length,
    prompt: (kind: Kind) => w.calls.findLast((call) => call.kind === kind)?.prompt ?? "",

    bot(id: string, account = "claude", ...more: string[]) {
      bots.push({ id, name: id[0]!.toUpperCase() + id.slice(1), color: "blue", modelSelection: { instanceId: account, model: "m" }, tasks: [] } as unknown as BotRecord);
      for (const threadId of [`${id}-main`, ...more]) bots.at(-1)!.tasks!.push({ threadId, title: threadId } as TaskRecord);
    },
    /** A bot that watches the whole account from its main chat. */
    watcher(id = "mailer", accountId = "ca_1", app = "gmail", more: { rules?: string[]; startedAt?: number; address?: undefined } = {}) {
      if (!bots.some((one) => one.id === id)) w.bot(id);
      const state = w.engine.state;
      state.set({ ...state.get(), watches: [...state.get().watches, { id: `w-${id}-${accountId}`, botId: id, threadId: `${id}-main`, app, accountId, address: w.addresses.get(accountId) ?? ME, state: "on", rules: [], startedAt: Date.now(), ...more }] });
    },
    say: (threadId: string, text: string, role: "user" | "bot" = "user") => append(threadId, { role, text }),
    remove(botId: string) {
      bots.splice(bots.findIndex((one) => one.id === botId), 1);
      w.engine.forgetBot(botId);
    },
    removeChat(botId: string, threadId: string) {
      const owner = bots.find((one) => one.id === botId)!;
      owner.tasks = owner.tasks!.filter((one) => one.threadId !== threadId);
      chats.delete(threadId);
      w.engine.forgetThread(threadId);
    },

    /** A mail in the mailbox, which nobody was told of yet. */
    mail(subject: string, more: Partial<Mail> = {}, accountId = "ca_1"): Mail {
      const id = more.id ?? `mail-${++count}`;
      const mail: Mail = { id, threadId: `t-${id}`, at: Date.now(), from: "Dana <dana@x.com>", subject, body: `Body of ${subject}`, headers: [{ name: "Subject", value: subject }], folder: "inbox", ...more };
      mailboxes.set(accountId, [...(mailboxes.get(accountId) ?? []), mail]);
      return mail;
    },
    /** The sign-in of this account ran out. */
    expire(accountId: string, app = "gmail") {
      w.connected[app] = (w.connected[app] ?? []).filter((one) => one.id !== accountId);
      w.gone.add(accountId);
    },
    /** The person connected its mailbox again, which is another account to the service. */
    reconnect(from: string, to: string, app = "gmail") {
      w.connected[app] = [...w.connected[app] ?? [], { id: to }];
      mailboxes.set(to, mailboxes.get(from) ?? []);
    },
    delete(mail: Mail, accountId = "ca_1") {
      mailboxes.set(accountId, mailboxes.get(accountId)!.filter((one) => one.id !== mail.id));
    },
    /** The service's event about it. `bare`: one that was cut, without its headers. */
    event(mail: Mail, { accountId = "ca_1", bare = false, eventId = `e-${mail.id}` } = {}) {
      w.engine.receive({ botId: "any", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", accountId, config: {}, conversations: null }, {
        id: eventId, receivedAt: Date.now(),
        data: { message_id: mail.id, thread_id: mail.threadId, sender: mail.from, subject: mail.subject, message_text: mail.body.slice(0, 200), message_timestamp: new Date(mail.at).toISOString(), ...(bare ? {} : { label_ids: labels(mail), payload: { headers: mail.headers } }) },
      });
    },
    arrive(subject: string, more: Partial<Mail> = {}, accountId = "ca_1") {
      const mail = w.mail(subject, more, accountId);
      w.event(mail, { accountId });
      return mail;
    },
    /** The bot sends an email: it is in the mailbox, and the engine hears of it. */
    async send(botId: string, threadId: string, conversationId: string | undefined, more: Partial<SentMail> & { accountId?: string; body?: string } = {}) {
      const { accountId = "ca_1", body = "", ...mail } = more;
      const sent = { app: "gmail" as const, account: accountId, to: ["dana@x.com"], subject: "Offer", ...(conversationId ? { conversationId } : {}), ...mail };
      const { id: messageId } = w.mail(sent.subject, { threadId: conversationId ?? "unknown", from: ME, folder: "sent", body }, accountId);
      w.engine.sent(botId, threadId, [{ messageId, ...sent }]);
      await w.settle();
    },
    /** The person presses Don't on the chat's quiet line. */
    unfollow(threadId: string) {
      const line = path(threadId).find((message) => message.appFollow && !message.appFollow.closed);
      if (line) w.engine.stopFollowing(threadId, line.appFollow!.id);
    },
    /** The person writes in a conversation from the mail app itself. */
    writes: (threadId: string, accountId = "ca_1") => w.mail("Re: mine", { threadId, from: ME, folder: "sent" }, accountId),

    /** Presses a button of the newest card that has it, as the messages route does. `rev`: the card as another client still shows it. */
    press(threadId: string, label: string, { auth = OWNER, rev, sendId }: { auth?: RequestAuth; rev?: number; sendId?: string } = {}): { got: "handled" | "refused" | "changed" | "turn"; records?: string | null } {
      const buttons = (message: Message) => widgetActions(message.widget!.root).filter((one) => one.label === label);
      const message = w.cards(threadId).findLast((one) => buttons(one).length > 0);
      if (!message) throw new Error(`no ${label} in ${threadId}`);
      return w.pressRef(threadId, message.id, buttons(message)[0]!.ref, { auth, rev: rev ?? message.widget!.rev, sendId });
    },
    pressRef(threadId: string, messageId: string, ref: string, { auth = OWNER, rev, sendId }: { auth?: RequestAuth; rev?: number; sendId?: string } = {}): { got: "handled" | "refused" | "changed" | "turn"; records?: string | null } {
      const press = prepareWidgetPress(deps.store, threadId, { messageId, ref, ...(rev === undefined ? {} : { rev }) }, sendId);
      if (!press.ok) return { got: "changed" };
      const bot = bots.find((one) => one.tasks!.some((each) => each.threadId === threadId))!;
      const got = w.engine.serverPress(bot, threadId, messageId, press.action, auth);
      return got ? { got } : { got: "turn", records: w.engine.pressRecords(bot, press.action) };
    },
    /** A turn of the person's own with the bot is over. */
    async turn(botId: string, threadId = `${botId}-main`) {
      w.engine.turnDone(botId, threadId);
      await w.settle();
    },
    /** The labels of the newest card's buttons. */
    buttons: (threadId: string) => widgetActions(w.cards(threadId).at(-1)!.widget!.root).map((one) => one.label),

    /** Until everything that does not hang is done: the fakes answer at once. */
    settle: async () => { for (let i = 0; i < 4; i += 1) await new Promise((done) => { setImmediate(done); }); },
    /** Lets time pass with the engine's own timers only. */
    async pass(ms: number) {
      const end = Date.now() + ms;
      for (;;) {
        const next = timers.filter((one) => one.due <= end).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        timers = timers.filter((one) => one !== next);
        if (next.due > Date.now()) vi.setSystemTime(next.due);
        void next.run();
        await w.settle();
      }
      vi.setSystemTime(Math.max(end, Date.now()));
    },
    seconds: (n: number) => w.pass(n * SECOND),
    /** The server's tick once a minute, up to and at `local`; more than an hour before that, every ten minutes on the clock. */
    async until(local: string) {
      const end = at(local);
      while (Date.now() < end) {
        const left = end - Date.now(), ten = 10 * MINUTE;
        await w.pass(left > 60 * MINUTE ? ten - (Date.now() % ten) : Math.min(MINUTE, left));
        void w.engine.tick();
        await w.settle();
      }
    },
    /** What the person reads in a chat that they did not write. */
    said: (threadId: string) => path(threadId).filter((message) => message.role === "bot").map((message) =>
      (message.kind === "widget" ? watchWords(message.widget!.root) : message.kind === "activity" ? message.tool!.name : message.text!)),
    path,
    allSaid: () => [...chats.keys()].flatMap((threadId) => w.said(threadId)),
    cards: (threadId: string) => path(threadId).filter((message) => message.kind === "widget"),
    small: (threadId: string) => JSON.stringify(w.cards(threadId).at(-1)?.widget?.root ?? null),

    restart() {
      timers = [];
      w.engine = createAppWatch(deps);
    },
    unwritable: () => { full.add(dir); },
    writable: () => { full.delete(dir); },
    end() {
      w.writable();
      rmSync(dir, { recursive: true, force: true });
      vi.useRealTimers();
      vi.restoreAllMocks();
    },
  };

  const header = (mail: Mail): EmailHeader => ({ id: mail.id, threadId: mail.threadId, at: mail.at, from: mail.from, subject: mail.subject, preview: mail.body.slice(0, 200) });
  /** Gmail's own answers about a conversation, for the real reads. */
  function gmail(box: Mail[], slug: string, args: Record<string, unknown>): Record<string, unknown> {
    const full = (mail: Mail) => ({ messageId: mail.id, threadId: mail.threadId, messageTimestamp: new Date(mail.at).toISOString(), sender: mail.from, subject: mail.subject, preview: { body: mail.body.slice(0, 200) }, labelIds: labels(mail), payload: { headers: mail.headers } });
    const from = Number(args.page_token ?? 0);
    const page = (all: Mail[], size: number, show: (mail: Mail) => unknown) => ({ successful: true, data: { messages: all.slice(from, from + size).map(show), ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}) } });
    if (slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") return { successful: true, data: full(box.find((mail) => mail.id === args.message_id)!) };
    if (slug === "GMAIL_FETCH_EMAILS") return page(box.filter((mail) => mail.folder !== "drafts" && mail.at >= Number(/after:(\d+)/.exec(String(args.query))![1]) * SECOND).sort((a, b) => b.at - a.at), Number(args.max_results), ({ id, threadId }) => ({ messageId: id, threadId }));
    if (w.large) return { successful: true, data_preview: {} };
    const thread = box.filter((mail) => mail.threadId === args.thread_id);
    if (!w.down.has("older mail")) return page(thread, w.threadPage, full);
    return from ? { successful: false, error: "503" } : { successful: true, data: { messages: thread.map(full), nextPageToken: "1" } };
  }
  function readsOf(accountId: string): AppReads {
    const box = () => mailboxes.get(accountId) ?? [];
    const session = createConnectedReads({ relay: async (payload) => {
      const { id, params } = payload as { id?: string; params?: { arguments?: { tools: { tool_slug: string; arguments: Record<string, unknown> }[] } } }, tool = params?.arguments?.tools[0];
      const text = tool && JSON.stringify({ successful: true, data: { results: [{ tool_slug: tool.tool_slug, response: gmail(box(), tool.tool_slug, tool.arguments) }] } });
      return { status: 200, bytes: new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id, result: text ? { content: [{ type: "text", text }] } : {} })) };
    } }).session("b", { gmail: accountId });
    const read = async <T>(name: string, answer: () => T | Promise<T>): Promise<T> => {
      w.reads.push(`${accountId} ${name}`);
      await w.onRead(name);
      if (w.down.has(name) || w.down.has(accountId) || w.gone.has(accountId)) throw new Error(`${name} is down`);
      return answer();
    };
    const listed = (folder: Mail["folder"], since: number, limit: number, until = Infinity) => {
      const found = box().filter((mail) => mail.folder === folder && mail.at >= since && mail.at <= until).sort((a, b) => b.at - a.at);
      return { emails: found.slice(0, limit).map(header), more: w.crowded || found.length > limit };
    };
    const whole = (id: string) => {
      const mail = box().find((one) => one.id === id);
      return mail ? { body: mail.body, headers: mail.headers, ...(mail.folder === "sent" ? { sent: true as const } : {}) } : null;
    };
    return {
      address: () => read("address", () => w.addresses.get(accountId) ?? ME),
      sendAs: () => read("aliases", () => w.aliases),
      gmailMail: (id: string) => read("mail", () => whole(id)),
      outlookMail: (id: string) => read("mail", () => whole(id)),
      gmailThread: (threadId: string, since: number) => read("thread", () => session.gmailThread(threadId, since)),
      replyHeaders: (id: string) => read("headers", () => {
        const mail = box().find((one) => one.id === id);
        return mail ? { from: mail.from, to: [ME], cc: [], subject: mail.subject, ...mail.people } : null;
      }),
      emails: (since: number, limit: number, until?: number) => read(`list since ${new Date(since).toISOString()}`, () => { if (w.down.has("list")) throw new Error("list is down"); return listed("inbox", since, limit, until); }),
      outlookFolder: (folder: "inbox" | "sentitems", since: number, limit: number, until?: number) => read(folder, () => listed(folder === "inbox" ? "inbox" : "sent", since, limit, until)),
    } as Partial<AppReads> as AppReads;
  }

  function usual(kind: Kind, prompt: string): string {
    if (kind === "decide") {
      return JSON.stringify({ decisions: askedAbout(prompt).map((title, i) => { const verdict = w.verdict(title); return { item: i + 1, ...(typeof verdict === "string" ? { verdict } : verdict) }; }) });
    }
    if (kind === "quiet") return JSON.stringify({ followUps: [...prompt.matchAll(/^Title: (.*)$/gm)].map((match, i) => ({ item: i + 1, text: `Any news on ${match[1]}?` })) });
    const title = /^Title: (.*)$/m.exec(prompt)![1]!;
    return JSON.stringify({ title: `About ${title}`, text: `What ${title} means.`, reply: `Thanks for ${title}.` });
  }

  const deps: AppWatchDeps = {
    store: {
      bots,
      taskByThread: (botId: string, threadId: string) => task(botId, threadId),
      groupByThread: () => null,
      messagesFor: path,
      appendMessage: (threadId: string, message: Partial<Message>) => { w.order.push("message"); return append(threadId, message); },
      patchMessage: (threadId: string, messageId: string, patch: Partial<Message>) => {
        const old = path(threadId).find((one) => one.id === messageId);
        if (!old) return null;
        const next = { ...old, ...patch };
        chats.set(threadId, path(threadId).map((one) => (one === old ? next : one)));
        return next;
      },
      patchTask: (botId: string, threadId: string, patch: Partial<TaskRecord>) => Object.assign(task(botId, threadId)!, patch),
    } as unknown as AppWatchDeps["store"],
    dataDir: dir,
    on: () => w.on,
    turnOn: () => { if (!w.chose) w.on = true; },
    paused: (botId) => w.paused.has(botId),
    mayFollow: (_botId, threadId) => !w.forbidden.has(threadId),
    mayUse: (botId, _app, _accountId, tool) => !w.noAccess.has(botId) && !(tool !== undefined && w.lacks.get(botId) === tool),
    appAllowed: (app) => !w.ruledOut.has(app),
    accountId: (_botId, _app, named) => {
      const id = named && w.accounts.get(named);
      return id === null ? undefined : id || (named ?? null);
    },
    async connected(app) {
      await w.onList();
      return { accounts: w.connected[app] ?? [], whole: w.whole };
    },
    mainThread: (bot) => bot.tasks?.[0]?.threadId,
    toldElsewhere: ({ itemId }) => w.elsewhere(itemId),
    reads: (_botId, _app, accountId) => readsOf(accountId),
    async send(botId, _app, accountId, { slug, arguments: args }, dispatch) {
      await w.beforeSend();
      dispatch();
      const { thread_id: threadId, message_body: body } = args as { thread_id: string; message_body: string };
      w.sends.push({ botId, accountId, slug, args: args as Record<string, unknown> });
      const id = w.lag ? "not-shown-yet" : w.mail("Re: sent", { threadId, from: ME, folder: "sent", body }, accountId).id;
      await w.onSend();
      return { id, threadId };
    },
    writer: (botId) => (w.mute.has(botId) ? null : { via: "engine", generateText: async (prompt: string, given: SideJobTextOptions = {}) => {
      given.started?.();
      given.signal?.throwIfAborted();
      const kind = kindOf(prompt);
      w.calls.push({ botId, account: bots.find((one) => one.id === botId)!.modelSelection.instanceId, kind, prompt });
      await w.onCall(kind, botId);
      const answer = w.answer(kind, prompt, botId) ?? usual(kind, prompt);
      w.during(kind);
      return answer;
    } }),
    chat: (_botId, threadId) => path(threadId).filter((message) => message.kind === "text").map((message) => ({ who: message.role === "user" ? "person" as const : "bot" as const, text: message.text! })),
    memory: (botId) => `Memory of ${botId}`,
    notify: (bot, threadId, title, urgent) => { w.order.push(`alert after ${w.engine.state.get().items.length} left`); w.alerts.push({ bot: bot.id, threadId, title, urgent }); },
    wrote: () => { w.wrote(); },
    watchesChanged: () => { w.changes += 1; w.changed(); },
    timeZone: () => w.zone,
    language: () => undefined,
    schedule: (ms, run) => { if (!w.loseTimers) timers.push({ due: Date.now() + ms, run }); },
  };
  w.store = deps.store;
  w.engine = createAppWatch(deps);
  return w;
}
export type World = ReturnType<typeof world>;
