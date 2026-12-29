// What the person does with the apps their bots watch: the list in the settings, start, stop, and the Don't on a chat's
// quiet line "I'll tell you when they answer.". A move switches a bot's watches and follows on. And the bot's own watch_app call, which can start nothing.
import { z } from "zod";

import { WATCH_ACTIONS } from "../app-watch/ask.ts";
import type { AppWatchEngine } from "../app-watch/engine.ts";
import { ownerOrAdmin } from "../request-auth.ts";
import { serverLine } from "../server-lines.ts";
import { checkBackRefusal, type CheckBackTurnFacts } from "./check-backs.ts";
import { PASS, type RouteHandler } from "./table.ts";

const startSchema = z.object({ botId: z.string().min(1).max(128), app: z.string().min(1).max(64), accountId: z.string().min(1).max(128) }).strict();
const askSchema = z.object({ action: z.enum(WATCH_ACTIONS), app: z.string().max(64).optional(), account: z.string().max(320).optional(), rule: z.string().max(1_000).optional(), remove: z.boolean().optional() }).strict();
const arriveSchema = z.object({ enabled: z.literal(true), record: z.unknown().optional() }).strict();
const RECORD_MAX = 8 * 1024 * 1024;
const NOT_HERE = "Bots can't watch apps on this place.";

/** `watch` is null where no bot watches an app. Only a person's press reaches these: no bot tool calls them. */
export function createAppWatchRoutes(deps: { watch(): Pick<AppWatchEngine, "stopFollowing" | "start" | "stop" | "list" | "arrive"> | null }): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const unfollow = /^\/api\/threads\/([\w-]+)\/app-follows\/([\w-]+)\/stop$/.exec(path), stop = /^\/api\/app-watch\/([\w-]+)\/stop$/.exec(path), arrives = method === "PATCH" ? /^\/api\/app-watch\/([\w-]+)$/.exec(path) : null;
    if (!unfollow && !stop && !arrives && path !== "/api/app-watch") return PASS;
    if (!arrives && method !== "POST" && (method !== "GET" || path !== "/api/app-watch")) return json(res, 405, { error: "method not allowed" });
    if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Administrator access required" });
    const watch = deps.watch();
    if (unfollow) {
      // One that is already closed is what the person asked for.
      watch?.stopFollowing(unfollow[1]!, unfollow[2]!);
      return json(res, 200, { ok: true });
    }
    if (!watch) return method === "GET" ? json(res, 200, { available: false, watches: [], canWatch: [] }) : json(res, 404, { error: NOT_HERE });
    if (arrives) {
      const body = arriveSchema.safeParse(await readBody(req, RECORD_MAX).catch(() => undefined));
      return body.success && watch.arrive(arrives[1]!, body.data.record) ? json(res, 200, { ok: true }) : json(res, 400, { error: "body must be {enabled: true} and may hold the record of a move" });
    }
    if (stop) watch.stop(stop[1]!);
    else if (method === "POST") {
      const wanted = startSchema.safeParse(await readBody(req, 8_192).catch(() => undefined));
      if (!wanted.success) return json(res, 400, { error: "body must be {botId, app, accountId}" });
      const why = await watch.start(wanted.data);
      if (why) return json(res, 409, { error: serverLine("en", why.key, why.params), errorKey: why.key, ...(why.params ? { errorParams: why.params } : {}) });
    }
    return json(res, 200, { available: true, ...await watch.list() });
  };
}

export interface WatchAppToolDeps {
  watch(): Pick<AppWatchEngine, "tool"> | null;
  requireActive(): void;
  readBody(): Promise<unknown>;
  botId(): string;
  threadId(): string;
  /** Whose turn it is, from the harness's records. */
  turn(): CheckBackTurnFacts;
}

export function createWatchAppToolRoutes(deps: WatchAppToolDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (path !== "/api/internal/watch-app") return PASS;
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    deps.requireActive();
    const ask = askSchema.safeParse(await deps.readBody()), watch = deps.watch(), turn = deps.turn();
    if (!ask.success) return json(res, 400, { error: "watch_app takes action start, stop, status or rule, and optionally app, account, rule and remove." });
    if (!watch) return json(res, 404, { error: NOT_HERE });
    // Security invariant: what is watched is the owner's own, so nobody else hears of it.
    if (!turn.owned || turn.room || turn.guest) return json(res, 403, { error: "This works only in the person's own chat with you." });
    const { ok, text } = await watch.tool({ botId: deps.botId(), threadId: deps.threadId(), own: checkBackRefusal(turn) === null }, ask.data);
    return ok ? json(res, 200, { text }) : json(res, 409, { error: text });
  };
}
