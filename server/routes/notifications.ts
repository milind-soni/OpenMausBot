import { userError } from "../user-errors.ts";
import { clearNotificationLog, markNotificationLogRead, recentNotificationLog } from "../message-db.ts";
import type { NotificationLogEntry } from "../../shared/notification.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export type NotificationVisibility = Pick<VisibleSet, "everything" | "bot" | "thread" | "group">;

/** Fail-closed visibility check for a notification entry against a viewer's VisibleSet.
 * Never relies on `!visible.hides(...)` (which fails open on deleted threads or threadless entries). */
export function notificationVisible(entry: NotificationLogEntry, visible: NotificationVisibility): boolean {
  if (visible.everything) return true;
  const botId = typeof entry.botId === "string" ? entry.botId.trim() : "";
  const threadId = typeof entry.threadId === "string" ? entry.threadId.trim() : "";
  const groupId = typeof entry.groupId === "string" ? entry.groupId.trim() : "";
  if (!botId && !threadId && !groupId) return false;
  if (botId && !visible.bot(botId)) return false;
  if (threadId && !visible.thread(threadId)) return false;
  if (groupId && !visible.group(groupId)) return false;
  return true;
}

/** Whether an entry is in one request's list; `reader` is the person whose own read marks it reads and writes (a Team
 * Cloud: `read_by` on the feed's row, never sent; a mark made before stays read), absent where an entry has one mark. */
export type NotificationListing = ((entry: NotificationLogEntry) => boolean) & { reader?: string };

/** Opening a conversation reads the notifications its opener's list shows, so every open app of theirs drops them too:
 * on a Team Cloud only the opener's. */
export function readThreadNotifications(threadId: string, broadcast: (payload: Record<string, unknown>, options?: { person?: string }) => void,
  listed: NotificationListing): void {
  const { reader } = listed;
  const ids = recentNotificationLog(undefined, reader).filter((entry) => entry.threadId === threadId && !entry.read && listed(entry)).map((entry) => entry.id);
  if (!ids.length) return;
  const payload = { kind: "notifications.read", threadId, ids };
  if (reader === undefined) {
    markNotificationLogRead(ids);
    broadcast(payload);
  } else {
    markNotificationLogRead(ids, reader);
    broadcast(payload, { person: reader });
  }
}

/** Whether a notification is in a request's own list. `shown`: on a Team Cloud another person's private chat's
 * notifications are theirs alone, an admin's list included. `reaches`: an ask only its person. `reader`: on a Team Cloud
 * the person signed in, whose read marks are their own. `visibleFor`: fail-closed VisibleSet filter covering botId,
 * threadId (including deleted threads), groupId, and threadless/botless entries. */
export function notificationListedFor(shown: (auth: RequestAuth) => (threadId: string) => boolean = () => () => true,
  reaches: (auth: RequestAuth, entry: NotificationLogEntry) => boolean = () => true,
  reader: (auth: RequestAuth) => string | null = () => null,
  visibleFor?: (auth: RequestAuth) => NotificationVisibility) {
  return (auth: RequestAuth): NotificationListing => {
    const visible = visibleFor?.(auth) ?? null;
    const seen = visible ? null : shown(auth);
    const admin = ownerOrAdmin(auth);
    const person = reader(auth);
    const listed = (entry: NotificationLogEntry) => {
      if (entry.kind === "spend" && !admin) return false;
      if (visible) {
        if (!notificationVisible(entry, visible)) return false;
      } else {
        const hasBot = Boolean(typeof entry.botId === "string" && entry.botId.trim());
        const hasThread = Boolean(typeof entry.threadId === "string" && entry.threadId.trim());
        const hasGroup = Boolean(typeof entry.groupId === "string" && entry.groupId.trim());
        if (!hasBot && !hasThread && !hasGroup && !admin) return false;
        if (hasThread && !seen!(entry.threadId)) return false;
      }
      return reaches(auth, entry);
    };
    return person === null ? listed : Object.assign(listed, { reader: person });
  };
}

export type NotificationListed = ReturnType<typeof notificationListedFor>;

export function createNotificationRoutes(deps: {
  recent(reader?: string): NotificationLogEntry[];
  markRead(ids: readonly string[], reader?: string): void;
  clear(ids: readonly string[], reader?: string): void;
  visibleFor?(auth: RequestAuth): NotificationVisibility;
} = {
  recent: (reader) => recentNotificationLog(undefined, reader),
  markRead: markNotificationLogRead,
  clear: clearNotificationLog,
}, listed: NotificationListed = notificationListedFor()): RouteHandler {
  const effectiveListing = (auth: RequestAuth): NotificationListing => {
    const base = listed(auth);
    if (!deps.visibleFor) return base;
    const vis = deps.visibleFor(auth);
    const combined = (entry: NotificationLogEntry) => base(entry) && notificationVisible(entry, vis);
    return base.reader === undefined ? combined : Object.assign(combined, { reader: base.reader });
  };
  const visible = (listing: NotificationListing) => deps.recent(listing.reader).filter(listing);
  const markRead = (ids: string[], reader: string | undefined) => (reader === undefined ? deps.markRead(ids) : deps.markRead(ids, reader));
  const clear = (ids: string[], reader: string | undefined) => (reader === undefined ? deps.clear(ids) : deps.clear(ids, reader));
  return async ({ res, url, path, method, auth, json }) => {
    if (method === "GET" && path === "/api/notifications") {
      return json(res, 200, { notifications: visible(effectiveListing(auth)) });
    }
    if (method !== "POST") return PASS;
    const listing = effectiveListing(auth);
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
