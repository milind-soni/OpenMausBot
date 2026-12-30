import { userError } from "../user-errors.ts";
// /api/phones: a paired phone offering its own apps (calendar, contacts, ...) to this server's bots. The phone is known by
// what authenticated it (a Cloud session, or the companion sidecar's device header), never by anything in the body.
import { phoneJobOutcome, type PhoneJobs } from "../phones/jobs.ts";
import { phoneNotificationsPost, type NotificationInbox } from "../phones/notifications.ts";
import { PHONE_REMOVED_TEXT, phoneRegistration, type PhoneRegistry } from "../phones/registry.ts";
import type { RequestAuth } from "../request-auth.ts";
import { responseGone } from "../shared-computers.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const SELF_ONLY = "Only a paired phone can register its apps, and only for itself.";
/** What a job waiting on a phone that was just removed answers. */
export const PHONE_ACCESS_CHANGED = "This phone's access changed.";

/** Keyed by what authenticated the request, never by the body or its headers: a Cloud session, or the device the verified companion sidecar vouched for. */
export function phoneKey(auth: RequestAuth): string | null {
  if (auth.kind === "session") return auth.session.cookieOnly ? null : `session:${auth.session.id}`;
  return auth.companionDevice ? `companion:${auth.companionDevice}` : null;
}

/** `phoneKey` for a live stream a phone app may be reading, null for a browser or a desktop window. A desktop paired through
 * the companion has a phone's key: only `window=1`, which every MausBot page sends and no phone app does, tells them apart. */
export function phoneAppKey(auth: RequestAuth, page: boolean): string | null {
  return page || (auth.kind === "session" && auth.via === "cookie") ? null : phoneKey(auth);
}

/** Long polls are held open on purpose, so the idle-timeout check exempts them. */
export function isLongPollPath(path: string): boolean {
  return path.startsWith("/api/shared-computers/") || path === "/api/phones/self/jobs";
}

export interface PhoneRouteDeps {
  registry: PhoneRegistry;
  jobs: PhoneJobs;
  /** The notifications Android phones share for their owner's bots to search. */
  inbox: NotificationInbox;
  /** The owner this phone belongs to, or null when phones are not offered here (team Cloud, hosted workspace, guest session). */
  owner: (auth: RequestAuth) => string | null;
  isAdmin: (auth: RequestAuth) => boolean;
  live: (auth: RequestAuth) => boolean;
}

export function createPhoneRoutes(deps: PhoneRouteDeps): RouteHandler {
  const { registry, jobs, inbox } = deps;
  const removePhone = (key: string, block = false) => {
    try { return registry.remove(key, { block }); }
    finally { jobs.drop(key, PHONE_ACCESS_CHANGED); inbox.remove(key); }
  };
  /** A phone that shares notifications lists Notifications among its apps, so a bot's grant for it can be set. */
  const withInbox = <P extends { key: string; registration: { capabilities: Record<string, string> } }>(phone: P): P =>
    (inbox.has(phone.key) ? { ...phone, registration: { ...phone.registration, capabilities: { ...phone.registration.capabilities, notifications: "listener" } } } : phone);
  return async ({ req, res, path, method, auth, json, readBody }: RouteContext): Promise<typeof PASS | void> => {
    if (path !== "/api/phones" && !path.startsWith("/api/phones/")) return PASS;
    res.setHeader("Cache-Control", "no-store");

    if (path === "/api/phones" && method === "GET") {
      if (!deps.isAdmin(auth)) return json(res, 403, userError("serverError.phone.list"));
      const owner = deps.owner(auth), registered = registry.list(owner, (key) => jobs.busy(key));
      const shareOnly = owner === null ? [] : inbox.shareOnly(owner, (key) => registered.some((phone) => phone.key === key));
      return json(res, 200, { phones: [...registered.map(withInbox), ...shareOnly.map(({ owner: _owner, ...phone }) => ({ ...phone, online: false, busy: false }))] });
    }

    if (path === "/api/phones/self" || path.startsWith("/api/phones/self/")) {
      if (!deps.live(auth)) return json(res, 401, { error: "Session expired" });
      const key = phoneKey(auth);
      const owner = deps.owner(auth);
      if (!key || !owner) return json(res, 403, { error: SELF_ONLY });
      registry.seen(key);
      if (path === "/api/phones/self") {
        if (method === "PUT") {
          if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return json(res, 415, { error: "JSON required" });
          const parsed = phoneRegistration.safeParse(await readBody(req, 16_384));
          if (!deps.live(auth)) return json(res, 401, { error: "Session expired" });
          if (!parsed.success) return json(res, 400, { error: "Invalid phone registration" });
          registry.register(key, owner, parsed.data);
          const [phone] = registry.list(owner, (k) => jobs.busy(k)).filter((p) => p.key === key);
          return json(res, 200, { phone });
        }
        if (method === "GET") return json(res, 200, { phone: registry.list(owner, (k) => jobs.busy(k)).find((p) => p.key === key) ?? null });
        if (method === "DELETE") {
          const removed = removePhone(key);
          return json(res, 200, { removed });
        }
      }
      if (path === "/api/phones/self/notifications") {
        if (registry.blocked(key)) return json(res, 403, { error: PHONE_REMOVED_TEXT });
        if (method === "DELETE") return json(res, 200, { removed: inbox.remove(key) });
        if (method !== "POST") return json(res, 404, { error: "not found" });
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return json(res, 415, { error: "JSON required" });
        const parsed = phoneNotificationsPost.safeParse(await readBody(req, 1_200_000));
        if (!deps.live(auth)) return json(res, 401, { error: "Session expired" });
        if (!parsed.success) return json(res, 400, { error: "Send { phone, entries: [{ id, app, package, at, title?, text? }] }." });
        return json(res, 200, { kept: inbox.add(key, owner, parsed.data.phone, parsed.data.entries) });
      }
      if (path === "/api/phones/self/jobs" && method === "GET") {
        if (!registry.get(key)) return json(res, 404, { error: "Register this phone first" });
        const job = await jobs.poll(key, responseGone(res));
        if (!deps.live(auth)) return json(res, 401, { error: "Session expired" });
        return json(res, 200, { job });
      }
      const act = /^\/api\/phones\/self\/jobs\/([\w-]+)\/(lease|result)$/.exec(path);
      if (act && method === "POST") {
        const [, id, action] = act;
        if (action === "lease") return json(res, 200, { active: jobs.lease(key, id!) });
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return json(res, 415, { error: "JSON required" });
        const outcome = phoneJobOutcome.safeParse(await readBody(req, 1_000_000));
        if (!outcome.success) return json(res, 400, { error: "Send { ok: true, result } or { ok: false, error, code? }." });
        jobs.complete(key, id!, outcome.data);
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: "not found" });
    }

    const one = /^\/api\/phones\/([^/]+)$/.exec(path);
    if (one && method === "DELETE") {
      if (!deps.isAdmin(auth)) return json(res, 403, userError("serverError.phone.remove"));
      // Removed on the computer: its waiting jobs fail and the key stays refused, so the phone must pair again.
      let key: string;
      try { key = decodeURIComponent(one[1]!); } catch { return json(res, 404, { error: "not found" }); }
      const removed = removePhone(key, true);
      return json(res, 200, { removed });
    }
    return json(res, 404, { error: "not found" });
  };
}
