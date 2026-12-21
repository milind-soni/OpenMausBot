import { recallHindsightTool, reflectHindsight, retainHindsightTool, type HindsightToolResult, type HindsightUse } from "../hindsight/hindsight.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export interface InternalHindsightRouteDeps {
  readBody(): Promise<unknown>;
  /** How to call Hindsight for this conversation (key, which bank): none while it is off, refused, or not for this place (a Team Cloud, another person's thread). */
  use(): HindsightUse | null;
  /** The bot's own bank is private chats; a room's other members must not read it through the bot, so a room gets no tools. */
  inRoom(): boolean;
  bot: { id: string; name: string; memoryEnabled?: boolean };
  /** Hindsight's HTTP API calls; tests swap them. */
  recall?(use: HindsightUse | null, args: { query?: unknown }): Promise<HindsightToolResult>;
  reflect?(use: HindsightUse | null, args: { query?: unknown }): Promise<HindsightToolResult>;
  retain?(use: HindsightUse | null, args: { content?: unknown; context?: unknown }): Promise<HindsightToolResult>;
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
    const use = deps.use();
    const { bot } = deps;
    const recall = deps.recall ?? ((u, a) => recallHindsightTool(u, bot, a));
    const reflect = deps.reflect ?? ((u, a) => reflectHindsight(u, bot, a));
    const retain = deps.retain ?? ((u, a) => retainHindsightTool(u, bot, a, new Date()));
    const result = op === "recall" ? await recall(use, args) : op === "reflect" ? await reflect(use, args) : await retain(use, args);
    return result.ok ? json(res, 200, { text: result.text }) : json(res, 400, { error: result.error });
  };
}
