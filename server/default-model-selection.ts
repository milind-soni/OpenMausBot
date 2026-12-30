import { freeFallback, rankAis } from "../shared/ai-ranking.ts";
import { requiresVerifiedSignIn } from "../shared/engine-sign-in.ts";
import { offeredEffortLevels } from "../shared/wire.ts";
import type { EffortLevel, EngineAccess, InstanceConfigMap, ModelCatalog, ModelSelection, ProviderSnapshot } from "./contracts.ts";

export interface SelectableInstance {
  instanceId: string;
  driverKind: string;
  snapshot: ProviderSnapshot;
  models: ModelCatalog;
  capabilities?: { effortLevels?: readonly EffortLevel[]; modelVariants?: boolean };
  access?: EngineAccess;
  enabled?: boolean;
}

export interface DefaultSelectionContext {
  company?: (instanceId: string) => boolean;
  refusal?: (instance: SelectableInstance) => string | undefined;
  /** What this AI's test message showed: true it answered, false it didn't, undefined not tested (server/tested-ai.ts). */
  answered?: (instance: SelectableInstance) => boolean | undefined;
  /** The model a vendor names in place of one it has shut down, on an AI that runs at that vendor's own address. */
  replacement?: (model: string, instanceId: string) => string | null;
  /** The model this AI's turns run in place of one its list lacks (ProviderInstance.standInModel). */
  standIn?: (model: string, instanceId: string) => string | null | undefined;
}

/** The shared ranking (shared/ai-ranking.ts), with an AI that answered its test ahead of one that didn't or wasn't tested.
 * OpenCode's free backup comes in only once every other AI didn't answer. */
const best = (instances: readonly SelectableInstance[], context: DefaultSelectionContext) => {
  const ranked = rankAis(instances);
  const usable = (list: readonly SelectableInstance[]) => list.find((instance) => context.answered?.(instance) === true)
    ?? list.find((instance) => context.answered?.(instance) !== false);
  return usable(ranked.filter((instance) => !freeFallback(instance))) ?? usable(ranked) ?? ranked[0];
};

/** The saved config's enabled switch and picker group win over what the driver reports. */
/** Every list a person or the server chooses a model from passes here, so a hidden provider drops out of all of them. */
export function withInstanceConfig<T extends SelectableInstance>(instances: readonly T[], configs: InstanceConfigMap): T[] {
  return instances.filter((instance) => configs[instance.instanceId]?.hidden !== true).map((instance) => ({
    ...instance,
    enabled: configs[instance.instanceId]?.enabled ?? instance.enabled,
    ...(configs[instance.instanceId]?.access ? { access: configs[instance.instanceId].access } : {}),
  }));
}

/** Available by a check that answered: an engine only found installed while its checks could not finish (`unverified`,
 * harness/probe-hold.ts) is never chosen to run a turn, a new bot's default, or a backup; its sign-in is not known yet. */
export function confirmedAvailable(instance: Pick<SelectableInstance, "snapshot">): boolean {
  return instance.snapshot.state === "available" && instance.snapshot.unverified !== true;
}

/** A custom endpoint brings its own credential, so its sign-in state does not count unless the driver verifies sign-in. */
export function signedOut(instance: SelectableInstance): boolean {
  if (instance.snapshot.state !== "available") return false;
  if (requiresVerifiedSignIn(instance)) return instance.snapshot.authenticated !== true;
  return instance.access !== "custom" && instance.snapshot.authenticated === false;
}

export function readyToRun(instance: SelectableInstance, context: DefaultSelectionContext = {}): boolean {
  return instance.enabled !== false && confirmedAvailable(instance) && context.refusal?.(instance) === undefined && !signedOut(instance);
}

const defaultModel = (instance: SelectableInstance) => instance.models.default.trim()
  ? instance.models.default
  : instance.models.options.find((model) => model.id.trim())?.id ?? "";

/** A saved choice is intentional: an unavailable provider sends new bots to setup, never silently to another provider. A
 * saved model that provider no longer has gives way only to the replacement its vendor names, and stays while the engine
 * itself runs another in its place, as it does for a bot already on that model. On an enrolled desktop a working personal
 * engine beats a Company one, so billing stays the person's choice. */
export function selectDefaultModelSelection(
  instances: readonly SelectableInstance[],
  preferred?: ModelSelection,
  context: DefaultSelectionContext = {},
): ModelSelection {
  if (preferred && (preferred.instanceId || preferred.model)) {
    const instance = instances.find((candidate) => candidate.instanceId === preferred.instanceId);
    const offered = (id: string) => instance?.models.default === id || instance?.models.options.some((option) => option.id === id);
    const model = [preferred.model, context.replacement?.(preferred.model, preferred.instanceId) ?? ""].find((id) => id.trim() && offered(id))
      ?? (context.standIn?.(preferred.model, preferred.instanceId) ? preferred.model : undefined);
    if (
      instance?.snapshot.state !== "available" ||
      instance.enabled === false ||
      signedOut(instance) ||
      model === undefined ||
      // A disallowed saved engine is unusable like an unavailable one: setup, never another provider.
      context.refusal?.(instance) !== undefined ||
      (preferred.variant !== undefined && !instance.capabilities?.modelVariants)
    ) {
      return { instanceId: "", model: "" };
    }
    const selection = { ...preferred, model };
    // A saved effort can outlive driver or per-model support: keep the model, let the provider use its default effort.
    if (selection.effort && !offeredEffortLevels(instance, selection.model).includes(selection.effort)) delete selection.effort;
    return selection;
  }
  const available = instances.filter((instance) => instance.enabled !== false && confirmedAvailable(instance) && context.refusal?.(instance) === undefined && defaultModel(instance));
  const ready = available.filter((instance) => readyToRun(instance, context));
  const company = context.company;
  const personal = company && instances.some((instance) => company(instance.instanceId))
    ? best(ready.filter((instance) => !company(instance.instanceId)), context)
    : undefined;
  const pick = personal ?? best(ready, context) ?? best(available, context);
  return { instanceId: pick?.instanceId ?? "", model: pick ? defaultModel(pick) : "" };
}

/** An explicit effort or variant wins; an engine without the level sends none rather than failing turn 1. */
export function withNewBotEffort(
  selection: ModelSelection,
  effort: EffortLevel | undefined,
  offered: readonly EffortLevel[] | undefined,
): ModelSelection {
  if (!effort || selection.effort !== undefined || selection.variant !== undefined || !offered?.includes(effort)) {
    return selection;
  }
  return { ...selection, effort };
}
