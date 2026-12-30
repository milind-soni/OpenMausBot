import { rmSync } from "node:fs";
import { join } from "node:path";

import { instanceConfigs, type AppConfig } from "../config.ts";
import { createAgentSessionRoutes, type AgentSessionRouteDeps } from "../routes/agent-sessions.ts";
import type { RouteHandler } from "../routes/table.ts";
import type { BotRecord, Store } from "../store.ts";
import { createDefaultAgentSessionRegistry } from "./providers/built-in.ts";
import type { AgentSessionSource } from "./provider.ts";
import type { AgentSessionRegistry } from "./registry.ts";
import {
  AgentSessionScheduler,
  type AgentSessionIndexTarget,
  type AgentSessionSchedulerOptions,
} from "./scheduler.ts";
import { AgentSessionSearch } from "./search-index.ts";
import type { AgentSessionAgent } from "./types.ts";

export type ManagedAgentSessionRoutes = RouteHandler & { close(): void };

export function sessionImportField(registry: AgentSessionRegistry, driverKind: string): { sessionImportAgent?: AgentSessionAgent } {
  const agent = registry.forDriver(driverKind)?.id;
  return agent ? { sessionImportAgent: agent } : {};
}

/** Wires the registered local terminal agent providers, search index, background scheduler, and HTTP routes. */
export function createAgentSessionRoutesFor(options: {
  store: AgentSessionRouteDeps["store"] & Pick<Store, "bots">;
  cfg: AppConfig;
  dataDir: string;
  cloudHome: boolean;
  hosted: boolean;
  publicBot: AgentSessionRouteDeps["publicBot"];
  wireTask: AgentSessionRouteDeps["wireTask"];
  registry?: AgentSessionRegistry;
  /** Enables background incremental indexing on local non-cloud servers (defaults to true). */
  backgroundSync?: boolean | Partial<Pick<
    AgentSessionSchedulerOptions,
    "startupDelayMs" | "activeIntervalMs" | "idleIntervalMs" | "idleAfterMs" | "passDeadlineMs" | "drainDelayMs" | "recentPerAgent" | "fullSweepEveryCycles"
  >>;
}): ManagedAgentSessionRoutes {
  const { store, cfg, dataDir, cloudHome, hosted, publicBot, wireTask } = options;
  const registry = options.registry ?? createDefaultAgentSessionRegistry();

  const source = (bot: BotRecord, agent?: AgentSessionAgent): AgentSessionSource | { refusal: string } => {
    if (cloudHome || hosted) return { refusal: "Agent sessions can be imported only on the computer that runs the agent." };
    const instanceId = bot.modelSelection.instanceId;
    const entry = instanceConfigs(cfg)[instanceId];
    if (!entry) return { refusal: `${bot.name} has no engine to continue a session with.` };
    if (bot.home) return { refusal: `${bot.name} lives on another computer, so its sessions aren't on this one.` };
    const nativeProvider = registry.forDriver(entry.driver);
    const targetProvider = agent === undefined ? nativeProvider : registry.get(agent);
    if (!targetProvider) {
      return { refusal: agent === undefined ? `${bot.name} doesn't run on ${registry.describeSupported()}.` : "That agent is not supported." };
    }
    return targetProvider.resolveSource({
      entry,
      instanceId,
      dataDir,
      env: process.env,
      isNative: targetProvider.nativeDriverKinds.includes(entry.driver),
    });
  };

  const taken = (agent?: AgentSessionAgent): ReadonlySet<string> => {
    const configs = instanceConfigs(cfg);
    const provider = agent ? registry.get(agent) : undefined;
    const normalize = (id: string) => (provider ? provider.normalizeSessionId(id) : id.toLowerCase());
    const matchesInstance = (instanceId: string): boolean => {
      if (!agent) return true;
      const driver = configs[instanceId]?.driver;
      if (!driver) return true;
      if (provider?.nativeDriverKinds.includes(driver)) return true;
      return registry.forDriver(driver) === undefined;
    };
    const takenIds = new Set<string>();
    const addCursor = (instanceId: string, value: unknown) => {
      if (typeof value === "string" && value && matchesInstance(instanceId)) takenIds.add(normalize(value));
    };
    for (const bot of store.bots) {
      for (const [instanceId, cursor] of Object.entries(bot.resumeCursors ?? {})) addCursor(instanceId, cursor);
      for (const task of bot.tasks ?? []) {
        for (const [instanceId, cursor] of Object.entries(task.resumeCursors ?? {})) addCursor(instanceId, cursor);
        for (const [instanceId, state] of Object.entries(task.handedMessages ?? {})) addCursor(instanceId, state?.session);
        if (typeof task.importedSession !== "string" || !task.importedSession) continue;
        if (!agent || !task.importedSessionAgent || task.importedSessionAgent === agent) {
          takenIds.add(normalize(task.importedSession));
        }
      }
    }
    return takenIds;
  };

  for (const suffix of ["", "-wal", "-shm"]) {
    try { rmSync(join(dataDir, `agent-session-search.db${suffix}`), { force: true }); } catch {}
  }
  const search = new AgentSessionSearch(join(dataDir, "cache", "agent-session-search", "index.db"), registry);
  let closed = false;

  const backgroundTargets = (): AgentSessionIndexTarget[] => {
    const targets = new Map<string, AgentSessionIndexTarget>();
    const add = (agent: AgentSessionAgent, home: string | null | undefined) => {
      if (home) targets.set(`${agent}\0${home}`, { agent, home });
    };
    for (const provider of registry.all()) {
      add(provider.id, provider.defaultHome?.(process.env));
    }
    for (const [instanceId, entry] of Object.entries(instanceConfigs(cfg))) {
      for (const provider of registry.allForDriver(entry.driver)) {
        const resolved = provider.resolveSource({ entry, instanceId, dataDir, env: process.env, isNative: true });
        if (!("refusal" in resolved)) add(resolved.agent, resolved.home);
      }
    }
    return [...targets.values()];
  };

  const schedulerEnabled = !cloudHome && !hosted && options.backgroundSync !== false;
  const schedulerOverrides = typeof options.backgroundSync === "object" ? options.backgroundSync : {};
  const scheduler = schedulerEnabled
    ? new AgentSessionScheduler({
      targets: backgroundTargets,
      sync: (agent, home, syncOptions) => search.sync(agent, home, syncOptions),
      shrinkMemory: () => search.shrinkMemory(),
      ...schedulerOverrides,
    })
    : null;
  scheduler?.start();

  const handler = createAgentSessionRoutes({
    registry,
    store,
    source,
    taken,
    searchSessions: (agent, home, query, searchOptions) => {
      scheduler?.noteActivity();
      return search.search(agent, home, query, searchOptions);
    },
    searchManySessions: (targets, query, searchOptions) => {
      scheduler?.noteActivity();
      return search.searchMany(targets, query, searchOptions);
    },
    warmSessionSearch: (agent, home) => {
      if (closed) return;
      scheduler?.noteActivity();
      search.warm(agent, home);
    },
    cachedMessageCounts: (agent, home, entries) => search.cachedCounts(agent, home, entries),
    cachedSummaries: (agent, home, entries) => {
      scheduler?.noteActivity();
      return search.cachedSummaries(agent, home, entries);
    },
    publicBot,
    wireTask,
  });

  return Object.assign(handler, {
    close: () => {
      closed = true;
      scheduler?.close();
      search.close();
    },
  });
}
