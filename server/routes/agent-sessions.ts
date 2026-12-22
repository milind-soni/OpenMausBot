import type { ModelSelection } from "../contracts.ts";
import type { BotRecord, Store, TaskRecord } from "../store.ts";
import type { WireBot, WireTask } from "../../shared/wire.ts";
import { createDefaultAgentSessionRegistry } from "../agent-sessions/providers/built-in.ts";
import type { AgentSessionSource, DiscoveredSession } from "../agent-sessions/provider.ts";
import type { AgentSessionRegistry } from "../agent-sessions/registry.ts";
import type {
  AgentSessionSearchOptions,
  AgentSessionSearchResults,
  AgentSessionSearchTarget,
  CachedSummaryLookup,
} from "../agent-sessions/search-index.ts";
import { AgentSessionService } from "../agent-sessions/service.ts";
import {
  parseAgentSessionCursor,
  type AgentSessionAgent,
  type AgentSessionSort,
} from "../agent-sessions/types.ts";
import { PASS, type RouteHandler } from "./table.ts";

export type { AgentSessionSource };

export interface AgentSessionRouteDeps {
  registry?: AgentSessionRegistry;
  store: Pick<Store, "bot" | "createTask" | "importTranscript" | "patchTask"> & Partial<Pick<Store, "deleteTask">>;
  /** The requested agent's sessions on this computer, or why they cannot be imported here. */
  source(bot: BotRecord, agent?: AgentSessionAgent): AgentSessionSource | { refusal: string };
  /** Sessions a conversation already imported or resumes for `agent`; they are never offered a second time. */
  taken(agent?: AgentSessionAgent): ReadonlySet<string>;
  searchSessions?(agent: AgentSessionAgent, home: string, query: string, options: AgentSessionSearchOptions): Promise<AgentSessionSearchResults | null>;
  searchManySessions?(targets: readonly AgentSessionSearchTarget[], query: string, options: Omit<AgentSessionSearchOptions, "taken">): Promise<AgentSessionSearchResults | null>;
  warmSessionSearch?(agent: AgentSessionAgent, home: string): void;
  cachedMessageCounts?(agent: AgentSessionAgent, home: string, entries: readonly DiscoveredSession[]): Map<string, number>;
  cachedSummaries?(agent: AgentSessionAgent, home: string, entries: readonly DiscoveredSession[]): CachedSummaryLookup;
  publicBot(bot: BotRecord): WireBot;
  wireTask(task: TaskRecord, botModel: ModelSelection): WireTask;
}

export function createAgentSessionRoutes(deps: AgentSessionRouteDeps): RouteHandler {
  const registry = deps.registry ?? createDefaultAgentSessionRegistry();
  const service = new AgentSessionService({ ...deps, registry });
  const admin = (scopes: readonly string[]) => scopes.includes("admin");

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const ownerAtThisComputer = auth.kind === "loopback" && auth.trust !== "service";
    const permitted = () => {
      if (!ownerAtThisComputer) return { status: 403 as const, error: "Importing agent sessions works only in the app on the computer that runs the agent." };
      if (!admin(auth.scopes)) return { status: 403 as const, error: "Importing agent sessions requires the admin scope" };
      return null;
    };

    let match = path.match(/^\/api\/bots\/([\w-]+)\/agent-sessions$/);
    if (match && method === "GET") {
      const bot = deps.store.bot(match[1]!);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const refused = permitted();
      if (refused) return json(res, refused.status, { error: refused.error });
      const rawCursor = url.searchParams.get("cursor");
      const ftsCursor = rawCursor === null ? null : /^fts:(\d+)$/.exec(rawCursor);
      const cursor = rawCursor === null || ftsCursor ? undefined : parseAgentSessionCursor(rawCursor);
      if (cursor === null) return json(res, 400, { error: "That page marker is not valid." });
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? undefined : Number(rawLimit);
      if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) return json(res, 400, { error: "The page size must be a positive number." });
      const requestedSort = url.searchParams.get("sort");
      if (requestedSort !== null && requestedSort !== "updated" && requestedSort !== "created") {
        return json(res, 400, { error: "Sessions sort by when they were updated or when they were created." });
      }
      const sort: AgentSessionSort = requestedSort === "created" ? "created" : "updated";
      const rawAgentParams = url.searchParams.getAll("agent");
      const requestedAgents = rawAgentParams.length > 0
        ? [...new Set(rawAgentParams.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean))]
        : undefined;
      const result = await service.list(bot, {
        ...(requestedAgents !== undefined ? { agents: requestedAgents } : {}),
        query: url.searchParams.get("q")?.trim() || undefined,
        limit,
        cursor,
        ftsOffset: ftsCursor ? Math.max(0, Math.floor(Number(ftsCursor[1]))) : undefined,
        sort,
      });
      return result.ok ? json(res, result.status, result.body) : json(res, result.status, { error: result.error });
    }

    match = path.match(/^\/api\/bots\/([\w-]+)\/agent-sessions\/counts$/);
    if (match && method === "GET") {
      const bot = deps.store.bot(match[1]!);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const refused = permitted();
      if (refused) return json(res, refused.status, { error: refused.error });
      const rawIds = (url.searchParams.get("ids") ?? "").split(",");
      const result = await service.countMessages(bot, url.searchParams.get("agent"), rawIds);
      return result.ok ? json(res, result.status, result.body) : json(res, result.status, { error: result.error });
    }

    match = path.match(/^\/api\/bots\/([\w-]+)\/agent-sessions\/import$/);
    if (match && method === "POST") {
      const bot = deps.store.bot(match[1]!);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const refused = permitted();
      if (refused) return json(res, refused.status, { error: refused.error });
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.sessionId !== "string" || typeof body.agent !== "string") {
        return json(res, 400, { error: "Provide the session's agent and ID." });
      }
      const result = await service.importSession(bot, body.agent, body.sessionId);
      return result.ok ? json(res, result.status, result.body) : json(res, result.status, { error: result.error });
    }

    return PASS;
  };
}
