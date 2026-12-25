import type { ModelCatalog, ModelListProblem, ModelVariantOption } from "../../contracts.ts";
import { carryModelReadMarks, modelReadFailed, readStartupModelCacheEntry, unconfirmedModelCatalog, writeStartupModelCache } from "../../startup-model-catalog.ts";
import { buildStamp } from "../../environment.ts";
import { discoveryCutShort } from "./custom-model-catalog.ts";

export type CatalogContext = { readonly superseded: boolean; readonly cache: object };
type PreparedRead = { env: Record<string, string | undefined>; context: CatalogContext };

export interface AcpModelCatalog {
  models: ModelCatalog;
  readonly startupModels: ModelCatalog | null;
  /** The models the signed-in account offers, once the engine has listed them. */
  accountModels: ReadonlySet<string> | null;
  /** True while this process has not been given the list by the engine: the driver's fixed one, a saved stand-in,
   * or a failed read's leftover. */
  readonly unconfirmed: boolean;
  /** While unconfirmed after a failed read: why it failed. */
  readonly unreadable: ModelListProblem | undefined;
  /** A read already under way is shared; a fresh one waits for a cached one under way, then reads again. */
  refresh(fresh?: boolean): Promise<void>;
  /** Merges variants confirmed for one exact model into the live catalog and its startup cache. */
  mergeVariants(model: string, variants: ModelVariantOption[]): boolean;
  /** When the read under way began, or else when the last read began: a config edited after it is not covered by it. */
  readonly readBeganAt: number | undefined;
}

const readBeganAtByInstance = new Map<string, () => number | undefined>();

/** When the model read under way for `instanceId` began, or else when its last read began. */
export function modelReadBeganAt(instanceId: string): number | undefined {
  return readBeganAtByInstance.get(instanceId)?.();
}

