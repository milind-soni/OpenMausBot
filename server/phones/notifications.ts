// Notifications an Android phone shares with this computer (OpenMausBot#6465), kept per paired phone so the owner's bots
// can search them with PHONE_SEARCH_NOTIFICATIONS. Never copied into a chat or a bot's memory, and never logged: titles
// and texts come from other apps and from anyone who can message the person, so they are untrusted data.
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import type { PhoneRecord } from "./registry.ts";

export const NOTIFICATION_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** Per phone; the oldest go first. */
export const MAX_NOTIFICATIONS = 2000;
export const MAX_POSTED = 200;
const MAX_PHONES = 20;
const MAX_RESULTS = 100;
const DEFAULT_RESULTS = 30;

const cut = (max: number) => z.string().transform((value) => value.slice(0, max));

/** One notification as the phone sends it: title and text only when the person chose to share them. */
const phoneNotification = z.object({
  id: z.string().regex(/^[\w-]{1,64}$/),
  app: cut(200).pipe(z.string().min(1)),
  package: z.string().min(1).max(255),
  at: z.number().int().nonnegative(),
  title: cut(500).optional(),
  text: cut(4000).optional(),
});
export type PhoneNotification = z.infer<typeof phoneNotification>;

/** POST /api/phones/self/notifications. An empty list turns sharing on with nothing kept yet. */
export const phoneNotificationsPost = z.object({ phone: cut(120).pipe(z.string().min(1)), entries: z.array(phoneNotification).max(MAX_POSTED) });

const recordSchema = z.object({ key: z.string().min(1).max(300), owner: z.string().min(1).max(300), name: z.string(), entries: z.array(phoneNotification).max(MAX_NOTIFICATIONS) });
const fileSchema = z.object({ version: z.literal(1), phones: z.array(recordSchema).max(MAX_PHONES) });
type PhoneInbox = z.infer<typeof recordSchema>;

export interface NotificationSearch {
  query?: string;
  app?: string;
  from?: string;
  to?: string;
  limit?: number;
}

export interface NotificationFound {
  app: string;
  package: string;
  at: string;
  title?: string;
  text?: string;
}

const time = (value: string | undefined, fallback: number) => {
  const parsed = value === undefined ? NaN : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export class NotificationInbox {
  private phonesByKey = new Map<string, PhoneInbox>();
  private readonly file: string;
  private readonly now: () => number;

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    try {
      if (existsSync(file)) for (const phone of fileSchema.parse(JSON.parse(readFileSync(file, "utf8"))).phones) this.phonesByKey.set(phone.key, phone);
    } catch {
      this.phonesByKey = new Map();
      console.warn("phones: the shared notifications could not be read; starting empty");
    }
  }

  private save(): void {
    writeFileAtomic(this.file, `${JSON.stringify({ version: 1, phones: [...this.phonesByKey.values()] })}\n`, { mode: 0o600 });
  }

  private fresh(entries: PhoneNotification[]): PhoneNotification[] {
    const since = this.now() - NOTIFICATION_KEEP_MS;
    return entries.filter((entry) => entry.at >= since);
  }

  /** Adds what is new (by id) and returns how many the phone's record holds. */
  add(key: string, owner: string, name: string, entries: PhoneNotification[]): number {
    const previous = this.phonesByKey.get(key);
    if (!previous && this.phonesByKey.size >= MAX_PHONES) throw Object.assign(new Error("Too many phones"), { status: 409 });
    const kept = previous && previous.owner === owner ? previous.entries : [];
    const ids = new Set(kept.map((entry) => entry.id));
    const merged = this.fresh([...kept, ...entries.filter((entry) => !ids.has(entry.id) && ids.add(entry.id))])
      .sort((a, b) => a.at - b.at)
      .slice(-MAX_NOTIFICATIONS);
    this.phonesByKey.set(key, { key, owner, name, entries: merged });
    this.save();
    return merged.length;
  }

  remove(key: string): boolean {
    if (!this.phonesByKey.delete(key)) return false;
    this.save();
    return true;
  }

  /** Drops what is past its seven days from the file too, also for a phone that no longer posts. */
  prune(): void {
    let dropped = false;
    for (const phone of this.phonesByKey.values()) {
      const kept = this.fresh(phone.entries);
      dropped ||= kept.length < phone.entries.length;
      phone.entries = kept;
    }
    if (dropped) this.save();
  }

  has(key: string): boolean {
    return this.phonesByKey.has(key);
  }

  /** The owner turned sharing on from at least one phone. */
  enabled(owner: string): boolean {
    return [...this.phonesByKey.values()].some((phone) => phone.owner === owner);
  }

  /** The owner's sharing phones, the latest notification first. */
  phones(owner: string): Array<{ key: string; name: string; at: number }> {
    return [...this.phonesByKey.values()]
      .filter((phone) => phone.owner === owner)
      .map((phone) => ({ key: phone.key, name: phone.name, at: phone.entries.at(-1)?.at ?? 0 }))
      .sort((a, b) => b.at - a.at);
  }

  /** A record for each of the owner's phones that shares notifications and is not registered for its apps. */
  shareOnly(owner: string, registered: (key: string) => boolean): PhoneRecord[] {
    return this.phones(owner).filter((phone) => !registered(phone.key)).map((phone) => ({
      key: phone.key, owner, registeredAt: phone.at, seen: phone.at, lastUsedAt: null,
      registration: { installId: "", name: phone.name, platform: "android", appVersion: "", timeZone: "", capabilities: { notifications: "listener" } },
    }));
  }

  count(key: string): number {
    return this.fresh(this.phonesByKey.get(key)?.entries ?? []).length;
  }

  /** Newest first. Every word of `query` must appear in the app, package, title or text; `app` matches the name or package. */
  search(key: string, { query, app, from, to, limit }: NotificationSearch): { notifications: NotificationFound[]; more: boolean } {
    const words = (query ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
    const appWanted = app?.trim().toLowerCase();
    const after = time(from, -Infinity), before = time(to, Infinity);
    const max = Math.min(Math.max(limit ?? DEFAULT_RESULTS, 1), MAX_RESULTS);
    const matches = this.fresh(this.phonesByKey.get(key)?.entries ?? []).filter((entry) => {
      if (entry.at < after || entry.at > before) return false;
      if (appWanted && !entry.app.toLowerCase().includes(appWanted) && !entry.package.toLowerCase().includes(appWanted)) return false;
      const haystack = [entry.app, entry.package, entry.title ?? "", entry.text ?? ""].join("\n").toLowerCase();
      return words.every((word) => haystack.includes(word));
    }).reverse();
    return {
      notifications: matches.slice(0, max).map(({ app: name, package: pkg, at, title, text }) => ({
        app: name, package: pkg, at: new Date(at).toISOString(), ...(title === undefined ? {} : { title }), ...(text === undefined ? {} : { text }),
      })),
      more: matches.length > max,
    };
  }
}
