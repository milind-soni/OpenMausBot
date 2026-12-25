import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { widensConnectorScopes, type ConnectorScopes } from "../../shared/connector-scopes.ts";
import type { ConnectorToolGrant, WireBot } from "../../shared/wire.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import { refusalFor } from "../host/bot-access-gate.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotConnectorAccessPatch } from "../bot-connector-access.ts";
import type { BotRecord, Store } from "../store.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const APPLY = "/api/bots/access/bulk-apply";
const UNDO = "/api/bots/access/bulk-undo";
const MAX_TARGETS = 100;
const UNDO_MS = 5 * 60_000;
const MAX_UNDO_RECORDS = 100;

type Snapshot = {
  composio: boolean | null;
  connectorScopes: ConnectorScopes | null;
  connectorTools: Record<string, ConnectorToolGrant> | null;
};

type UndoRecord = { expiresAt: number; entries: Array<{ id: string; before: Snapshot; after: Snapshot }> };

export interface BotAccessBulkRouteDeps {
  store: Pick<Store, "bot" | "patchBotsConnectorAccess">;
  levelOf(auth: RequestAuth, botId: string): "none" | "view" | "chat" | "edit";
  wireBot(bot: BotRecord): WireBot;
  record?(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  now?(): number;
}

const clone = <T>(value: T): T => structuredClone(value);

function snapshot(bot: BotRecord): Snapshot {
  return {
    composio: bot.composio === undefined ? null : bot.composio,
    connectorScopes: bot.connectorScopes ? clone(bot.connectorScopes) : null,
    connectorTools: bot.connectorTools ? clone(bot.connectorTools) : null,
  };
}

function patchOf(value: Snapshot): BotConnectorAccessPatch {
  return {
    composio: value.composio,
    connectorScopes: value.connectorScopes ? clone(value.connectorScopes) : null,
    connectorTools: value.connectorTools ? clone(value.connectorTools) : null,
  };
}

function widensTools(previous: Record<string, ConnectorToolGrant> | null, next: Record<string, ConnectorToolGrant> | null): boolean {
  if (!previous) return false;
  if (!next) return true;
  return Object.entries(next).some(([slug, grant]) => {
    const before = previous[slug];
    if (!before) return true;
    if (before.tools === "*") return false;
    if (grant.tools === "*") return true;
    return grant.tools.some((tool) => !before.tools.includes(tool));
  });
}

function widens(before: Snapshot, after: Snapshot): boolean {
  const composioWidens = before.composio === false && after.composio !== false;
  return composioWidens
    || widensConnectorScopes(before.connectorScopes ?? undefined, after.connectorScopes ?? undefined)
    || widensTools(before.connectorTools, after.connectorTools);
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_TARGETS) return null;
  if (!value.every((item): item is string => typeof item === "string" && /^[\w-]{1,128}$/u.test(item))) return null;
  return [...new Set(value)];
}

