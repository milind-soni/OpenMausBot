import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Permission, Run, Scope, Session, Status } from "../../packages/mausbot-sdk/src/index.ts";
import { hashBotApiKey as hash, BOT_API_MAX_MESSAGE_CHARS, type BotApiManager } from "../bot-api.ts";
import { parseJson, type JsonValue } from "../schema.ts";
import { bearerSecret, header, json, readRawBody, type IngressDoor } from "../webhook-ingress.ts";
import { advance, dueStatus, identifier, initialStatus, PlatformError, proposalSchema, refuse, scopeFields, signal } from "./actions.ts";
import { openJournal, type Entry, type Journal } from "./journal.ts";

const sessionSchema = z.strictObject({
  ...scopeFields,
  permissions: z.array(z.enum(["read", "chat", "cancel", "decide"])).min(1).max(4),
  ttlSeconds: z.number().int().min(1).max(900).default(300),
});
const messageFields = {
  message: z.string().trim().min(1).max(BOT_API_MAX_MESSAGE_CHARS),
  parentId: z.string().uuid().optional(),
};
const messageSchema = z.strictObject({ ...scopeFields, ...messageFields });
const sessionMessage = z.strictObject(messageFields);
const empty = z.strictObject({});
const pathPattern = /^\/hooks\/platform\/v1\/([\w-]{1,128})(\/.*)$/;
const runPath = /^\/runs\/([\w-]+)(?:\/(decision|cancel|claim|finish))?$/;
const sessionPath = /^\/sessions\/([\w-]+)\/revoke$/;
type Grant = Session & { installation: string; generation: string };
type AgentState = { status: Status; reply?: string };

export interface PlatformDeps {
  home: string;
  manager: BotApiManager;
  available(bot: string): boolean;
  claim?(): () => void;
  ready(bot: string): void;
  dispatch(bot: string, message: string, thread: string | undefined, bind: (thread: string, messageId: string) => void): Promise<void>;
  current(bot: string, thread: string, messageId: string): boolean;
  inspect(bot: string, thread: string, messageId: string): AgentState;
  cancel(bot: string, thread: string, messageId: string): Promise<void>;
  now?: () => number;
}

function fingerprint(value: unknown): string {
  return hash(JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v));
}

