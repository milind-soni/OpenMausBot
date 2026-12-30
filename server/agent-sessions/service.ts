import type { TaskResponse, WireBot, WireTask } from "../../shared/wire.ts";
import { validateBotCwd } from "../bot-cwd.ts";
import { newId, type ModelSelection } from "../contracts.ts";
import type { BotRecord, Store, TaskRecord } from "../store.ts";
import { isUsableFolder, LruCache, normalizeNfcFast, yieldToEventLoop } from "./io.ts";
import { agentSessionWorkerPool, canUseWorkerPool, canUseWorkerPoolForSummaries } from "./worker-pool.ts";
import type { AgentSessionProvider, AgentSessionSource, DiscoveredSession } from "./provider.ts";
import type { AgentSessionRegistry } from "./registry.ts";
import type {
  AgentSessionSearchOptions,
  AgentSessionSearchResults,
  AgentSessionSearchTarget,
  CachedSummaryLookup,
} from "./search-index.ts";
import {
  AGENT_SESSION_LIST_LIMIT,
  AGENT_SESSION_MAX_BYTES,
  formatAgentSessionCursor,
  type AgentSessionAgent,
  type AgentSessionCursor,
  type AgentSessionDescriptor,
  type AgentSessionList,
  type AgentSessionListOptions,
  type AgentSessionMessage,
  type AgentSessionNonNativeReason,
  type AgentSessionSort,
  type AgentSessionSummary,
  type AgentSessionSummaryDraft,
} from "./types.ts";

const SUMMARY_YIELD_INTERVAL_MS = 6;
const SUMMARY_CONCURRENCY = 16;
const COUNT_CACHE_ENTRIES = 4096;
const SUMMARY_CACHE_ENTRIES = 8192;

const summaryCache = new LruCache<string, {
  updatedAt: number;
  size: number;
  sidecarStamp: string;
  summary: AgentSessionSummaryDraft | null;
}>(SUMMARY_CACHE_ENTRIES);

function matchesSummaryQuery(summary: AgentSessionSummaryDraft, query: string): boolean {
  const searchable = normalizeNfcFast([
    summary.id, summary.title, summary.preview, summary.model ?? "", summary.cwd ?? "",
    ...(summary.searchableExtras ?? []),
  ].join("\n")).toLowerCase();
  return searchable.includes(query);
}

async function resolveProviderSummaries(
  provider: AgentSessionProvider<any>,
  home: string,
  taken: ReadonlySet<string>,
  query: string,
  cachedSummaries?: (entries: readonly DiscoveredSession[]) => CachedSummaryLookup,
): Promise<AgentSessionSummaryDraft[]> {
  const entries = await provider.discover(home);
  if (!entries.length) return [];
  const cached = cachedSummaries?.(entries);
  const matched: AgentSessionSummaryDraft[] = [];
  const uncached: DiscoveredSession[] = [];
  const useSummaryCache = canUseWorkerPool(provider, 24);
  const keyPrefix = useSummaryCache ? `${provider.id}\0${home}\0` : "";

  for (const entry of entries) {
    if (taken.has(entry.id) || cached?.excluded.has(entry.id)) continue;
    const hit = cached?.summaries.get(entry.id);
    if (hit) {
      if (!query || matchesSummaryQuery(hit, query)) matched.push(hit);
      continue;
    }
    if (useSummaryCache) {
      const mem = summaryCache.get(`${keyPrefix}${entry.id}`);
      if (mem && mem.updatedAt === entry.updatedAt && mem.size === entry.size && mem.sidecarStamp === entry.sidecarStamp) {
        if (mem.summary && (!query || matchesSummaryQuery(mem.summary, query))) matched.push(mem.summary);
        continue;
      }
    }
    uncached.push(entry);
  }

  if (uncached.length > 0) {
    let workerSummaries: Array<AgentSessionSummaryDraft | null> | null = null;
    if (canUseWorkerPoolForSummaries(provider, uncached.length)) {
      workerSummaries = await agentSessionWorkerPool.readSummaries(provider.id, home, uncached);
    }
    if (workerSummaries) {
      for (let i = 0; i < uncached.length; i += 1) {
        const entry = uncached[i]!;
        const summary = workerSummaries[i] ?? null;
        if (useSummaryCache) {
          summaryCache.set(`${keyPrefix}${entry.id}`, {
            updatedAt: entry.updatedAt,
            size: entry.size,
            sidecarStamp: entry.sidecarStamp,
            summary,
          });
        }
        if (summary && (!query || matchesSummaryQuery(summary, query))) matched.push(summary);
      }
    } else {
      let cursor = 0;
      let lastYieldAt = performance.now();
      const workers = Math.min(SUMMARY_CONCURRENCY, uncached.length);
      await Promise.all(Array.from({ length: workers }, async () => {
        for (;;) {
          const index = cursor;
          cursor += 1;
          if (index >= uncached.length) break;
          if (performance.now() - lastYieldAt >= SUMMARY_YIELD_INTERVAL_MS) {
            await yieldToEventLoop();
            lastYieldAt = performance.now();
          }
          const entry = uncached[index]!;
          const summary = await provider.readSummary(home, entry);
          if (useSummaryCache) {
            summaryCache.set(`${keyPrefix}${entry.id}`, {
              updatedAt: entry.updatedAt,
              size: entry.size,
              sidecarStamp: entry.sidecarStamp,
              summary,
            });
          }
          if (summary && (!query || matchesSummaryQuery(summary, query))) {
            matched.push(summary);
          }
        }
      }));
    }
  }
  return matched;
}

