import { telegramChunks, TelegramError, type telegramApi } from "./telegram-api.ts";
import { telegramFormat } from "./telegram-format.ts";
import { telegramPresentation } from "./telegram-presentation.ts";
import type { TelegramChat } from "./telegram.ts";
import type { TelegramMember, TelegramRoute } from "./telegram-store.ts";
import type { TelegramIssue } from "../shared/telegram.ts";

const RETRY_MS = 30_000;
const QUICK_RETRY_MS = 2_000;
// Telegram refuses a bot that sends more than about 30 messages a second to all its chats together.
const BETWEEN_CHATS_MS = 50;

type Delivery = {
  starting?: string;
  flushing?: boolean;
  again?: boolean;
  unsettled?: string;
  settleTimer?: NodeJS.Timeout;
  retry?: NodeJS.Timeout;
  waitsForLink?: boolean;
  neverSent?: number;
  quickRetryUsed?: boolean;
  issue?: TelegramIssue;
};

export function telegramDelivery(chat: TelegramChat, api: ReturnType<typeof telegramApi>, signal: AbortSignal,
  current: (route: TelegramRoute) => boolean, member: (person: string) => TelegramMember | undefined, save: () => void) {
  const lanes = new Map<TelegramRoute, Delivery>();
  const presentation = telegramPresentation(api);
  function lane(route: TelegramRoute) {
    let result = lanes.get(route);
    if (!result) { result = {}; lanes.set(route, result); }
    return result;
  }
  function remove(route: TelegramRoute) {
    presentation.stop(route);
    const item = lanes.get(route);
    clearTimeout(item?.retry);
    clearTimeout(item?.settleTimer);
    lanes.delete(route);
  }
  signal.addEventListener("abort", () => { for (const route of lanes.keys()) remove(route); }, { once: true });

  function retryDelay(s: Delivery, error: unknown) {
    if (!(error instanceof TelegramError)) return RETRY_MS;
    if (error.retryMs) return error.retryMs;
    const turn = [...lanes.values()].filter(other => other.retry).length * BETWEEN_CHATS_MS;
    if (error.noAnswer === "neverSent") {
      s.neverSent = (s.neverSent ?? 0) + 1;
      return Math.min(RETRY_MS, QUICK_RETRY_MS * 2 ** Math.min(s.neverSent - 1, 4)) + turn;
    }
    if (!error.noAnswer || s.quickRetryUsed) return RETRY_MS;
    s.quickRetryUsed = true;
    return QUICK_RETRY_MS + turn;
  }
  function retryIn(route: TelegramRoute, s: Delivery, delay: number) {
    clearTimeout(s.retry);
    s.retry = setTimeout(() => { s.retry = undefined; void flush(route); }, delay);
    s.retry.unref();
  }
  function linkBack() {
    let turn = 0;
    for (const [route, s] of lanes) if (s.retry && s.waitsForLink) retryIn(route, s, turn++ * BETWEEN_CHATS_MS);
  }

  async function flush(route: TelegramRoute) {
    if (!current(route) || !route.pending.length) { presentation.stop(route); return; }
    const s = lane(route);
    if (s.retry || s.issue === "blocked" || s.issue === "token") return;
    if (s.flushing) { s.again = true; return; }
    const { chatId, topic, threadId, botId } = route;
    const delivered = () => { s.neverSent = 0; s.quickRetryUsed = false; save(); };
    s.flushing = true;
    try {
      while (current(route) && route.pending.length && threadId) {
        const item = route.pending[0]!;
        const allowed = () => {
          const actor = member(item.person);
          return current(route) && route.pending[0] === item && actor && chat.allowed(actor, route);
        };
        if (!allowed()) { presentation.stop(route); route.pending.shift(); save(); continue; }
        if (s.starting === item.id) { presentation.show(route, item.id, allowed); return; }
        const result = chat.result(botId, threadId, item.id, route.pending);
        if (result.state === "unsettled") {
          presentation.stop(route);
          if (s.unsettled !== item.id) {
            s.unsettled = item.id;
            s.settleTimer = setTimeout(() => { s.settleTimer = undefined; void flush(route); }, 8_000);
            s.settleTimer.unref();
          }
          if (s.settleTimer) return;
        }
        clearTimeout(s.settleTimer);
        s.unsettled = undefined;
        if (result.state === "working") {
          const preview = result.delegated ? "MausBot is coordinating work." : result.preview;
          presentation.show(route, item.id, allowed, preview);
          return;
        }
        presentation.stop(route);
        if (result.state === "waiting") {
          if (!item.notified) {
            await api.send(chatId, "MausBot needs your input. Open the Telegram conversation in OpenMausBot to continue.", topic);
            item.notified = true;
            s.issue = undefined;
            delivered();
          }
          return;
        }
        const text = result.text?.trim();
        const parts = result.state === "joined" ? [] : telegramChunks(text || "No answer was available. Check the conversation in OpenMausBot.");
        if (text && parts.length && !item.sent && allowed() && await api.rich(chatId, text, topic)) {
          item.sent = parts.length;
          delivered();
        }
        for (let i = item.sent ?? 0; i < parts.length; i++) {
          if (!allowed()) return;
          const part = parts.length === 1 ? telegramFormat(parts[i]!) : { text: parts[i]!, entities: undefined };
          try {
            await api.send(chatId, part.text, topic, part.entities);
          } catch (error) {
            if (!part.entities || !(error instanceof TelegramError) || error.issue !== "delivery" || !allowed()) throw error;
            await api.send(chatId, parts[i]!, topic);
          }
          item.sent = i + 1;
          delivered();
        }
        if (item.voice && text && text.length <= 500 && chatId > 0 && allowed() && member(item.person)?.spoken) {
          try {
            const audio = await chat.voice.speak(text, signal);
            if (allowed() && member(item.person)?.spoken) await api.speak(chatId, audio);
          } catch {}
        }
        if (route.pending[0] === item) route.pending.shift();
        s.issue = undefined;
        save();
      }
    } catch (error) {
      presentation.stop(route);
      if (!current(route)) return;
      const issue = error instanceof TelegramError ? error.issue : "delivery";
      s.issue = issue === "network" ? "delivery" : issue;
      if (s.issue === "token" || s.issue === "blocked") return;
      s.waitsForLink = error instanceof TelegramError && error.noAnswer === "neverSent";
      retryIn(route, s, retryDelay(s, error));
    } finally {
      s.flushing = false;
      if (s.again) { s.again = false; void flush(route); }
    }
  }
  return { lane, remove, flush, linkBack };
}