export function createPlatformHost(deps: PlatformDeps) {
  const now = deps.now ?? Date.now;
  const { manager } = deps;
  let storage: Journal | undefined;
  let closed = false;
  const watchers = new Set<(installation?: string, run?: Run) => void>();
  function notify(installation: string, run?: Run) {
    for (const wake of watchers) wake(installation, run);
  }
  const journal = () => storage ??= openJournal(deps.home, notify);
  const sessions = new Map<string, Grant>();
  const dispatching = new Set<string>();

  function invalidate(installation: string) {
    for (const [key, grant] of sessions) if (grant.installation === installation) sessions.delete(key);
    notify(installation);
  }

  manager.onPlatformRemoved = (bot, installation) => {
    invalidate(installation);
    try { journal().remove(bot); }
    catch { console.error("Could not remove revoked platform journal"); }
  };

  function waitForChange(installation: string, scope: Scope | undefined, ms: number, res: import("node:http").ServerResponse) {
    if (watchers.size >= 512) refuse(429, "watch_limit");
    return new Promise<void>(resolve => {
      function done() {
        watchers.delete(wake);
        clearTimeout(timer);
        res.off("close", done);
        resolve();
      }
      function wake(id?: string, run?: Run) {
        if (id && installation !== id) return;
        if (scope && run && (scope.subject !== run.subject || scope.resource !== run.resource)) return;
        done();
      }
      const timer = setTimeout(done, ms);
      watchers.add(wake);
      res.once("close", done);
    });
  }

  function configure(bot: string, action: "enable" | "rotate" | "disable", actor?: string) {
    const existing = manager.platform(bot);
    if (existing && action !== "disable" && !journal().exists(bot, existing.id)) refuse(409, "missing_journal");
    const result = manager.configurePlatform(bot, action, actor);
    if (existing && action === "rotate") invalidate(existing.id);
    if (result.id && !existing) {
      try { journal().enroll(bot, result.id); }
      catch (error) { manager.configurePlatform(bot, "disable"); throw error; }
    }
    return result;
  }

  const door: IngressDoor = async (req, res, url) => {
    const matched = pathPattern.exec(url.pathname);
    if (!matched) return false;
    const bot = matched[1]!, path = matched[2]!;
    let release: (() => void) | undefined;
    try {
      const token = bearerSecret(req);
      const credential = manager.platform(bot);
      if (!credential || !token) refuse(401, "unauthorized");
      const { id: installation, keyHash } = credential;
      const digest = hash(token);
      const session = sessions.get(digest);
      function check() {
        if (closed || manager.platform(bot) !== credential) refuse(401, "unauthorized");
        if (session) {
          if (sessions.get(digest) !== session || session.installation !== installation ||
              session.generation !== keyHash || session.expiresAt <= now()) refuse(401, "unauthorized");
        } else if (!timingSafeEqual(Buffer.from(keyHash), Buffer.from(digest))) refuse(401, "unauthorized");
        if (!deps.available(bot)) refuse(403, "unavailable");
      }
      check();
      const post = req.method === "POST";
      if (!post && req.method !== "GET") refuse(405, "method_not_allowed");
      let body: unknown;
      if (post) {
        if (header(req, "content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") refuse(415, "expected_json");
        const raw = await readRawBody(req, 96 * 1024);
        try { body = parseJson(raw); } catch { refuse(400, "invalid_json"); }
        check();
      }
      release = deps.claim?.();
      const db = journal();
      if (!db.exists(bot, installation)) refuse(503, "missing_journal");
      const permit = (permission?: Permission) => {
        if (session && (!permission || !session.permissions.includes(permission))) refuse(403, "forbidden");
      };
      const key = () => hash(identifier.parse(header(req, "idempotency-key")));
      let at = now();
      const scope = session && { subject: session.subject, resource: session.resource };
      const send = (data: object, status = 200) => json(res, status, data as JsonValue);
      const get = (id: string) => db.find(installation, id, scope) ?? refuse(404, "not_found");
      function refresh(entry: Entry): Run {
        const run = entry.run;
        let status = dueStatus(entry, at);
        let reply: string | undefined;
        if (run.kind === "message" && !dispatching.has(run.id)) {
          if (status === "starting") status = "failed";
          if (entry.thread && entry.messageId && ["running", "operator_required", "completed"].includes(status)) {
            const state = deps.inspect(bot, entry.thread, entry.messageId);
            if (status !== "completed") status = state.status;
            if (status === "completed") reply = state.reply;
          }
        }
        db.update(installation, entry, status, now());
        return reply === undefined || entry.run.kind !== "message" ? entry.run : { ...entry.run, reply };
      }
      const runMatch = runPath.exec(path);
      const revoke = sessionPath.exec(path);
      if (post && path === "/sessions") {
        permit();
        const { ttlSeconds, ...input } = sessionSchema.parse(body);
        if (!input.permissions.includes("read")) refuse(400, "read_required");
        for (const [id, grant] of sessions) if (grant.expiresAt <= at) sessions.delete(id);
        if (sessions.size >= 4096) refuse(429, "session_limit");
        const secret = "oms_" + randomBytes(32).toString("base64url");
        const grant = { ...input, id: randomUUID(), expiresAt: at + ttlSeconds * 1000 };
        sessions.set(hash(secret), { ...grant, installation, generation: credential.keyHash });
        send({ ...grant, token: secret }, 201);
      } else if (post && revoke) {
        permit();
        empty.parse(body);
        for (const [id, grant] of sessions) if (grant.installation === installation && grant.id === revoke[1]) sessions.delete(id);
        notify(installation);
        send({ revoked: true });
      } else if (!post && (path === "/events" || path === "/runs")) {
        permit("read");
        const active = db.active(installation, scope);
        for (const entry of active) refresh(entry);
        if (path === "/events") {
          const after = z.coerce.number().int().nonnegative().parse(url.searchParams.get("after") ?? 0);
          const wait = z.coerce.number().int().min(0).max(20).parse(url.searchParams.get("wait") ?? 0);
          let events = db.events(installation, after, scope);
          if (!events.length && wait > 0) {
            let deadline = Math.min(at + wait * 1000, session?.expiresAt ?? Infinity);
            for (const { run } of active) {
              if (run.kind !== "action") continue;
              if (run.expiresAt > at) deadline = Math.min(deadline, run.expiresAt);
              if (run.status === "waiting" && run.wait && "until" in run.wait) deadline = Math.min(deadline, run.wait.until);
            }
            release?.();
            release = undefined;
            await waitForChange(installation, scope, deadline - at, res);
            if (res.destroyed) return true;
            check();
            release = deps.claim?.();
            at = now();
            for (const entry of db.active(installation, scope)) refresh(entry);
            events = db.events(installation, after, scope);
          }
          send({ events });
        } else send({ runs: db.recent(installation, scope).map(entry => entry.run) });
      } else if (!post && runMatch && !runMatch[2]) {
        permit("read");
        send(refresh(get(runMatch[1]!)));
      } else if (post && (path === "/runs" || path === "/proposals")) {
        const chat = path === "/runs";
        permit(chat ? "chat" : undefined);
        const input = chat ? (scope ? { ...scope, ...sessionMessage.parse(body) } : messageSchema.parse(body)) : proposalSchema.parse(body);
        const request = key();
        const signature = fingerprint(input);
        const old = db.replay(installation, input, request);
        if (old) {
          if (old.digest !== signature) refuse(409, "idempotency_conflict");
          send(refresh(old.entry));
          return true;
        }
        if (!db.capacity(installation, at)) {
          for (const entry of db.active(installation)) refresh(entry);
          if (!db.capacity(installation, at)) refuse(429, "capacity");
        }
        const common = { id: randomUUID(), subject: input.subject, resource: input.resource, createdAt: at, updatedAt: at };
        if ("message" in input) {
          const parent = input.parentId && db.find(installation, input.parentId, input);
          if (input.parentId && !parent) refuse(404, "not_found");
          if (parent && (parent.run.kind !== "message" || refresh(parent).status !== "completed" ||
            !parent.thread || !parent.messageId || db.continued(parent.run.id) || !deps.current(bot, parent.thread, parent.messageId))) refuse(409, "not_latest");
          deps.ready(bot);
          const entry: Entry = { run: { ...common, kind: "message", status: "starting", parentId: input.parentId } };
          db.create(installation, request, signature, entry);
          dispatching.add(common.id);
          try {
            await deps.dispatch(bot, input.message, parent ? parent.thread : undefined, (thread, messageId) => {
              entry.thread = thread;
              entry.messageId = messageId;
              db.update(installation, entry, "running", now());
            });
          } catch {
            db.update(installation, entry, "failed", now());
          } finally { dispatching.delete(common.id); }
          check();
          send(refresh(entry), 202);
        } else {
          const run: Run = { ...common, ...input, kind: "action", status: initialStatus(input, at) };
          db.create(installation, request, signature, { run });
          send(run, 201);
        }
      } else if (post && (path === "/events" || runMatch?.[2])) {
        const command = runMatch?.[2] ?? "signal";
        permit(command === "decision" ? "decide" : command === "cancel" ? "cancel" : undefined);
        if (command === "decision" && !session) refuse(403, "reviewer_required");
        const entry = get(runMatch?.[1] ?? signal.parse(body).runId);
        const run = refresh(entry);
        if (command === "cancel") {
          empty.parse(body);
          if (run.status !== "cancelled") {
            if (dispatching.has(run.id) || !["running", "operator_required", "waiting", "review", "approved"].includes(run.status)) refuse(409, "not_cancellable");
            if (entry.thread && entry.messageId) {
              dispatching.add(run.id);
              try { await deps.cancel(bot, entry.thread, entry.messageId); }
              finally { dispatching.delete(run.id); }
            }
            db.update(installation, entry, "cancelled", now());
            check();
          }
        } else advance(db, installation, entry, command, body, key, at);
        send(command === "claim" ? { acquired: run.status === "approved", run: entry.run } : entry.run);
      } else refuse(404, "not_found");
    } catch (error) {
      if (error instanceof PlatformError) json(res, error.status, { error: error.message });
      else if (error instanceof z.ZodError) json(res, 400, { error: "invalid_request" });
      else if ((error as { status?: number })?.status === 413) json(res, 413, { error: "body_too_large" });
      else json(res, 503, { error: "unavailable" });
    } finally { release?.(); }
    return true;
  };
  return {
    door, configure,
    changed(bot: string) {
      const platform = manager.platform(bot);
      if (platform) notify(platform.id);
    },
    close() {
      closed = true;
      for (const wake of watchers) wake();
      manager.onPlatformRemoved = undefined;
      storage?.close();
      storage = undefined;
      sessions.clear();
    },
  };
}
