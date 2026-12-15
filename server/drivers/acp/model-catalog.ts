import type { ModelCatalog, ModelListProblem } from "../../contracts.ts";
import { readStartupModelCacheEntry, unconfirmedModelCatalog, writeStartupModelCache } from "../../startup-model-catalog.ts";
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
  invalidate(): void;
  /** A read already under way is shared; a fresh one waits for a cached one under way, then reads again. */
  refresh(fresh?: boolean): Promise<void>;
}

export function acpModelCatalog(input: {
  instanceId: string;
  prepare?: () => PreparedRead;
  fixed: ModelCatalog;
  startFromSaved: boolean;
  resolve?: (fresh: boolean, env?: PreparedRead["env"]) => ModelCatalog | Promise<ModelCatalog>;
  /** Names why a read failed; without it a failure is "failed". */
  explain?: (error: unknown) => ModelListProblem;
}): AcpModelCatalog {
  const { instanceId, resolve } = input;
  let context = input.prepare?.().context;
  const startupCache = context?.cache;
  const saved = resolve ? readStartupModelCacheEntry(instanceId) : null;
  let models = input.startFromSaved ? saved?.catalog ?? input.fixed : input.fixed;
  let generation = 0;
  let readFromEngine = false;
  let accountModels: ReadonlySet<string> | null = saved?.checkedAt ? idsOf(saved.catalog) : null;
  let current: { fresh: boolean; cache?: object; done: Promise<void> } | null = null;
  let problem: ModelListProblem | undefined;

  const read = async (started: number, fresh: boolean, prepared?: PreparedRead, cache?: object) => {
    const owner = prepared?.context;
    const stale = () => started !== generation || owner?.superseded || owner?.cache !== cache;
    if (!resolve || stale()) return;
    try {
      const resolved = await resolve(fresh, prepared?.env);
      if (stale()) return;
      if (resolved.options.length) {
        // A read whose effort lookups stopped early keeps the efforts an earlier read found, and is read again at the
        // next start instead of standing for hours.
        const cut = discoveryCutShort(resolved);
        models = cut ? withEarlierVariants(resolved, models) : resolved;
        if (cut) unconfirmedModelCatalog(models);
        readFromEngine = true;
        accountModels = idsOf(resolved);
        problem = undefined;
      } else unconfirmedModelCatalog(models);
    } catch (error) {
      if (stale()) return;
      unconfirmedModelCatalog(models);
      try { problem = input.explain?.(error) ?? "failed"; } catch { problem = "failed"; }
    }
    try { writeStartupModelCache(instanceId, models); } catch {}
  };

  return {
    get models() { return context?.superseded ? input.fixed : models; },
    set models(catalog) { models = catalog; },
    get startupModels() { return context?.superseded || context?.cache !== startupCache ? null : models; },
    get accountModels() { return context?.superseded ? null : accountModels; },
    set accountModels(ids) { accountModels = ids; },
    get unconfirmed() { return Boolean(resolve) && (!readFromEngine || context?.superseded === true); },
    get unreadable() { return Boolean(resolve) && !readFromEngine && !context?.superseded ? problem : undefined; },
    invalidate() {
      generation++;
      current = null;
      readFromEngine = false;
      problem = undefined;
    },
    refresh(fresh = false) {
      const prepared = input.prepare?.();
      const cache = prepared?.context.cache;
      if (prepared?.context !== context) {
        context = prepared?.context;
        current = null;
        models = input.fixed;
        accountModels = null;
        readFromEngine = false;
        problem = undefined;
      } else if (current?.cache !== cache) current = null;
      if (current && (current.fresh || !fresh)) return current.done;
      const started = generation;
      const next = { fresh, cache, done: (current?.done ?? Promise.resolve()).then(() => read(started, fresh, prepared, cache)) };
      current = next;
      void next.done.finally(() => { if (current === next) current = null; });
      return next.done;
    },
  };
}

function withEarlierVariants(catalog: ModelCatalog, earlier: ModelCatalog): ModelCatalog {
  const variants = new Map(earlier.options.flatMap((option) => option.variants?.length ? [[option.id, option.variants] as const] : []));
  return {
    ...catalog,
    options: catalog.options.map((option) => option.variants?.length || !variants.has(option.id) ? option : { ...option, variants: variants.get(option.id) }),
  };
}

function idsOf(catalog: ModelCatalog): ReadonlySet<string> {
  return new Set(catalog.options.map((option) => option.id));
}
