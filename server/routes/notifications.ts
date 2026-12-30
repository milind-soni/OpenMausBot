import { userError } from "../user-errors.ts";
import { clearNotificationLog, markNotificationLogRead, recentNotificationLog } from "../message-db.ts";
import type { NotificationLogEntry } from "../../shared/notification.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

/** Whether an entry is in one request's list; `reader` is the person whose own read marks it reads and writes (a Team
 * Cloud: `read_by` on the feed's row, never sent; a mark made before stays read), absent where an entry has one mark. */
export type NotificationListing = ((entry: NotificationLogEntry) => boolean) & { reader?: string };

/** Opening a conversation reads the notifications its opener's list shows, so every open app of theirs drops them too:
 * on a Team Cloud only the opener's. */
export function readThreadNotifications(threadId: string, broadcast: ReadBroadcast, listed: NotificationListing): void {
  readThreadsNotifications([threadId], broadcast, listed);
}

type ReadBroadcast = (payload: Record<string, unknown>, options?: { person?: string }) => void;

/** The same for several conversations read together: one look at the feed, one write, and a frame for each conversation
 * that had any. */
export function readThreadsNotifications(threadIds: readonly string[], broadcast: ReadBroadcast, listed: NotificationListing): void {
  const { reader } = listed, reading = new Set(threadIds), unread = new Map<string, string[]>();
  for (const entry of recentNotificationLog(undefined, reader)) {
    if (entry.read || !reading.has(entry.threadId) || !listed(entry)) continue;
    const ids = unread.get(entry.threadId);
    if (ids) ids.push(entry.id);
    else unread.set(entry.threadId, [entry.id]);
  }
  if (!unread.size) return;
  const all = [...unread.values()].flat();
  if (reader === undefined) markNotificationLogRead(all);
  else markNotificationLogRead(all, reader);
  for (const [threadId, ids] of unread) {
    const payload = { kind: "notifications.read", threadId, ids };
    if (reader === undefined) broadcast(payload);
    else broadcast(payload, { person: reader });
  }
}

/** Whether a notification is in a request's own list. `shown`: on a Team Cloud another person's private chat's
 * notifications are theirs alone, an admin's list included. `reaches`: an ask only its person. `reader`: on a Team Cloud
 * the person signed in, whose read marks are their own. */
export function notificationListedFor(shown: (auth: RequestAuth) => (threadId: string) => boolean = () => () => true,
  reaches: (auth: RequestAuth, entry: NotificationLogEntry) => boolean = () => true,
  reader: (auth: RequestAuth) => string | null = () => null) {
  return (auth: RequestAuth): NotificationListing => {
    const seen = shown(auth);
    const admin = ownerOrAdmin(auth);
    const person = reader(auth);
    const listed = (entry: NotificationLogEntry) => (entry.kind !== "spend" || admin) && (!entry.threadId || seen(entry.threadId)) && reaches(auth, entry);
    return person === null ? listed : Object.assign(listed, { reader: person });
  };
}

export type NotificationListed = ReturnType<typeof notificationListedFor>;

export function createNotificationRoutes(deps: {
  recent(reader?: string): NotificationLogEntry[];
  markRead(ids: readonly string[], reader?: string): void;
  clear(ids: readonly string[], reader?: string): void;
} = {
  recent: (reader) => recentNotificationLog(undefined, reader),
  markRead: markNotificationLogRead,
  clear: clearNotificationLog,
}, listed: NotificationListed = notificationListedFor()): RouteHandler {
  const visible = (listing: NotificationListing) => deps.recent(listing.reader).filter(listing);
  const markRead = (ids: string[], reader: string | undefined) => (reader === undefined ? deps.markRead(ids) : deps.markRead(ids, reader));
  const clear = (ids: string[], reader: string | undefined) => (reader === undefined ? deps.clear(ids) : deps.clear(ids, reader));
  return async ({ res, url, path, method, auth, json }) => {
    if (method === "GET" && path === "/api/notifications") {
      const notifications = visible(listed(auth));
      const id = url.searchParams.get("preview");
      if (id !== null) {
        res.setHeader("cache-control", "private, no-store");
        const entry = notifications.find(item => item.id === id);
        const now = Date.now();
        if (!entry || entry.kind !== "done" || entry.read || !entry.body.trim() || entry.at > now || now - entry.at > 5 * 60_000) {
          return json(res, 404, userError("serverError.notification.missing"));
        }
        const { threadId, botId } = entry;
        return json(res, 200, { id, threadId, botId, preview: [...entry.body.trim()].slice(0, 180).join("") });
      }
      return json(res, 200, { notifications });
    }
    if (method !== "POST") return PASS;
    const listing = listed(auth);
    if (path === "/api/notifications/read-all") {
      const unread = visible(listing).filter((entry) => !entry.read).map((entry) => entry.id);
      if (unread.length) markRead(unread, listing.reader);
      return json(res, 200, { ok: true });
    }
    if (path === "/api/notifications/clear") {
      const raw = url.searchParams.get("before");
      const before = raw === null ? Infinity : Number(raw);
      if (raw !== null && !Number.isFinite(before)) return json(res, 400, { error: "before must be a time in milliseconds" });
      const ids = visible(listing).filter((entry) => entry.at < before).map((entry) => entry.id);
      if (ids.length) clear(ids, listing.reader);
      return json(res, 200, { ok: true });
    }
    const m = path.match(/^\/api\/notifications\/([\w-]+)\/read$/);
    if (!m) return PASS;
    if (!visible(listing).some((entry) => entry.id === m[1])) return json(res, 404, userError("serverError.notification.missing"));
    markRead([m[1]!], listing.reader);
    return json(res, 200, { ok: true });
  };
}
