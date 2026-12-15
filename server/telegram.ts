import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import type { TelegramIssue, TelegramStatus } from "../shared/telegram.ts";
import { telegramApi, telegramChunks, TelegramError, telegramToken, type TelegramUpdate } from "./telegram-api.ts";
import type { TelegramAccount, telegramStore } from "./telegram-store.ts";

const message = z.object({
  chat: z.object({ type: z.literal("private"), id: z.number().int().positive() }),
  from: z.object({ id: z.number().int().positive(), is_bot: z.literal(false), username: z.string().optional() }),
  text: z.string().max(4096).optional(),
  photo: z.array(z.object({ file_id: z.string().min(1) })).optional(),
  caption: z.string().max(4096).optional(),
  date: z.number().int(),
});
const help = "Send text or a photo to chat with MausBot. Use /new for a fresh conversation, /status to check progress or /help for these commands. Manage access in Apps → Messaging.";
const pairingMs = 10 * 60_000;
const wait = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve();
  const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
  const timer = setTimeout(finish, ms);
  timer.unref();
  signal.addEventListener("abort", finish, { once: true });
});

type Pair = {
  token: string; username: string; nonce: string; expiresAt: number; attempts: number; offset: number;
  candidate?: { chatId: number; account: string; code: string };
};
type Session = {
  abort: AbortController; api: ReturnType<typeof telegramApi>; state: TelegramAccount | Pair;
  unsettled?: string; settleTimer?: NodeJS.Timeout;
  issue?: TelegramIssue; flushing?: boolean; again?: boolean; starting?: string; retry?: NodeJS.Timeout;
};

export interface TelegramChat {
  available(): boolean;
  bot(): string | undefined;
  thread(botId: string, threadId?: string): string | undefined;
  submit(botId: string, threadId: string, id: string, text: string, photo?: Buffer): Promise<void>;
  result(botId: string, threadId: string, id: string, pending: readonly { id: string }[]): { state: "joined" | "working" | "unsettled" | "waiting" | "ended"; text?: string };
}

