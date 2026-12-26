// A bot rings its owner's phone for a Live call (docs/phone-push.md "Rings"). One phone is rung at a time, through the
// push relay (a PushKit VoIP push on iPhone, a call notification on Android), and its answer comes back over the link it
// already has (`POST /api/live/ring/:id`). The limits are the server's, never the bot's: one ring at a time per phone, a
// bot once in 10 minutes, a phone 4 times an hour. Records live in memory and are gone 2 minutes after the ring began.
import { randomUUID } from "node:crypto";

import { RING_MS, type PhoneRing, type RingAnswer, type RingOutcome } from "../shared/phone-push.ts";
import type { PhonePush } from "./phone-push.ts";

export const RING_BOT_WINDOW_MS = 10 * 60_000;
export const RING_PHONE_HOUR_MAX = 4;
const HOUR_MS = 60 * 60_000;
export const RING_RECORD_MS = 2 * 60_000;
/** The ring, and a little slack for an answer the phone sent just before it ended. */
export const RING_WAIT_MS = RING_MS + 5_000;

export interface RingRecord {
  id: string;
  botId: string;
  botName: string;
  threadId: string;
  phoneKey: string;
  startedAt: number;
  state: "ringing" | RingOutcome;
}

export interface PhoneRingsOptions {
  push: Pick<PhonePush, "ringable" | "sendRing">;
  /** Whether the phone behind a key is the owner's own: the push stream's audience rule, owner and admins only. */
  ownerPhone: (key: string) => boolean;
  /** The bot's own May call your phone switch (`mayCallPhone`, absent = on). */
  botMayRing: (botId: string) => boolean;
  now?: () => number;
  waitMs?: number;
  newId?: () => string;
}

export interface RingResult {
  id?: string;
  outcome: RingOutcome;
  /** Why it was unavailable, in words for the bot. */
  why?: string;
}

export class PhoneRings {
  private readonly records = new Map<string, RingRecord>();
  private readonly settle = new Map<string, (outcome: RingAnswer) => void>();
  private readonly byBot = new Map<string, number>();
  private readonly byPhone = new Map<string, number[]>();
  private readonly options: PhoneRingsOptions;
  private readonly now: () => number;

  constructor(options: PhoneRingsOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  private phone(): string | undefined {
    return this.options.push.ringable().find((key) => this.options.ownerPhone(key));
  }

  /** Whether the owner has a phone a bot could ring now, and, given a bot, whether that bot may ring it: what decides
   * whether `call_phone` is listed. */
  available(botId?: string): boolean {
    return this.phone() !== undefined && (botId === undefined || this.options.botMayRing(botId));
  }

  private prune(now: number): void {
    for (const [id, record] of this.records) if (record.state !== "ringing" && now - record.startedAt > RING_RECORD_MS) this.records.delete(id);
    for (const [bot, at] of this.byBot) if (now - at >= RING_BOT_WINDOW_MS) this.byBot.delete(bot);
    for (const [key, times] of this.byPhone) {
      const recent = times.filter((at) => now - at < HOUR_MS);
      if (recent.length) this.byPhone.set(key, recent);
      else this.byPhone.delete(key);
    }
  }

  /** Rings the owner's phone and resolves with its answer, `missed` after the ring, or `unavailable` at once. */
  async ring(input: { botId: string; botName: string; threadId: string }): Promise<RingResult> {
    const now = this.now();
    this.prune(now);
    if (!this.options.botMayRing(input.botId)) return { outcome: "unavailable", why: "Your owner turned off May call your phone for you." };
    const key = this.phone();
    if (!key) return { outcome: "unavailable", why: "No phone of the owner's lets bots call it (Let bots call me, in the MausBot phone's Settings → Notifications)." };
    if ([...this.records.values()].some((record) => record.phoneKey === key && record.state === "ringing")) return { outcome: "unavailable", why: "The phone is already ringing." };
    if (this.byBot.has(input.botId)) return { outcome: "unavailable", why: "You rang the phone less than 10 minutes ago." };
    if ((this.byPhone.get(key)?.length ?? 0) >= RING_PHONE_HOUR_MAX) return { outcome: "unavailable", why: `The phone was rung ${RING_PHONE_HOUR_MAX} times in the last hour.` };
    this.byBot.set(input.botId, now);
    this.byPhone.set(key, [...(this.byPhone.get(key) ?? []), now]);
    const id = this.options.newId?.() ?? `ring_${randomUUID().replaceAll("-", "")}`;
    const record: RingRecord = { id, ...input, phoneKey: key, startedAt: now, state: "ringing" };
    this.records.set(id, record);
    const answered = new Promise<RingAnswer>((resolve) => this.settle.set(id, resolve));
    const ring: Omit<PhoneRing, "pairing"> = { id, ...input, expiresAt: now + RING_MS };
    if (!await this.options.push.sendRing(key, ring).catch(() => false)) {
      record.state = "unavailable";
      this.settle.delete(id);
      return { id, outcome: "unavailable", why: "The ring could not be sent to the phone." };
    }
    const timer = setTimeout(() => this.finish(record, "missed"), this.options.waitMs ?? RING_WAIT_MS);
    const outcome = await answered;
    clearTimeout(timer);
    return { id, outcome };
  }

  private finish(record: RingRecord, outcome: RingAnswer): void {
    if (record.state !== "ringing") return;
    record.state = outcome;
    this.settle.get(record.id)?.(outcome);
    this.settle.delete(record.id);
  }

  /** The phone behind `key` answered ring `id`. False (a 404) for an unknown, expired or another phone's ring. The same
   * answer again is true, so a phone's retry does not read as a withdrawn ring and end its call. */
  answer(key: string, id: string, answer: RingAnswer): boolean {
    this.prune(this.now());
    const record = this.records.get(id);
    if (!record || record.phoneKey !== key) return false;
    if (record.state === "ringing") {
      this.finish(record, answer);
      return true;
    }
    return record.state === answer;
  }
}
