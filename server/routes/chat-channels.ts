import type { ChannelAllowlist, ChannelPlatform } from "../channels/adapter.ts";
import type { ChannelRuntime } from "../channels/runtime.ts";
import type { ChannelPolicyPatch } from "../channels/store.ts";
import type { Store } from "../store.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const BOT_CHANNELS = /^\/api\/bots\/([\w-]{1,128})\/channels(?:\/(discord))?$/;
const MAX_ALLOWLIST = 500;

export interface ChatChannelRouteDeps {
  store: Pick<Store, "bot">;
  runtime: Pick<ChannelRuntime, "accounts" | "connect" | "configure" | "disconnect">;
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_ALLOWLIST && value.every((item) => typeof item === "string");
}

function parseAllowlist(value: unknown): { ok: true; value: Partial<ChannelAllowlist> } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: {} };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "allowlist must be an object" };
  const input = value as Record<string, unknown>;
  if (input.chats !== undefined && !isStringList(input.chats)) return { ok: false, error: "allowlist.chats must be a list of ids" };
  if (input.users !== undefined && !isStringList(input.users)) return { ok: false, error: "allowlist.users must be a list of ids" };
  if (input.guilds !== undefined && !isStringList(input.guilds)) return { ok: false, error: "allowlist.guilds must be a list of ids" };
  return {
    ok: true,
    value: {
      ...(input.chats !== undefined ? { chats: input.chats } : {}),
      ...(input.users !== undefined ? { users: input.users } : {}),
      ...(input.guilds !== undefined ? { guilds: input.guilds } : {}),
    },
  };
}

function parsePolicy(body: unknown): { ok: true; value: ChannelPolicyPatch } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "body must be an object" };
  const input = body as Record<string, unknown>;
  if (input.requireMention !== undefined && typeof input.requireMention !== "boolean") return { ok: false, error: "requireMention must be true or false" };
  const allowlist = parseAllowlist(input.allowlist);
  if (!allowlist.ok) return allowlist;
  if (input.allowlist === undefined && input.requireMention === undefined) return { ok: false, error: "nothing to change" };
  return {
    ok: true,
    value: {
      ...(input.allowlist !== undefined ? { allowlist: allowlist.value } : {}),
      ...(input.requireMention !== undefined ? { requireMention: input.requireMention as boolean } : {}),
    },
  };
}

/** Per-bot Discord connections. Security: not in CLIENT_ALLOW, so only an admin session or the owner's
 * loopback reaches it; the handler repeats that check for direct callers and never returns a stored token. */
export function createChatChannelRoutes(deps: ChatChannelRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = BOT_CHANNELS.exec(path);
    if (!match) return PASS;
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "forbidden: this session lacks the admin scope" });
    const botId = match[1]!;
    const platform = match[2] as ChannelPlatform | undefined;
    if (!deps.store.bot(botId)) return json(res, 404, userError("serverError.bot.missing"));
    res.setHeader("cache-control", "private, no-store");

    if (!platform) {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      return json(res, 200, { channels: deps.runtime.accounts(botId) });
    }

    if (method === "PUT") {
      const body = await readBody(req) as { token?: unknown } | null;
      if (!body || typeof body.token !== "string" || !body.token.trim()) return json(res, 400, { error: "Enter a bot token." });
      const result = await deps.runtime.connect(botId, platform, body.token);
      if (!result.ok) {
        return json(res, result.error.retryable ? 502 : 400, {
          error: result.error.message,
          ...(result.error.code === undefined ? {} : { code: result.error.code }),
          retryable: result.error.retryable,
          channel: result.view,
        });
      }
      return json(res, 200, { channel: result.view });
    }

    if (method === "PATCH") {
      const parsed = parsePolicy(await readBody(req));
      if (!parsed.ok) return json(res, 400, { error: parsed.error });
      try {
        return json(res, 200, { channel: deps.runtime.configure(botId, platform, parsed.value) });
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : "Invalid channel policy" });
      }
    }

    if (method === "DELETE") return json(res, 200, { channel: await deps.runtime.disconnect(botId, platform) });
    return PASS;
  };
}