export function createTelegram(chat: TelegramChat, disk: ReturnType<typeof telegramStore>, request = fetch) {
  let active: Session | undefined, connecting: AbortController | undefined;
  let problem: TelegramIssue | undefined;
  const live = (s: Session) => active === s && !s.abort.signal.aborted && chat.available();
  function stop() {
    connecting?.abort();
    connecting = undefined;
    active?.abort.abort();
    clearTimeout(active?.retry);
    clearTimeout(active?.settleTimer);
    active = undefined;
  }
  function status(): TelegramStatus {
    if (!chat.available()) return { state: "unavailable" };
    if (!active) return { state: "off", issue: problem };
    const { state, issue } = active;
    if ("nonce" in state) return {
      state: "pairing", username: state.username, issue, expiresAt: state.expiresAt,
      startUrl: "https://t.me/" + state.username + "?start=" + state.nonce,
    };
    return { state: "connected", username: state.username, account: state.account, issue, botId: state.botId, threadId: state.threadId, working: state.pending.length > 0 };
  }
  function save(s: Session) {
    if (!live(s) || !("chatId" in s.state)) return;
    try { disk.save(s.state); }
    catch { stop(); problem = "storage"; throw new TelegramError("storage"); }
  }
  const issueOf = (error: unknown) => error instanceof TelegramError ? error.issue : "network";
  async function flush(s: Session) {
    if (!live(s) || !("chatId" in s.state) || s.retry || s.issue === "token" || s.issue === "conflict" || s.issue === "blocked") return;
    if (s.flushing) { s.again = true; return; }
    s.flushing = true;
    const state = s.state;
    try {
      while (live(s) && state.pending.length && state.threadId) {
        const item = state.pending[0]!;
        if (s.starting === item.id) return;
        const result = chat.result(state.botId, state.threadId, item.id, state.pending);
        if (result.state === "unsettled") {
          if (s.unsettled !== item.id) {
            s.unsettled = item.id;
            s.settleTimer = setTimeout(() => { s.settleTimer = undefined; void flush(s); }, 8_000);
            s.settleTimer.unref();
          }
          if (s.settleTimer) return;
        }
        clearTimeout(s.settleTimer);
        s.unsettled = undefined;
        if (result.state === "working") return;
        if (result.state === "waiting") {
          if (!item.notified) {
            await s.api.send(state.chatId, "MausBot needs your input. Open the Telegram conversation in OpenMausBot to continue.");
            item.notified = true;
            save(s);
          }
          return;
        }
        const parts = result.state === "joined" ? [] : telegramChunks(result.text?.trim() || "No answer was available. Check the conversation in OpenMausBot.");
        for (let i = item.sent ?? 0; i < parts.length && live(s); i++) {
          await s.api.send(state.chatId, parts[i]!);
          item.sent = i + 1;
          save(s);
        }
        state.pending.shift();
        if (s.issue === "delivery") s.issue = undefined;
        save(s);
      }
    } catch (error) {
      if (!live(s)) return;
      s.issue = issueOf(error) === "network" ? "delivery" : issueOf(error);
      if (s.issue === "token" || s.issue === "blocked" || s.issue === "conflict") return;
      const delay = error instanceof TelegramError && error.retryMs || 30_000;
      s.retry = setTimeout(() => { s.retry = undefined; void flush(s); }, delay);
      s.retry.unref();
    } finally {
      s.flushing = false;
      if (s.again) { s.again = false; void flush(s); }
    }
  }

  async function receive(s: Session, update: TelegramUpdate) {
    const state = s.state;
    if (!live(s) || update.update_id < state.offset) return;
    const parsed = message.safeParse(update.message);
    state.offset = update.update_id + 1;
    if ("chatId" in state) state.lastUpdate = Date.now();
    if (!parsed.success || parsed.data.chat.id !== parsed.data.from.id) return;
    const { from, text, date, photo, caption } = parsed.data;
    if ("nonce" in state) {
      if (text !== "/start " + state.nonce || state.expiresAt <= Date.now()) return;
      if (state.candidate && state.candidate.chatId !== from.id) return;
      const code = state.candidate?.code ?? String(randomInt(100000, 1000000));
      state.candidate = { chatId: from.id, account: from.username ? "@" + from.username : String(from.id), code };
      await s.api.send(from.id, "Your OpenMausBot pairing code is " + code + ". Enter it in Apps → Messaging. Never share this code.");
      return;
    }
    if (from.id !== state.chatId || date < state.since) return;
    if (s.issue === "blocked") { s.issue = undefined; void flush(s); }
    const fileId = photo?.at(-1)?.file_id;
    const input = text?.trim() || (fileId && caption?.trim()) || "";
    if (!input && !fileId) return s.api.send(from.id, "Please send text or a photo. Use OpenMausBot to share other files.");
    if (/^\/(?:start|help)(?:\s|$)/i.test(input)) return s.api.send(from.id, help);
    if (input === "/status") return s.api.send(from.id, state.pending[0]?.notified
      ? "Open the Telegram conversation in OpenMausBot to continue." : state.pending.length ? "MausBot is working on your messages." : "MausBot is ready.");
    if (input === "/new") {
      if (state.pending.length) return s.api.send(from.id, "Let the current work finish before starting a new conversation.");
      delete state.threadId;
      save(s);
      return s.api.send(from.id, "Your next message will start a new conversation.");
    }
    if (input.startsWith("/")) return s.api.send(from.id, help);
    if (state.pending.length >= 8) return s.api.send(from.id, "Your queue is full. Please send this again when the current work finishes.");
    if (chat.bot() !== state.botId) throw new TelegramError("unavailable");
    let image: Buffer | undefined;
    if (fileId) {
      try { image = await s.api.photo(fileId); }
      catch {
        if (live(s)) await s.api.send(from.id, "Could not read this photo. Try a smaller image or use OpenMausBot.");
        return;
      }
      if (!live(s)) return;
    }
    const threadId = chat.thread(state.botId, state.threadId);
    if (!threadId) return s.api.send(from.id, "This conversation is unavailable. Use /new to start another.");
    state.threadId = threadId;
    const id = randomUUID();
    state.pending.push({ id });
    s.starting = id;
    save(s);
    void s.api.typing(from.id).catch(() => {});
    try {
      await chat.submit(state.botId, threadId, id, input, image);
    } catch {
      if (!live(s)) return;
      state.pending = state.pending.filter(item => item.id !== id);
      save(s);
      await s.api.send(from.id, "MausBot could not start this request. Check OpenMausBot and try again.");
    } finally {
      s.starting = undefined;
      void flush(s);
    }
  }

  async function listen(s: Session) {
    let failures = 0;
    while (live(s)) {
      try {
        // Telegram can choose a random, smaller update_id after a week without new updates.
        if ("chatId" in s.state && Date.now() - s.state.lastUpdate >= 6 * 86400_000) s.state.offset = 0;
        const updates = await s.api.poll(s.state.offset);
        if (s.issue === "network") s.issue = undefined;
        failures = 0;
        for (const update of updates) await receive(s, update);
        if (!updates.length) await wait(200, s.abort.signal);
      } catch (error) {
        if (!live(s)) break;
        s.issue = issueOf(error);
        if (s.issue === "token" || s.issue === "conflict" || s.issue === "unavailable") break;
        const delay = error instanceof TelegramError && error.retryMs || Math.min(60_000, 1000 * 2 ** Math.min(failures++, 6));
        await wait(delay, s.abort.signal);
      }
    }
  }

  function run(state: Session["state"]) {
    const abort = new AbortController();
    const s: Session = { state, abort, api: telegramApi(state.token, abort.signal, request) };
    active = s;
    problem = undefined;
    if ("nonce" in state) {
      const timer = setTimeout(() => { if (active === s && "nonce" in s.state) { stop(); problem = "expired"; } }, pairingMs);
      timer.unref();
      abort.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    }
    void listen(s);
    void flush(s);
  }
  function start() {
    if (active || !chat.available()) return;
    try { const saved = disk.load(); if (saved) run(saved); }
    catch { problem = "storage"; }
  }
  return {
    start, stop, status,
    scrub(text: string) {
      const state = active?.state;
      if (!state) return text;
      const clean = text.replaceAll(state.token, "[redacted]");
      return "nonce" in state ? clean.replaceAll(state.nonce, "[redacted]") : clean;
    },
    pending(threadId?: string) {
      const state = active?.state;
      return !!state && "chatId" in state && state.pending.length > 0 && (!threadId || state.threadId === threadId);
    },
    changed(threadId?: string) {
      const s = active;
      if (s && "chatId" in s.state && s.state.pending.length && (!threadId || s.state.threadId === threadId)) void flush(s);
    },
    async connect(value: string) {
      const parsed = telegramToken.safeParse(value);
      if (!parsed.success) throw new TelegramError("token");
      if (!chat.available() || !chat.bot() || active || connecting) throw new TelegramError("unavailable");
      const abort = new AbortController();
      connecting = abort;
      try {
        const username = await telegramApi(parsed.data, abort.signal, request).verify();
        if (connecting !== abort || !chat.available()) throw new TelegramError("unavailable");
        run({ token: parsed.data, username, nonce: randomBytes(24).toString("base64url"), expiresAt: Date.now() + pairingMs, attempts: 0, offset: 0 });
      } finally { if (connecting === abort) connecting = undefined; }
    },
    async pair(code: string) {
      const s = active, botId = chat.bot();
      if (!s || !live(s) || !botId || !("nonce" in s.state) || s.state.expiresAt <= Date.now()) throw new TelegramError("expired");
      const pair = s.state, candidate = pair.candidate;
      if (s.issue === "conflict" || s.issue === "token") throw new TelegramError(s.issue);
      if (!candidate || candidate.code !== code.trim()) {
        if (++pair.attempts >= 5) { stop(); problem = "expired"; throw new TelegramError("expired"); }
        throw new TelegramError("code");
      }
      s.state = { token: pair.token, username: pair.username, botId, chatId: candidate.chatId, account: candidate.account, since: Math.floor(Date.now() / 1000), lastUpdate: Date.now(), offset: pair.offset, pending: [] };
      save(s);
      await s.api.send(candidate.chatId, "Connected to MausBot. " + help).catch(() => { s.issue = "delivery"; });
    },
    async test() {
      const s = active;
      if (!s || !live(s) || !("chatId" in s.state)) throw new TelegramError("unavailable");
      if (s.issue === "conflict" || s.issue === "token") throw new TelegramError(s.issue);
      await s.api.send(s.state.chatId, "Your Telegram connection to MausBot is working.");
      if (s.issue === "delivery" || s.issue === "blocked") s.issue = undefined;
      void flush(s);
    },
    disconnect() {
      stop();
      try { disk.clear(); problem = undefined; }
      catch { problem = "storage"; throw new TelegramError("storage"); }
    },
  };
}