export interface AgentSessionListPage extends AgentSessionList {
  native: boolean;
  nonNativeReason?: AgentSessionNonNativeReason;
  agentMeta?: Record<string, { native: boolean; nonNativeReason?: AgentSessionNonNativeReason }>;
  agents: AgentSessionDescriptor[];
}

export type AgentSessionServiceResult<T> =
  | { ok: true; status: number; body: T }
  | { ok: false; status: number; error: string };

export interface AgentSessionServiceDeps {
  registry: AgentSessionRegistry;
  store: Pick<Store, "bot" | "createTask" | "importTranscript" | "patchTask"> & Partial<Pick<Store, "deleteTask">>;
  source(bot: BotRecord, agent?: AgentSessionAgent): AgentSessionSource | { refusal: string };
  taken(agent?: AgentSessionAgent): ReadonlySet<string>;
  searchSessions?(agent: AgentSessionAgent, home: string, query: string, options: AgentSessionSearchOptions): Promise<AgentSessionSearchResults | null>;
  searchManySessions?(targets: readonly AgentSessionSearchTarget[], query: string, options: Omit<AgentSessionSearchOptions, "taken">): Promise<AgentSessionSearchResults | null>;
  warmSessionSearch?(agent: AgentSessionAgent, home: string): void;
  cachedMessageCounts?(agent: AgentSessionAgent, home: string, entries: readonly DiscoveredSession[]): Map<string, number>;
  cachedSummaries?(agent: AgentSessionAgent, home: string, entries: readonly DiscoveredSession[]): CachedSummaryLookup;
  publicBot(bot: BotRecord): WireBot;
  wireTask(task: TaskRecord, botModel: ModelSelection): WireTask;
}

/**
 * Template-method listing pipeline shared by every AgentSessionProvider:
 * discover → filter taken/summary/query → compute project totals → sort → cursor slice → validate folder.
 */