export function acpModelCatalog(input: {
  instanceId: string;
  prepare?: () => PreparedRead;
  fixed: ModelCatalog;
  startFromSaved: boolean;
  /** A saved list an older build read is replaced by `fixed` (still without spawning the engine), so a stock default the
   * provider retired does not survive an upgrade; drivers whose saved list is the person's own leave this unset. */
  savedCatalogFollowsBuild?: boolean;
  resolve?: (fresh: boolean, env?: PreparedRead["env"]) => ModelCatalog | Promise<ModelCatalog>;
  /** Names why a read failed; without it a failure is "failed". */
  explain?: (error: unknown) => ModelListProblem;
}): AcpModelCatalog {
  const { instanceId, resolve } = input;
  let context = input.prepare?.().context;
  const startupCache = context?.cache;
  const saved = resolve ? readStartupModelCacheEntry(instanceId) : null;
  // A saved list read by this same build stands in; one an older build read only does when the driver keeps it
  // (its own configuration), else this build's stock list takes over.
  const savedStandsIn = saved && (!input.savedCatalogFollowsBuild || saved.build === buildStamp()) ? saved : null;
  let models = input.startFromSaved ? savedStandsIn?.catalog ?? input.fixed : input.fixed;
  // A previous run's checkedAt only lets the file stand in. This process confirms the ids when its own read returns them.
  let readFromEngine = false;
  let confirmedAt: number | null = null;
  let accountModels: ReadonlySet<string> | null = savedStandsIn?.checkedAt ? idsOf(savedStandsIn.catalog) : null;
  let current: { fresh: boolean; beganAt: number; cache?: object; done: Promise<void> } | null = null;
  let lastBeganAt: number | undefined;
  let problem: ModelListProblem | undefined;

  const read = async (fresh: boolean, prepared?: PreparedRead, cache?: object) => {
    const owner = prepared?.context;
    const stale = () => owner?.superseded || owner?.cache !== cache;
    if (!resolve || stale()) return;
    const readStartedAt = Date.now();
    try {
      const resolved = await resolve(fresh, prepared?.env);
      if (stale()) return;
      if (resolved.options.length) {
        // A read whose effort lookups stopped early keeps the efforts an earlier read found, and is read again at the
        // next start instead of standing for hours. Variants a targeted one-model read confirmed survive any read
        // that never looked this model up (a large catalog skips per-model effort lookups without being "cut short");
        // an explicit ladder, even an empty one, always replaces them, and a model no longer advertised still drops out.
        const cut = discoveryCutShort(resolved);
        models = withEarlierVariants(resolved, models);
        carryModelReadMarks(resolved, models);
        if (cut) unconfirmedModelCatalog(models); else confirmedAt = readStartedAt;
        readFromEngine = true;
        accountModels = idsOf(resolved);
        problem = undefined;
      } else {
        unconfirmedModelCatalog(models);
        modelReadFailed(models);
      }
    } catch (error) {
      if (stale()) return;
      unconfirmedModelCatalog(models);
      modelReadFailed(models);
      try { problem = input.explain?.(error) ?? "failed"; } catch { problem = "failed"; }
    }
    try { writeStartupModelCache(instanceId, models, { observedAt: readStartedAt }); } catch {}
  };

  const readBeganAt = () => current?.beganAt ?? lastBeganAt;
  readBeganAtByInstance.set(instanceId, readBeganAt);
  return {
    get readBeganAt() { return readBeganAt(); },
    get models() { return context?.superseded ? input.fixed : models; },
    set models(catalog) { models = catalog; },
    get startupModels() { return context?.superseded || context?.cache !== startupCache ? null : models; },
    get accountModels() { return context?.superseded ? null : accountModels; },
    set accountModels(ids) { accountModels = ids; },
    get unconfirmed() { return Boolean(resolve) && (!readFromEngine || context?.superseded === true); },
    get unreadable() { return Boolean(resolve) && !readFromEngine && !context?.superseded ? problem : undefined; },
    mergeVariants(model, variants) {
      if (context?.superseded) return false;
      const index = models.options.findIndex((option) => option.id === model);
      if (index < 0) return false;
      const current = models.options[index];
      if (sameVariants(current.variants, variants)) return false;
      const nextOption = { ...current, variants };
      const next = { ...models, options: models.options.map((option, at) => at === index ? nextOption : option) };
      carryModelReadMarks(models, next);
      if (!readFromEngine) unconfirmedModelCatalog(next);
      models = next;
      try { writeStartupModelCache(instanceId, models, confirmedAt === null ? {} : { observedAt: confirmedAt }); } catch {}
      return true;
    },
    refresh(fresh = false) {
      const prepared = input.prepare?.();
      const cache = prepared?.context.cache;
      if (prepared?.context !== context) {
        context = prepared?.context;
        current = null;
        lastBeganAt = undefined;
        models = input.fixed;
        accountModels = null;
        confirmedAt = null;
        readFromEngine = false;
        problem = undefined;
      } else if (current?.cache !== cache) current = null;
      if (current && (current.fresh || !fresh)) return current.done;
      const next = { fresh, beganAt: Date.now(), cache, done: (current?.done ?? Promise.resolve()).then(() => read(fresh, prepared, cache)) };
      current = next;
      void next.done.finally(() => {
        if (current !== next) return;
        lastBeganAt = next.beganAt;
        current = null;
      });
      return next.done;
    },
  };
}

function withEarlierVariants(catalog: ModelCatalog, earlier: ModelCatalog): ModelCatalog {
  const variants = new Map(earlier.options.flatMap((option) => option.variants !== undefined ? [[option.id, option.variants] as const] : []));
  return {
    ...catalog,
    options: catalog.options.map((option) => option.variants !== undefined || !variants.has(option.id) ? option : { ...option, variants: variants.get(option.id)! }),
  };
}

function sameVariants(left: readonly ModelVariantOption[] | undefined, right: readonly ModelVariantOption[]): boolean {
  return left !== undefined && left.length === right.length
    && right.every((variant, index) => left[index]?.id === variant.id && left[index]?.label === variant.label);
}

function idsOf(catalog: ModelCatalog): ReadonlySet<string> {
  return new Set(catalog.options.map((option) => option.id));
}
