// A person's bots, chats, mailboxes and AI, for tests of the engine: the clock, the timers, the reads and the AI are
// fakes, and everything else is the real thing on a folder of its own.
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";

import { OwnedFile } from "../../atomic.ts";
import type { EmailHeader } from "../../connected-reads.ts";
import type { SideJobTextOptions } from "../../side-jobs.ts";
import type { BotRecord, Message, TaskRecord } from "../../store.ts";
import type { AppWatchDeps } from "../context.ts";
import { createAppWatch } from "../engine.ts";
import type { WatchData } from "../state.ts";
import type { AppReads, SentMail } from "../types.ts";
import { watchWords } from "../card.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
export const ME = "me@x.com";

export interface Mail { id: string; threadId: string; at: number; from: string; subject: string; body: string; headers: { name: string; value: string }[]; folder: "inbox" | "sent" | "drafts" | "archive" }
type Verdict = "now" | "roundup" | "nothing" | { verdict: "now"; due: string };
type Kind = "decide" | "write" | "quiet";

/** Berlin's clock in December 2026; the 28th is a Monday. */
export const at = (local: string) => Date.parse(`${local.includes("T") ? local : `2026-12-28T${local}`}:00+01:00`);
const kindOf = (prompt: string): Kind => (prompt.includes('{"decisions"') ? "decide" : prompt.includes('{"followUps"') ? "quiet" : "write");
/** The titles a decide prompt lists, in its order. */
export const askedAbout = (prompt: string) => [...prompt.matchAll(/^Item \d+\nFrom: .*\nTitle: (.*)$/gm)].map((match) => match[1]!);

