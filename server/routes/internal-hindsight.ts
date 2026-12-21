import type { HindsightToolResult } from "../hindsight/hindsight.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export interface InternalHindsightRouteDeps {
  readBody(): Promise<unknown>;
  /** Hindsight's key for this conversation: none while it is off, refused, or not for this place (a Team Cloud, another person's thread). */
  key(): string | null;
  /** The bot's own bank is private chats; a room's other members must not read it through the bot, so a room gets no tools. */
  inRoom(): boolean;
  bot: { id: string; name: string; memoryEnabled?: boolean };
  recall(key: string | null, args: { query?: unknown; budget?: unknown }): Promise<HindsightToolResult>;
  reflect(key: string | null, args: { query?: unknown; budget?: unknown }): Promise<HindsightToolResult>;
  retain(key: string | null, args: { content?: unknown; context?: unknown }): Promise<HindsightToolResult>;
}

const OPS = new Set(["recall", "reflect", "retain"]);

/** hindsight_recall, hindsight_reflect and hindsight_retain: the bot's own bank over Hindsight's HTTP API. */
export function createInternalHindsightRoutes(deps: InternalHindsightRouteDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    const op = path.startsWith("/api/internal/hindsight/") ? path.slice("/api/internal/hindsight/".length) : "";
    if (method !== "POST" || !OPS.has(op)) return PASS;
    if (deps.inRoom()) return json(res, 403, { error: "Hindsight memory isn't used in rooms: it holds this bot's private chats. Use it in a one-to-one chat." });
    const raw = await deps.readBody();
    const args = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const key = deps.key();
    const result = op === "recall" ? await deps.recall(key, args) : op === "reflect" ? await deps.reflect(key, args) : await deps.retain(key, args);
    return result.ok ? json(res, 200, { text: result.text }) : json(res, 400, { error: result.error });
  };
}