export async function listProviderSessions(
  provider: AgentSessionProvider<any>,
  home: string,
  options: AgentSessionListOptions & {
    cachedSummaries?: (entries: readonly DiscoveredSession[]) => CachedSummaryLookup;
  } = {},
): Promise<AgentSessionList> {
  const limit = Math.min(AGENT_SESSION_LIST_LIMIT, Math.max(1, Math.floor(options.limit ?? AGENT_SESSION_LIST_LIMIT)));
  const taken = options.taken ?? new Set<string>();
  const cursor = options.cursor;
  const query = normalizeNfcFast(options.query?.trim() ?? "").toLowerCase().slice(0, 200);
  const sort: AgentSessionSort = options.sort === "created" ? "created" : "updated";
  const matched = await resolveProviderSummaries(provider, home, taken, query, options.cachedSummaries);

  const projectTotals = new Map<string, number>();
  for (const item of matched) {
    projectTotals.set(item.projectKey, (projectTotals.get(item.projectKey) ?? 0) + 1);
  }
  const keyOf = (item: AgentSessionSummaryDraft) => (sort === "created" ? item.createdAt : item.updatedAt);
  matched.sort((a, b) => keyOf(b) - keyOf(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const start = cursor
    ? matched.findIndex((item) => {
      const key = keyOf(item);
      return key < cursor.at || (key === cursor.at && item.id > cursor.id);
    })
    : 0;
  const from = start < 0 ? matched.length : start;
  const page = matched.slice(from, from + limit);
  const more = from + page.length < matched.length;
  const folderCache = new Map<string, boolean>();
  const folderMissing = (cwd: string | null): boolean => {
    if (!cwd) return true;
    let usable = folderCache.get(cwd);
    if (usable === undefined) {
      usable = isUsableFolder(cwd);
      folderCache.set(cwd, usable);
    }
    return !usable;
  };
  const sessions: AgentSessionSummary[] = page.map((item) => ({
    agent: provider.id,
    id: item.id,
    title: item.title,
    preview: item.preview,
    previewRole: item.previewRole,
    model: item.model,
    cwd: item.cwd,
    folderName: item.folderName,
    folderMissing: folderMissing(item.cwd),
    projectKey: item.projectKey,
    projectSessions: projectTotals.get(item.projectKey) ?? 1,
    updatedAt: item.updatedAt,
    createdAt: item.createdAt,
    ...(item.messageCount !== undefined ? { messageCount: item.messageCount } : {}),
  }));
  const last = page.at(-1);
  return {
    sessions,
    more,
    nextCursor: more && last ? formatAgentSessionCursor({ at: keyOf(last), id: last.id }) : null,
    total: matched.length,
  };
}

async function listMultipleProviderSessions(
  targets: ReadonlyArray<{
    source: AgentSessionSource;
    provider: AgentSessionProvider<any>;
    taken: ReadonlySet<string>;
    cachedSummaries?: (entries: readonly DiscoveredSession[]) => CachedSummaryLookup;
  }>,
  options: Omit<AgentSessionListOptions, "taken"> = {},
): Promise<AgentSessionList> {
  const limit = Math.min(AGENT_SESSION_LIST_LIMIT, Math.max(1, Math.floor(options.limit ?? AGENT_SESSION_LIST_LIMIT)));
  const cursor = options.cursor;
  const query = normalizeNfcFast(options.query?.trim() ?? "").toLowerCase().slice(0, 200);
  const sort: AgentSessionSort = options.sort === "created" ? "created" : "updated";
  const perTarget = await Promise.all(
    targets.map(async (target) => ({
      agent: target.provider.id,
      summaries: await resolveProviderSummaries(
        target.provider,
        target.source.home,
        target.taken,
        query,
        target.cachedSummaries,
      ),
    })),
  );
  const matched: Array<{ agent: AgentSessionAgent; groupKey: string; summary: AgentSessionSummaryDraft }> = [];
  for (const { agent, summaries } of perTarget) {
    for (const summary of summaries) {
      matched.push({
        agent,
        groupKey: summary.cwd ?? `${agent}:${summary.projectKey}`,
        summary,
      });
    }
  }

  const projectTotals = new Map<string, number>();
  for (const item of matched) {
    projectTotals.set(item.groupKey, (projectTotals.get(item.groupKey) ?? 0) + 1);
  }
  const keyOf = (item: { summary: AgentSessionSummaryDraft }) => (sort === "created" ? item.summary.createdAt : item.summary.updatedAt);
  matched.sort((a, b) => {
    const diff = keyOf(b) - keyOf(a);
    if (diff) return diff;
    if (a.summary.id !== b.summary.id) return a.summary.id < b.summary.id ? -1 : 1;
    return a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0;
  });

  const start = cursor
    ? matched.findIndex((item) => {
      const key = keyOf(item);
      if (key < cursor.at) return true;
      if (key > cursor.at) return false;
      if (item.summary.id > cursor.id) return true;
      if (item.summary.id < cursor.id) return false;
      return cursor.agent !== undefined && item.agent > cursor.agent;
    })
    : 0;
  const from = start < 0 ? matched.length : start;
  const page = matched.slice(from, from + limit);
  const more = from + page.length < matched.length;
  const folderCache = new Map<string, boolean>();
  const folderMissing = (cwd: string | null): boolean => {
    if (!cwd) return true;
    let usable = folderCache.get(cwd);
    if (usable === undefined) {
      usable = isUsableFolder(cwd);
      folderCache.set(cwd, usable);
    }
    return !usable;
  };
  const sessions: AgentSessionSummary[] = page.map(({ agent, groupKey, summary }) => ({
    agent,
    id: summary.id,
    title: summary.title,
    preview: summary.preview,
    previewRole: summary.previewRole,
    model: summary.model,
    cwd: summary.cwd,
    folderName: summary.folderName,
    folderMissing: folderMissing(summary.cwd),
    projectKey: groupKey,
    projectSessions: projectTotals.get(groupKey) ?? 1,
    updatedAt: summary.updatedAt,
    createdAt: summary.createdAt,
    ...(summary.messageCount !== undefined ? { messageCount: summary.messageCount } : {}),
  }));
  const last = page.at(-1);
  return {
    sessions,
    more,
    nextCursor: more && last ? formatAgentSessionCursor({ at: keyOf(last), id: last.summary.id, agent: last.agent }) : null,
    total: matched.length,
  };
}

const sharedCountCache = new LruCache<string, { updatedAt: number; size: number; sidecarStamp: string; count: number | null }>(COUNT_CACHE_ENTRIES);

/** Standalone count helper shared by providers and service. */
export async function countProviderSessionMessages(
  provider: AgentSessionProvider<any>,
  home: string,
  ids: readonly string[],
  options: {
    taken?: ReadonlySet<string>;
    cachedCounts?: (entries: readonly DiscoveredSession[]) => Map<string, number>;
  } = {},
): Promise<Record<string, number | null>> {
  const discovered = await provider.discover(home);
  const byId = new Map(discovered.map((entry) => [entry.id, entry]));
  const wanted = [...new Set(ids.map((id) => provider.normalizeSessionId(id)))]
    .filter((id) => provider.isValidSessionId(id))
    .slice(0, 50);
  const presentEntries = wanted.flatMap((id) => {
    const entry = byId.get(id);
    return entry && !options.taken?.has(id) ? [entry] : [];
  });
  const indexHits = options.cachedCounts?.(presentEntries) ?? new Map<string, number>();
  const counts: Record<string, number | null> = {};

  for (const id of wanted) {
    const entry = byId.get(id);
    if (!entry || entry.size > AGENT_SESSION_MAX_BYTES || options.taken?.has(id)) {
      counts[id] = null;
      continue;
    }
    const indexHit = indexHits.get(id);
    if (indexHit !== undefined) {
      counts[id] = indexHit;
      continue;
    }
    const cacheKey = `${provider.id}\0${home}\0${id}`;
    const cached = sharedCountCache.get(cacheKey);
    if (
      cached
      && cached.updatedAt === entry.updatedAt
      && cached.size === entry.size
      && cached.sidecarStamp === entry.sidecarStamp
    ) {
      counts[id] = cached.count;
      continue;
    }
    await yieldToEventLoop();
    const read = await provider.readTranscript(home, id, { entry, textOnly: true });
    const count = read.ok ? read.session.messages.filter((message) => message.kind === "text").length : read.reason === "empty" ? 0 : null;
    if (read.ok || read.reason !== "unreadable") {
      sharedCountCache.set(cacheKey, { updatedAt: entry.updatedAt, size: entry.size, sidecarStamp: entry.sidecarStamp, count });
    }
    counts[id] = count;
  }
  return counts;
}

/** Facade orchestrating discovery, full-text search, cached counting, and atomic/locked session imports. */
export class AgentSessionService {
  private readonly deps: AgentSessionServiceDeps;
  private readonly inFlightImports = new Set<string>();

  constructor(deps: AgentSessionServiceDeps) {
    this.deps = deps;
  }

  private resolveRequested(bot: BotRecord, rawAgent: string | null | undefined): { source: AgentSessionSource; provider: AgentSessionProvider<any> } | { error: string } {
    if (rawAgent !== null && rawAgent !== undefined && !this.deps.registry.has(rawAgent)) {
      return { error: "That agent is not supported." };
    }
    const resolved = this.deps.source(bot, rawAgent ?? undefined);
    if ("refusal" in resolved) return { error: resolved.refusal };
    const provider = this.deps.registry.get(resolved.agent);
    if (!provider) return { error: "That agent is not supported." };
    return { source: resolved, provider };
  }

  async list(
    bot: BotRecord,
    params: {
      agent?: string | null;
      agents?: readonly string[] | null;
      query?: string;
      limit?: number;
      cursor?: AgentSessionCursor;
      ftsOffset?: number;
      sort: AgentSessionSort;
    },
  ): Promise<AgentSessionServiceResult<AgentSessionListPage>> {
    const agents = this.deps.registry.descriptors();
    const resolvedList: Array<{ source: AgentSessionSource; provider: AgentSessionProvider<any> }> = [];
    if (params.agents !== undefined && params.agents !== null) {
      if (params.agents.length === 0) {
        const probe = this.resolveRequested(bot, undefined);
        if ("error" in probe) return { ok: false, status: 400, error: probe.error };
        return {
          ok: true,
          status: 200,
          body: {
            sessions: [],
            more: false,
            nextCursor: null,
            total: 0,
            native: probe.source.native,
            ...(probe.source.nonNativeReason ? { nonNativeReason: probe.source.nonNativeReason } : {}),
            agents,
          },
        };
      }
      const seen = new Set<string>();
      for (const requested of params.agents) {
        if (seen.has(requested)) continue;
        seen.add(requested);
        const resolved = this.resolveRequested(bot, requested);
        if ("error" in resolved) return { ok: false, status: 400, error: resolved.error };
        resolvedList.push(resolved);
      }
    } else {
      const resolved = this.resolveRequested(bot, params.agent);
      if ("error" in resolved) return { ok: false, status: 400, error: resolved.error };
      resolvedList.push(resolved);
    }

    const agentMeta: Record<string, { native: boolean; nonNativeReason?: AgentSessionNonNativeReason }> = {};
    for (const { source } of resolvedList) {
      agentMeta[source.agent] = {
        native: source.native,
        ...(source.nonNativeReason ? { nonNativeReason: source.nonNativeReason } : {}),
      };
    }
    const allNative = resolvedList.every(({ source }) => source.native);
    const firstReason =
      resolvedList.find(({ source }) => source.nonNativeReason === "cross-agent")?.source.nonNativeReason
      ?? resolvedList.find(({ source }) => source.nonNativeReason)?.source.nonNativeReason;
    const meta = {
      native: allNative,
      ...(firstReason ? { nonNativeReason: firstReason } : {}),
      agentMeta,
      agents,
    };

    if (resolvedList.length === 1) {
      const { source, provider } = resolvedList[0]!;
      if (params.query && this.deps.searchSessions && (params.ftsOffset !== undefined || params.cursor === undefined)) {
        const offset = params.ftsOffset ?? 0;
        const found = await this.deps.searchSessions(source.agent, source.home, params.query, {
          taken: this.deps.taken(source.agent),
          limit: params.limit ?? AGENT_SESSION_LIST_LIMIT,
          offset,
          sort: params.sort,
        });
        if (found) {
          const more = offset + found.sessions.length < found.total;
          return {
            ok: true,
            status: 200,
            body: {
              sessions: found.sessions,
              more,
              nextCursor: more ? `fts:${offset + found.sessions.length}` : null,
              total: found.total,
              ...meta,
            },
          };
        }
        if (offset > 0) {
          return { ok: false, status: 503, error: "Session search is temporarily unavailable. Try again." };
        }
      }

      const listed = await listProviderSessions(provider, source.home, {
        taken: this.deps.taken(source.agent),
        limit: params.limit,
        cursor: params.cursor,
        query: params.query,
        sort: params.sort,
        cachedSummaries: this.deps.cachedSummaries
          ? (entries) => this.deps.cachedSummaries!(source.agent, source.home, entries)
          : undefined,
      });
      if (!params.query && this.deps.warmSessionSearch) {
        const warm = this.deps.warmSessionSearch;
        setTimeout(() => warm(source.agent, source.home), 0);
      }
      return { ok: true, status: 200, body: { ...listed, ...meta } };
    }

    if (params.query && (params.ftsOffset !== undefined || params.cursor === undefined)) {
      const offset = params.ftsOffset ?? 0;
      const limit = Math.min(AGENT_SESSION_LIST_LIMIT, Math.max(1, Math.floor(params.limit ?? AGENT_SESSION_LIST_LIMIT)));
      let found: AgentSessionSearchResults | null = null;
      if (this.deps.searchManySessions) {
        found = await this.deps.searchManySessions(
          resolvedList.map(({ source }) => ({
            agent: source.agent,
            home: source.home,
            taken: this.deps.taken(source.agent),
          })),
          params.query,
          { limit, offset, sort: params.sort },
        );
      } else if (this.deps.searchSessions) {
        const each = await Promise.all(
          resolvedList.map(({ source }) =>
            this.deps.searchSessions!(source.agent, source.home, params.query!, {
              taken: this.deps.taken(source.agent),
              limit: Math.min(AGENT_SESSION_LIST_LIMIT, offset + limit),
              offset: 0,
              sort: params.sort,
            }),
          ),
        );
        if (each.every((result): result is AgentSessionSearchResults => result !== null)) {
          const merged = each.flatMap((result) => result.sessions);
          const total = each.reduce((sum, result) => sum + result.total, 0);
          const groupCounts = new Map<string, number>();
          const keyed = merged.map((session) => {
            const key = session.cwd ?? `${session.agent}:${session.projectKey}`;
            groupCounts.set(key, (groupCounts.get(key) ?? 0) + 1);
            return { ...session, projectKey: key };
          });
          keyed.sort((a, b) => {
            const diff = params.sort === "created" ? b.createdAt - a.createdAt : b.updatedAt - a.updatedAt;
            return diff || a.id.localeCompare(b.id) || a.agent.localeCompare(b.agent);
          });
          found = {
            total,
            sessions: keyed.slice(offset, offset + limit).map((session) => ({
              ...session,
              projectSessions: groupCounts.get(session.projectKey) ?? session.projectSessions,
            })),
          };
        }
      }
      if (found) {
        const more = offset + found.sessions.length < found.total;
        return {
          ok: true,
          status: 200,
          body: {
            sessions: found.sessions,
            more,
            nextCursor: more ? `fts:${offset + found.sessions.length}` : null,
            total: found.total,
            ...meta,
          },
        };
      }
      if (offset > 0) {
        return { ok: false, status: 503, error: "Session search is temporarily unavailable. Try again." };
      }
    }

    const listed = await listMultipleProviderSessions(
      resolvedList.map(({ source, provider }) => ({
        source,
        provider,
        taken: this.deps.taken(source.agent),
        cachedSummaries: this.deps.cachedSummaries
          ? (entries) => this.deps.cachedSummaries!(source.agent, source.home, entries)
          : undefined,
      })),
      {
        limit: params.limit,
        cursor: params.cursor,
        query: params.query,
        sort: params.sort,
      },
    );
    if (!params.query && this.deps.warmSessionSearch) {
      const warm = this.deps.warmSessionSearch;
      const targetsToWarm = resolvedList.map(({ source }) => ({ agent: source.agent, home: source.home }));
      setTimeout(() => {
        for (const target of targetsToWarm) warm(target.agent, target.home);
      }, 0);
    }
    return { ok: true, status: 200, body: { ...listed, ...meta } };
  }

  async countMessages(
    bot: BotRecord,
    rawAgent: string | null | undefined,
    rawIds: readonly string[],
  ): Promise<AgentSessionServiceResult<{ counts: Record<string, number | null> }>> {
    const resolved = this.resolveRequested(bot, rawAgent);
    if ("error" in resolved) return { ok: false, status: 400, error: resolved.error };
    const { source, provider } = resolved;
    const ids = [...new Set(rawIds.map((id) => id.trim()).filter(Boolean))];
    if (!ids.length || ids.length > 50 || ids.some((id) => !provider.isValidSessionId(id))) {
      return { ok: false, status: 400, error: "Provide up to 50 session IDs." };
    }
    const counts = await countProviderSessionMessages(provider, source.home, ids, {
      taken: this.deps.taken(source.agent),
      cachedCounts: this.deps.cachedMessageCounts
        ? (entries) => this.deps.cachedMessageCounts!(source.agent, source.home, entries)
        : undefined,
    });
    return { ok: true, status: 200, body: { counts } };
  }

  async importSession(
    bot: BotRecord,
    rawAgent: string,
    rawSessionId: string,
  ): Promise<AgentSessionServiceResult<TaskResponse>> {
    const resolved = this.resolveRequested(bot, rawAgent);
    if ("error" in resolved) return { ok: false, status: 400, error: resolved.error };
    const { source, provider } = resolved;
    const sessionId = rawSessionId.trim();
    if (!provider.isValidSessionId(sessionId)) return { ok: false, status: 400, error: "That is not a session ID." };
    const normalizedId = provider.normalizeSessionId(sessionId);
    const lockKey = `${source.agent}:${normalizedId}`;
    if (this.inFlightImports.has(lockKey)) {
      return { ok: false, status: 409, error: "This session is already being imported." };
    }
    this.inFlightImports.add(lockKey);
    try {
      const read = await provider.readTranscript(source.home, sessionId, { taken: this.deps.taken(source.agent) });
      if (!read.ok) {
        const status = read.reason === "taken" ? 409 : read.reason === "not-found" ? 404 : 400;
        return { ok: false, status, error: read.error };
      }
      const folder = validateBotCwd(read.session.cwd);
      if (!folder.ok) return { ok: false, status: 400, error: folder.error };
      if (!folder.cwd) return { ok: false, status: 400, error: "This session records no working folder, so it can't be continued here." };

      const instanceId = source.native ? source.instanceId : undefined;
      const task = this.deps.store.createTask(bot.id, read.session.title, true, undefined, undefined, undefined, undefined, folder.cwd);
      if (!task) return { ok: false, status: 500, error: "couldn't create that task" };
      try {
        let resumeCursor: unknown;
        if (instanceId !== undefined) {
          if (provider.prepareNativeResume) {
            const prepared = await provider.prepareNativeResume(source, read.session, { botId: bot.id, threadId: task.threadId });
            if (prepared.ok) resumeCursor = prepared.resumeCursor;
            else console.error(prepared.warning);
          } else {
            resumeCursor = read.session.id;
          }
        }
        let parentId: string | null = null;
        const messages = read.session.messages.map((message: AgentSessionMessage) => {
          const id = newId();
          const line = message.kind === "activity"
            ? { id, at: message.at, parentId, role: "bot" as const, kind: "activity" as const, tool: message.tool ?? { name: "tool" } }
            : message.kind === "compaction"
              ? { id, at: message.at, parentId, role: "bot" as const, kind: "compaction" as const, engineCompaction: true as const, importedCompaction: true as const }
              : { id, at: message.at, parentId, role: message.role, kind: "text" as const, text: message.text ?? "" };
          parentId = id;
          return line;
        });
        this.deps.store.importTranscript(task.threadId, messages, parentId);
        this.deps.store.patchTask(bot.id, task.threadId, {
          importedSession: read.session.id,
          importedSessionAgent: source.agent,
          ...(resumeCursor !== undefined && instanceId ? { resumeCursors: { ...task.resumeCursors, [instanceId]: resumeCursor } } : {}),
        });
      } catch (error) {
        try { this.deps.store.deleteTask?.(bot.id, task.threadId); } catch {}
        throw error;
      }
      const updated = this.deps.store.bot(bot.id)!;
      const freshTask = updated.tasks?.find((candidate) => candidate.threadId === task.threadId) ?? task;
      return {
        ok: true,
        status: 201,
        body: { bot: this.deps.publicBot(updated), task: this.deps.wireTask(freshTask, updated.modelSelection) },
      };
    } finally {
      this.inFlightImports.delete(lockKey);
    }
  }
}
