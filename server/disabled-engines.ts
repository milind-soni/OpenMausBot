// Per-engine hard disable: a disabled driver is never loaded by the registry, never probed, installed, updated or
// launched, and its local config/skill directories are left unread. Configured via config.json `disabledEngines`
// and/or `OMB_DISABLED_ENGINES` (which pins entries so settings cannot re-enable them).
import {
  disabledEnginesFromConfig,
  disabledEnginesFromEnv,
  disabledEnginesStatus,
  disabledSetupSourceDriver,
  engineDriverDisplayName,
  isKnownEngineDriver,
  type DisabledEnginesStatus,
  type EngineDriverKind,
} from "../shared/disabled-engines.ts";
import { warnOnce } from "./config-switches.ts";
import type { InstanceConfigMap, ModelSelection } from "./contracts.ts";

let configProvider: () => { disabledEngines?: unknown } = () => ({});

export function bindDisabledEngines(provider: () => { disabledEngines?: unknown }): void {
  configProvider = provider;
}

export function disabledEnginesForStatus(
  cfg?: { disabledEngines?: unknown },
  env: Record<string, string | undefined> = process.env,
): DisabledEnginesStatus {
  const raw = cfg ? cfg.disabledEngines : configProvider().disabledEngines;
  return disabledEnginesStatus(raw, env, warnOnce);
}

export function disabledEngineSet(
  cfg?: { disabledEngines?: unknown },
  env: Record<string, string | undefined> = process.env,
): ReadonlySet<string> {
  return new Set(disabledEnginesForStatus(cfg, env).disabledEngines);
}

export function currentDisabledEngines(env: Record<string, string | undefined> = process.env): ReadonlySet<string> {
  return disabledEngineSet(undefined, env);
}

export function isEngineDisabled(
  driverKind: string,
  cfg?: { disabledEngines?: unknown },
  env: Record<string, string | undefined> = process.env,
): boolean {
  return disabledEngineSet(cfg, env).has(driverKind);
}

export function isSetupSourceDisabled(
  source: string,
  disabled?: ReadonlySet<string>,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const driver = disabledSetupSourceDriver(source);
  if (!driver) return false;
  if (disabled?.has(driver)) return true;
  return disabledEnginesFromEnv(env).includes(driver);
}

/** Strips every instance whose driver is disabled so neither built-in fleets nor saved entries are loaded. */
export function withoutDisabledEngines(
  map: InstanceConfigMap,
  cfg?: { disabledEngines?: unknown },
  env: Record<string, string | undefined> = process.env,
): InstanceConfigMap {
  const disabled = disabledEngineSet(cfg, env);
  if (!disabled.size) return map;
  for (const [id, entry] of Object.entries(map)) {
    if (disabled.has(entry.driver)) delete map[id];
  }
  return map;
}

export function disabledEngineRefusal(
  driverKind: string,
  cfg?: { disabledEngines?: unknown },
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (!isEngineDisabled(driverKind, cfg, env)) return null;
  const name = engineDriverDisplayName(driverKind);
  const pinned = disabledEnginesFromEnv(env).includes(driverKind as EngineDriverKind);
  return pinned
    ? `${name} is disabled by OMB_DISABLED_ENGINES.`
    : `${name} is disabled. Enable it in Settings → AI before changing or using it.`;
}

export interface DisabledEnginesPatchPlanDeps {
  cfg: {
    disabledEngines?: unknown;
    defaultModelSelection?: ModelSelection;
    automaticRecovery?: { enabled: boolean; backup?: ModelSelection };
    threadTitles?: { model?: Pick<ModelSelection, "instanceId" | "model"> | null };
    newBotDefaults?: { profile: { modelSelection?: Pick<ModelSelection, "instanceId"> } };
    instances?: InstanceConfigMap;
  };
  patch: {
    disabledEngines: readonly EngineDriverKind[] | null;
    defaultModelSelection?: ModelSelection;
    automaticRecovery?: { enabled: boolean; backup?: ModelSelection };
    threadTitles?: { model?: Pick<ModelSelection, "instanceId" | "model"> | null };
    newBotDefaults?: { profile: { modelSelection?: Pick<ModelSelection, "instanceId"> } };
  };
  providerConfigs: InstanceConfigMap;
  store: {
    botsUnreadable?: boolean;
    bots: ReadonlyArray<{
      id: string;
      name: string;
      busy?: boolean;
      modelSelection: ModelSelection;
      fallback?: readonly ModelSelection[];
      imageModelSelection?: Pick<ModelSelection, "instanceId">;
    }>;
    tasks?(botId: string): ReadonlyArray<{ title: string; modelSelection?: ModelSelection }>;
  };
  busySelections?: () => readonly ModelSelection[];
  env?: Record<string, string | undefined>;
}

export type DisabledEnginesPatchPlan =
  | { ok: true; persisted: EngineDriverKind[] | null; newlyDisabled: EngineDriverKind[] }
  | { ok: false; status: number; error: string; code?: string };

/** Checks a `PATCH /api/config` change to `disabledEngines`: refuses unpinning an env-disabled driver and refuses
 * disabling a driver that any active turn, bot, conversation, default model, recovery backup or title model still uses. */