export function world(options: { start?: string; zone?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "app-watch-engine-"));
  vi.useFakeTimers({ toFake: ["Date"], now: at(options.start ?? "10:00") });
  // Without the real one's wait for the disk, which took most of the time of every test here.
  vi.spyOn(OwnedFile.prototype, "write").mockImplementation(function (this: OwnedFile, text) {
    writeFileSync(`${this.path}.tmp`, text);
    renameSync(`${this.path}.tmp`, this.path);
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
    dir, bots, zone: options.zone ?? "Europe/Berlin", on: true,
    paused: new Set<string>(), forbidden: new Set<string>(), noAccess: new Set<string>(), mute: new Set<string>(),
    /** The account behind a name a bot used; null: that cannot be looked up now. */
    accounts: new Map<string, string | null>(),
    /** Reads that fail now, by name. */
    down: new Set<string>(),
    reads: [] as string[],
    calls: [] as { botId: string; account: string; kind: Kind; prompt: string }[],
    alerts: [] as { bot: string; threadId: string; title: string; urgent: boolean }[],
    order: [] as string[],
    /** How often the service was told that what is watched changed. */
    changes: 0,
    changed: (): void => {},
    loseTimers: false,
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
    watcher(id = "mailer", accountId = "ca_1", app = "gmail", more: { rules?: string[]; startedAt?: number } = {}) {
      if (!bots.some((one) => one.id === id)) w.bot(id);
      const state = w.engine.state;
      state.set({ ...state.get(), watches: [...state.get().watches, { id: `w-${id}-${accountId}`, botId: id, threadId: `${id}-main`, app, accountId, state: "on", rules: [], startedAt: Date.now(), ...more }] });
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
    delete(mail: Mail, accountId = "ca_1") {
      mailboxes.set(accountId, mailboxes.get(accountId)!.filter((one) => one.id !== mail.id));
    },
    /** The service's event about it. `bare`: one that was cut, without its headers. */
    event(mail: Mail, { accountId = "ca_1", bare = false, eventId = `e-${mail.id}` } = {}) {
      w.engine.receive({ botId: "any", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", accountId, config: {}, conversations: null }, {
        id: eventId, receivedAt: Date.now(),
        data: { message_id: mail.id, thread_id: mail.threadId, sender: mail.from, subject: mail.subject, message_text: mail.body.slice(0, 200), message_timestamp: new Date(mail.at).toISOString(), ...(bare ? {} : { payload: { headers: mail.headers } }) },
      });
    },
    arrive(subject: string, more: Partial<Mail> = {}, accountId = "ca_1") {
      const mail = w.mail(subject, more, accountId);
      w.event(mail, { accountId });
      return mail;
    },
    /** The bot sends an email: it is in the mailbox, and the engine hears of it. */
    async send(botId: string, threadId: string, conversationId: string | undefined, more: Partial<SentMail> & { accountId?: string } = {}) {
      const { accountId = "ca_1", ...mail } = more;
      const sent = { app: "gmail" as const, account: accountId, to: ["dana@x.com"], subject: "Offer", ...(conversationId ? { conversationId } : {}), ...mail };
      const { id: messageId } = w.mail(sent.subject, { threadId: conversationId ?? "unknown", from: ME, folder: "sent" }, accountId);
      w.engine.sent(botId, threadId, [{ messageId, ...sent }]);
      await w.settle();
    },
    /** The person writes in a conversation from the mail app itself. */
    writes: (threadId: string, accountId = "ca_1") => w.mail("Re: mine", { threadId, from: ME, folder: "sent" }, accountId),

    /** Until everything that does not hang is done: the fakes answer at once. */
    settle: async () => { for (let i = 0; i < 3; i += 1) await new Promise((done) => { setImmediate(done); }); },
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
    unwritable: () => { chmodSync(dir, 0o500); },
    writable: () => { chmodSync(dir, 0o700); },
    end() {
      w.writable();
      rmSync(dir, { recursive: true, force: true });
      vi.useRealTimers();
      vi.restoreAllMocks();
    },
  };

  const header = (mail: Mail): EmailHeader => ({ id: mail.id, threadId: mail.threadId, at: mail.at, from: mail.from, subject: mail.subject, preview: mail.body.slice(0, 200) });
  function readsOf(accountId: string): AppReads {
    const box = () => mailboxes.get(accountId) ?? [];
    const read = async <T>(name: string, answer: () => T): Promise<T> => {
      w.reads.push(`${accountId} ${name}`);
      await w.onRead(name);
      if (w.down.has(name) || w.down.has(accountId)) throw new Error(`${name} is down`);
      return answer();
    };
    const listed = (folder: Mail["folder"], since: number, limit: number, until = Infinity) => {
      const found = box().filter((mail) => mail.folder === folder && mail.at >= since && mail.at <= until).sort((a, b) => b.at - a.at);
      return { emails: found.slice(0, limit).map(header), more: w.crowded || found.length > limit };
    };
    const whole = (id: string) => {
      const mail = box().find((one) => one.id === id);
      return mail ? { body: mail.body, headers: mail.headers } : null;
    };
    return {
      address: () => read("address", () => ME),
      gmailMail: (id: string) => read("mail", () => whole(id)),
      outlookMail: (id: string) => read("mail", () => whole(id)),
      gmailThread: (threadId: string) => read("thread", () => ({
        whole: true,
        messages: box().filter((mail) => mail.threadId === threadId).map((mail) => ({ ...header(mail), headers: mail.headers, ...(mail.folder === "drafts" ? { draft: true as const } : mail.folder === "sent" ? { sent: true as const } : {}) })),
      })),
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
      patchMessage: () => null,
      patchTask: (botId: string, threadId: string, patch: Partial<TaskRecord>) => Object.assign(task(botId, threadId)!, patch),
    } as unknown as AppWatchDeps["store"],
    dataDir: dir,
    on: () => w.on,
    paused: (botId) => w.paused.has(botId),
    mayFollow: (_botId, threadId) => !w.forbidden.has(threadId),
    mayUse: (botId) => !w.noAccess.has(botId),
    accountId: (_botId, _app, named) => {
      const id = named && w.accounts.get(named);
      if (id === null) throw new Error("cannot be looked up now");
      return id ?? named ?? null;
    },
    reads: (_botId, _app, accountId) => readsOf(accountId),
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
    wrote: () => {},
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
