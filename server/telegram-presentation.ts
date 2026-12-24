import { randomInt } from "node:crypto";
import { telegramChunks, TelegramError, type telegramApi } from "./telegram-api.ts";
import { telegramFormat } from "./telegram-format.ts";
import type { TelegramRoute } from "./telegram-store.ts";

const REFRESH_MS = 3_800;
const DRAFT_RENEW_MS = 24_000;

type Presentation = {
  request: string;
  id: number;
  allowed: () => unknown;
  abort: AbortController;
  text?: string;
  sent?: string;
  renewed?: number;
  typingOnly?: boolean;
  timer?: NodeJS.Timeout;
};

/** Drafts are private and disposable; failure here cannot delay the real, durable reply. */
export function telegramPresentation(api: ReturnType<typeof telegramApi>) {
  const lanes = new Map<TelegramRoute, Presentation>();
  const typingOnly = new WeakSet<TelegramRoute>();
  function stop(route: TelegramRoute) {
    const lane = lanes.get(route);
    clearTimeout(lane?.timer);
    lanes.delete(route);
    lane?.abort.abort();
  }
  async function tick(route: TelegramRoute, lane: Presentation) {
    if (lanes.get(route) !== lane) return;
    if (!lane.allowed()) { stop(route); return; }
    let delay = REFRESH_MS;
    try {
      const text = lane.text;
      if (route.chatId > 0 && !lane.typingOnly && text && (lane.sent !== text || Date.now() - (lane.renewed ?? 0) >= DRAFT_RENEW_MS)) {
        try {
          const formatted = telegramFormat(text);
          await api.draft(route.chatId, lane.id, formatted.text, formatted.entities, lane.abort.signal);
          lane.sent = text;
          lane.renewed = Date.now();
        } catch (error) {
          if (error instanceof TelegramError && (error.issue === "delivery" || error.issue === "token")) {
            // Older Bot API servers may not implement drafts. The ordinary send/typing path remains available.
            lane.typingOnly = true;
            typingOnly.add(route);
          } else throw error;
        }
      } else {
        await api.typing(route.chatId, route.topic, lane.abort.signal);
      }
    } catch (error) {
      if (error instanceof TelegramError) {
        if (error.retryMs) delay = Math.max(delay, error.retryMs);
        else if (error.issue === "token" || error.issue === "blocked") {
          if (lanes.get(route) === lane) stop(route);
          return;
        }
      }
    }
    if (lanes.get(route) !== lane) return;
    lane.timer = setTimeout(() => void tick(route, lane), delay);
    lane.timer.unref();
  }
  function show(route: TelegramRoute, request: string, allowed: () => unknown, text?: string) {
    const firstPart = text && telegramChunks(text)[0];
    const previous = lanes.get(route);
    if (previous?.request === request) {
      previous.allowed = allowed;
      previous.text = firstPart;
      return;
    }
    stop(route);
    const lane = { id: randomInt(1, 2_147_483_647), request, allowed, abort: new AbortController(), text: firstPart, typingOnly: typingOnly.has(route) };
    lanes.set(route, lane);
    void tick(route, lane);
  }
  return { show, stop };
}