export function planDisabledEnginesPatch(deps: DisabledEnginesPatchPlanDeps): DisabledEnginesPatchPlan {
  const env = deps.env ?? process.env;
  const envPinned = disabledEnginesFromEnv(env);
  const storedBefore = disabledEnginesFromConfig(deps.cfg.disabledEngines);
  const currentDisabled = new Set([...storedBefore, ...envPinned]);
  const requested = [...new Set((deps.patch.disabledEngines ?? []).filter(isKnownEngineDriver))].sort();
  const missingPinned = envPinned.filter((driver) => !requested.includes(driver));
  if (missingPinned.length) {
    const names = missingPinned.map(engineDriverDisplayName).join(", ");
    return {
      ok: false,
      status: 409,
      code: "disabled_engines_env",
      error: `${names} ${missingPinned.length === 1 ? "is" : "are"} disabled by OMB_DISABLED_ENGINES and cannot be enabled in Settings.`,
    };
  }
  const newlyDisabled = requested.filter((driver) => !currentDisabled.has(driver));
  if (newlyDisabled.length) {
    if (deps.store.botsUnreadable) {
      return {
        ok: false,
        status: 409,
        error: "The bot list could not be read at startup, so an engine cannot be disabled yet: a bot that uses it may only be hidden by that. Repair or restore bots.json and restart first.",
      };
    }
    const newlySet = new Set<string>(newlyDisabled);
    const affectedInstances = new Map<string, EngineDriverKind>();
    for (const [id, entry] of Object.entries(deps.providerConfigs)) {
      if (newlySet.has(entry.driver)) affectedInstances.set(id, entry.driver as EngineDriverKind);
    }
    for (const [id, entry] of Object.entries(deps.cfg.instances ?? {})) {
      if (newlySet.has(entry.driver)) affectedInstances.set(id, entry.driver as EngineDriverKind);
    }
    const busy = deps.busySelections
      ? deps.busySelections()
      : deps.store.bots.filter((bot) => bot.busy).map((bot) => bot.modelSelection);
    for (const selection of busy) {
      const driver = affectedInstances.get(selection.instanceId);
      if (driver) {
        return {
          ok: false,
          status: 409,
          error: `Wait for active turns on ${engineDriverDisplayName(driver)} to finish before disabling it.`,
        };
      }
    }
    const nextTemplate = deps.patch.newBotDefaults !== undefined
      ? deps.patch.newBotDefaults.profile.modelSelection
      : deps.cfg.newBotDefaults && deps.patch.defaultModelSelection
        ? deps.patch.defaultModelSelection
        : deps.cfg.newBotDefaults?.profile.modelSelection;
    const nextDefault = deps.patch.newBotDefaults !== undefined
      ? nextTemplate
      : deps.patch.defaultModelSelection ?? deps.cfg.defaultModelSelection;
    const nextRecovery = deps.patch.automaticRecovery ?? deps.cfg.automaticRecovery;
    const nextTitleModel = deps.patch.threadTitles?.model !== undefined
      ? deps.patch.threadTitles.model
      : deps.cfg.threadTitles?.model;
    for (const driver of newlyDisabled) {
      const ids = new Set([...affectedInstances.entries()].filter(([, kind]) => kind === driver).map(([id]) => id));
      if (!ids.size) continue;
      const name = engineDriverDisplayName(driver);
      const usedByBots = (nextDefault && ids.has(nextDefault.instanceId))
        || (nextTemplate && ids.has(nextTemplate.instanceId))
        || (nextRecovery?.enabled && nextRecovery.backup && ids.has(nextRecovery.backup.instanceId))
        || (nextTitleModel && ids.has(nextTitleModel.instanceId))
        || deps.store.bots.some((bot) =>
          ids.has(bot.modelSelection.instanceId)
          || (bot.imageModelSelection !== undefined && ids.has(bot.imageModelSelection.instanceId))
          || bot.fallback?.some((candidate) => ids.has(candidate.instanceId)));
      if (usedByBots) {
        return {
          ok: false,
          status: 409,
          error: `Choose another model for the bots and settings using ${name} before disabling it.`,
        };
      }
      const threads = deps.store.bots.flatMap((bot) => (deps.store.tasks?.(bot.id) ?? [])
        .filter((task) => task.modelSelection && ids.has(task.modelSelection.instanceId))
        .map((task) => `"${task.title}" (${bot.name})`));
      if (threads.length) {
        const more = threads.length > 5 ? ` and ${threads.length - 5} more` : "";
        return {
          ok: false,
          status: 409,
          error: `These conversations are set to ${name}: ${threads.slice(0, 5).join(", ")}${more}. Pick another model in them first, then try disabling it again.`,
        };
      }
    }
  }
  // Keep env-only entries out of config.json unless they were already saved there, so unsetting OMB_DISABLED_ENGINES
  // restores engines that were only disabled via the environment.
  const storedBeforeSet = new Set(storedBefore);
  const envPinnedSet = new Set(envPinned);
  const persisted = requested.filter((driver) => !envPinnedSet.has(driver) || storedBeforeSet.has(driver));
  return { ok: true, persisted: persisted.length ? persisted : null, newlyDisabled };
}