export function createBotAccessBulkRoutes(deps: BotAccessBulkRouteDeps): RouteHandler {
  const undos = new Map<string, UndoRecord>();
  const now = deps.now ?? Date.now;
  const prune = () => {
    const at = now();
    for (const [token, record] of undos) if (record.expiresAt <= at) undos.delete(token);
    while (undos.size >= MAX_UNDO_RECORDS) undos.delete(undos.keys().next().value!);
  };
  const editable = (auth: RequestAuth, bot: BotRecord) => deps.levelOf(auth, bot.id) === "edit";
  /** Security: the path names no bot, so the check every other bot route passes first is made here. A bot hidden from the
   * caller is answered as one that does not exist, before anything could name it. */
  const shown = (auth: RequestAuth, id: string): BotRecord | null => {
    const bot = deps.store.bot(id);
    return bot && deps.levelOf(auth, id) !== "none" ? bot : null;
  };
  const recordRows = (
    auth: RequestAuth,
    action: string,
    entries: ReadonlyArray<{ bot: BotRecord; before: Snapshot; after: Snapshot }>,
  ) => {
    for (const entry of entries) {
      deps.record?.(auth, {
        category: "bot",
        action,
        target: { kind: "bot", id: entry.bot.id, name: entry.bot.name },
        before: { connectorAccess: entry.before },
        after: { connectorAccess: entry.after },
      });
    }
  };

  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (method !== "POST" || (path !== APPLY && path !== UNDO)) return PASS;

    if (path === UNDO) {
      const body = await readBody(req) as { token?: unknown };
      if (typeof body.token !== "string" || !body.token) return json(res, 400, { error: "token must be the value from the bulk update" });
      const undo = undos.get(body.token);
      if (!undo) return json(res, 404, { error: "That Undo is no longer available." });
      if (undo.expiresAt <= now()) {
        undos.delete(body.token);
        return json(res, 410, { error: "That Undo has expired." });
      }
      const bots = undo.entries.flatMap((entry) => {
        const bot = deps.store.bot(entry.id);
        return bot ? [bot] : [];
      });
      if (bots.length !== undo.entries.length || bots.some((bot) => !editable(auth, bot))) {
        return json(res, 403, { error: "Every bot in this Undo must still exist and be editable." });
      }
      if (undo.entries.some((entry) => !isDeepStrictEqual(snapshot(deps.store.bot(entry.id)!), entry.after))) {
        return json(res, 409, { error: "Access changed after that bulk update. Reload the bots before trying Undo." });
      }
      const restored = deps.store.patchBotsConnectorAccess(undo.entries.map((entry) => ({ id: entry.id, patch: patchOf(entry.before) })));
      undos.delete(body.token);
      recordRows(auth, "bot.access.bulk-undo", restored.map((bot) => {
        const entry = undo.entries.find((candidate) => candidate.id === bot.id)!;
        return { bot, before: entry.after, after: entry.before };
      }));
      return json(res, 200, { bots: restored.map((bot) => deps.wireBot(bot)), restored: restored.length });
    }

    const body = await readBody(req) as { sourceBotId?: unknown; targetBotIds?: unknown; confirmWiden?: unknown };
    if (typeof body.sourceBotId !== "string" || !/^[\w-]{1,128}$/u.test(body.sourceBotId)) {
      return json(res, 400, { error: "sourceBotId must name one bot" });
    }
    const targets = stringList(body.targetBotIds);
    if (!targets) return json(res, 400, { error: `targetBotIds must list 1 to ${MAX_TARGETS} bots` });
    if (targets.includes(body.sourceBotId)) return json(res, 400, { error: "The source bot cannot also be a target." });
    const source = shown(auth, body.sourceBotId);
    const bots = targets.map((id) => shown(auth, id));
    if (!source || bots.some((bot) => !bot)) return json(res, 404, userError("serverError.bot.missing"));
    if (!editable(auth, source)) return json(res, 403, refusalFor(source.name, "edit"));
    const read = bots as BotRecord[];
    if (read.some((bot) => !editable(auth, bot))) {
      const refused = read.find((bot) => !editable(auth, bot))!;
      return json(res, 403, refusalFor(refused.name, "edit"));
    }
    const after = snapshot(source);
    const changed = read
      .map((bot) => ({ bot, before: snapshot(bot) }))
      .filter((entry) => !isDeepStrictEqual(entry.before, after))
      .map((entry) => ({ ...entry, after }));
    const widening = changed.filter((entry) => widens(entry.before, entry.after)).map((entry) => ({ id: entry.bot.id, name: entry.bot.name }));
    if (widening.length && body.confirmWiden !== true) {
      return json(res, 409, {
        error: `This copy gives ${widening.map((bot) => bot.name).join(", ")} more connected-app access. Confirm it once to continue.`,
        code: "confirm_widen",
        widening,
      });
    }
    if (!changed.length) return json(res, 200, { bots: [], changed: 0, undoToken: null });
    const updated = deps.store.patchBotsConnectorAccess(changed.map((entry) => ({ id: entry.bot.id, patch: patchOf(after) })));
    const token = randomBytes(24).toString("base64url");
    prune();
    undos.set(token, { expiresAt: now() + UNDO_MS, entries: changed.map((entry) => ({ id: entry.bot.id, before: entry.before, after })) });
    recordRows(auth, "bot.access.bulk-apply", updated.map((bot) => {
      const entry = changed.find((candidate) => candidate.bot.id === bot.id)!;
      return { bot, before: entry.before, after };
    }));
    return json(res, 200, { bots: updated.map((bot) => deps.wireBot(bot)), changed: updated.length, undoToken: token });
  };
}
