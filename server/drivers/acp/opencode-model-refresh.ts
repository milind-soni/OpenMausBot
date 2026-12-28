import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { openCodeModelId } from "../../../shared/opencode-model-id.ts";
import { writeFileAtomic } from "../../atomic.ts";
import { DATA_DIR } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { modelReadHasFailed, modelReadIsUnconfirmed, notedStartupModelCheckedAt, readStartupModelCacheEntry, startupRefreshNow } from "../../startup-model-catalog.ts";
import { modelReadBeganAt } from "./model-catalog.ts";
import { declareOpenCodeModels } from "./opencode-typed-model.ts";

export interface LiveModelList {
  /** OpenCode's id for the provider. */
  provider: string;
  /** The variable OpenCode reads the provider's key from. */
  env: string;
  /** An OpenAI-style listing: `{ data: [{ id }] }`. */
  url: string;
  keep?: (entry: Record<string, unknown>) => boolean;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Providers whose own listing holds only models OpenCode can chat with, so it can be offered as it is. */
export const OPENCODE_LIVE_MODEL_LISTS: readonly LiveModelList[] = [
  {
    provider: "venice",
    env: "VENICE_API_KEY",
    url: "https://api.venice.ai/api/v1/models?type=text",
    // Venice serves its end-to-end encrypted models only to a client that encrypts the prompt itself; models.dev
    // (2026-11-07) lists none of them for OpenCode.
    keep: (entry) => record(record(entry.model_spec).capabilities).supportsE2EE !== true,
  },
];

export const OPENCODE_MODEL_REFRESH_MS = 3 * 60 * 60_000;
const REFRESH_CHECK_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_MODELS = 2_000;
const MAX_CACHED_CREDENTIALS = 32;
const requestOrder = Symbol("requestOrder");
let nextRequest = 0;

interface Stored {
  /** Last successful listing by provider, endpoint and effective credential. */
  providers: Record<string, { checkedAt: number; models: string[]; [requestOrder]?: number }>;
  /** When each OpenCode instance last read its models past OpenCode's own catalog cache. */
  refreshedAt: Record<string, number>;
}

let memo: Stored | null = null;

const storePath = () => join(DATA_DIR, "providers", "opencode", "live-models.json");

function load(): Stored {
  if (memo) return memo;
  memo = { providers: {}, refreshedAt: {} };
  try {
    const raw = record(JSON.parse(readFileSync(storePath(), "utf8")));
    for (const [listing, value] of Object.entries(record(raw.providers)).slice(-MAX_CACHED_CREDENTIALS)) {
      if (!/^[a-f0-9]{64}$/u.test(listing)) continue;
      const entry = record(value);
      const models = Array.isArray(entry.models) ? entry.models.filter((id): id is string => typeof id === "string") : [];
      if (typeof entry.checkedAt === "number" && models.length) memo.providers[listing] = { checkedAt: entry.checkedAt, models };
    }
    for (const [instanceId, at] of Object.entries(record(raw.refreshedAt))) {
      if (typeof at === "number" && Number.isFinite(at)) memo.refreshedAt[instanceId] = at;
    }
  } catch {}
  return memo;
}

function save(): void {
  try {
    mkdirSync(dirname(storePath()), { recursive: true });
    writeFileAtomic(storePath(), JSON.stringify(load()), { durable: false });
  } catch {}
}

function listingId(list: LiveModelList, key: string): string {
  return createHash("sha256").update(JSON.stringify([list.provider, list.url, key])).digest("hex");
}

export function openCodeCatalogRefreshedAt(instanceId: string): number {
  return load().refreshedAt[instanceId] ?? 0;
}

export function markOpenCodeCatalogRefreshed(instanceId: string, at: number): void {
  load().refreshedAt[instanceId] = at;
  save();
}

async function readListing(list: LiveModelList, key: string, fetcher: typeof fetch): Promise<string[]> {
  const response = await fetcher(list.url, {
    headers: { accept: "application/json", authorization: `Bearer ${key}`, "user-agent": "OpenMausBot" },
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }
  if (Number(response.headers.get("content-length")) > MAX_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new Error("the listing is too large");
  }
  const text = await response.text();
  if (text.length > MAX_BYTES) throw new Error("the listing is too large");
  const data = record(JSON.parse(text)).data;
  if (!Array.isArray(data)) throw new Error("the listing has no data");
  const ids = new Set<string>();
  for (const value of data) {
    const entry = record(value);
    if (typeof entry.id !== "string" || (list.keep && !list.keep(entry))) continue;
    if (openCodeModelId(`${list.provider}/${entry.id}`) === `${list.provider}/${entry.id}`) ids.add(entry.id);
    if (ids.size >= MAX_MODELS) break;
  }
  return [...ids].sort();
}

/** Reads the listing of every provider whose key `env` holds. A listing that fails keeps the last one that answered. */
export async function refreshLiveModelLists(
  env: Record<string, string | undefined>,
  options: { lists?: readonly LiveModelList[]; fetch?: typeof fetch; now?: () => number; owns?: () => boolean } = {},
): Promise<void> {
  const store = load();
  let changed = false;
  await Promise.all((options.lists ?? OPENCODE_LIVE_MODEL_LISTS).map(async (list) => {
    const key = env[list.env]?.trim();
    if (!key) return;
    const id = listingId(list, key);
    const request = ++nextRequest;
    try {
      const models = await readListing(list, key, options.fetch ?? fetch);
      if (!models.length) throw new Error("the listing names no model");
      if (store !== memo || options.owns?.() === false || env[list.env]?.trim() !== key) return;
      if ((store.providers[id]?.[requestOrder] ?? 0) > request) return;
      const checkedAt = (options.now ?? Date.now)();
      delete store.providers[id];
      store.providers[id] = { checkedAt, models, [requestOrder]: request };
      for (const oldest of Object.keys(store.providers).slice(0, -MAX_CACHED_CREDENTIALS)) delete store.providers[oldest];
      changed = true;
    } catch {
      console.warn(`[opencode] could not read ${list.provider}'s model list; keeping the last one`);
    }
  }));
  if (changed && store === memo) save();
}

/** Declares to OpenCode the last listed models of every provider whose key `env` holds. */
export function declareLiveOpenCodeModels(
  env: Record<string, string | undefined>,
  lists: readonly LiveModelList[] = OPENCODE_LIVE_MODEL_LISTS,
): void {
  const store = load();
  declareOpenCodeModels(env, Object.fromEntries(lists.flatMap((list) => {
    const key = env[list.env]?.trim();
    const models = key ? store.providers[listingId(list, key)]?.models : undefined;
    return models?.length ? [[list.provider, models]] : [];
  })));
}

export function resetLiveModelLists(): void {
  memo = null;
}

export interface OpenCodeModelSources {
  liveLists?: readonly LiveModelList[];
  fetch?: typeof fetch;
  now?: () => number;
}

export interface OpenCodeRefreshSchedule extends OpenCodeModelSources {
  everyMs?: number;
  checkMs?: number;
  /** mtime of the engine's model config. A newer file re-reads the catalog without waiting out `everyMs`. */
  configMtimeMs?: () => number | undefined;
}

const CONFIG_REFRESH_RETRY_MS = 60_000;

type ConfigCatalogRead = { done: Promise<void>; coversThrough: number };

function catalogConfirmed(instance: ProviderInstance): boolean {
  const models = instance.models;
  return instance.modelsUnconfirmed !== true && !modelReadHasFailed(models) && !modelReadIsUnconfirmed(models);
}

/** Reads the instance's models again past every cache once they are `everyMs` old, and when `configMtimeMs` is newer
 * than the list already saved. Checked once its start-up read is done and every `checkMs` after, on the wall clock,
 * which keeps counting while a Cloud is suspended; those later checks also read again while no models are listed.
 * Returns the check a model list runs, so an unchanged file does not discover again. */
export function keepOpenCodeModelsFresh(instance: ProviderInstance, instanceId: string, schedule: OpenCodeRefreshSchedule = {}): () => Promise<void> {
  const now = schedule.now ?? Date.now;
  const everyMs = schedule.everyMs ?? OPENCODE_MODEL_REFRESH_MS;
  let disposed = false;
  let catalogCoveredThrough: number | null = null;
  let coveredConfigMtime: number | null = null;
  let inflight: ConfigCatalogRead | null = null;
  let retryAt = 0;
  let startupAwaited = false;
  let startupPending: Promise<void> | null = null;
  let startupCoverage = Number.NEGATIVE_INFINITY;

  const mtime = () => schedule.configMtimeMs?.() ?? Number.NEGATIVE_INFINITY;

  let diskCheckedAt: number | null | undefined;
  const savedCheckedAt = () => {
    const noted = notedStartupModelCheckedAt(instanceId);
    if (noted === undefined && diskCheckedAt === undefined) diskCheckedAt = readStartupModelCacheEntry(instanceId)?.checkedAt ?? null;
    const checkedAt = noted !== undefined ? noted : diskCheckedAt;
    return typeof checkedAt === "number" && checkedAt > 0 ? checkedAt : null;
  };

  const includeSavedReadTime = () => {
    const saved = savedCheckedAt();
    if (saved !== null && (catalogCoveredThrough === null || saved > catalogCoveredThrough)) catalogCoveredThrough = saved;
  };

  const readCoverageThrough = (configMtime: number) => {
    const readStart = modelReadBeganAt(instanceId);
    return readStart !== undefined && readStart < configMtime ? readStart : configMtime;
  };

  const refreshCatalog = (configMtimeAtStart: number): ConfigCatalogRead => {
    const entry = { coversThrough: configMtimeAtStart, done: Promise.resolve() };
    entry.done = (async () => {
      let confirmed = false;
      try {
        const calledAt = Date.now();
        const priorReadStart = modelReadBeganAt(instanceId);
        const pending = instance.refreshModels?.();
        const readStart = modelReadBeganAt(instanceId);
        const startedHere = readStart !== undefined && readStart !== priorReadStart && readStart >= calledAt;
        entry.coversThrough = readCoverageThrough(configMtimeAtStart);
        await pending;
        confirmed = catalogConfirmed(instance);
        // A later save can have an earlier mtime than a future-dated file.
        if (confirmed && startedHere) coveredConfigMtime = mtime() === configMtimeAtStart ? configMtimeAtStart : null;
      } catch {}
      if (inflight === entry) inflight = null;
      if (confirmed) {
        if (catalogCoveredThrough === null || entry.coversThrough > catalogCoveredThrough) catalogCoveredThrough = entry.coversThrough;
        retryAt = 0;
      } else retryAt = now() + CONFIG_REFRESH_RETRY_MS;
    })();
    inflight = entry;
    return entry;
  };

  const followUpIfEdited = async (running: ConfigCatalogRead, allowFollowUp: boolean): Promise<void> => {
    await running.done;
    if (allowFollowUp && running.coversThrough < mtime() && !disposed) return refreshIfEdited(false, running.coversThrough);
  };

  const refreshIfEdited = async (allowFollowUp = true, priorReadThrough?: number): Promise<void> => {
    if (disposed) return;
    const edited = mtime();
    if (!Number.isFinite(edited)) return;
    const running = inflight;
    if (running) return followUpIfEdited(running, allowFollowUp);
    if (coveredConfigMtime !== null && edited === coveredConfigMtime) return;
    includeSavedReadTime();
    // A save dated on the read's own stamp can still be newer than the mtime that read began with.
    const changedSinceRead = priorReadThrough !== undefined && edited > priorReadThrough;
    if (catalogCoveredThrough !== null && edited <= catalogCoveredThrough && !changedSinceRead && !(startupPending && edited > startupCoverage)) return;
    if (startupPending) {
      const readThrough = priorReadThrough ?? startupCoverage;
      await startupPending;
      if (disposed) return;
      return refreshIfEdited(allowFollowUp, readThrough);
    }
    if (now() < retryAt) return;
    if (!startupAwaited && instance.startupModelRefresh) {
      // The start-up read is not in `inflight`: judge it by when it began. A list inside that read waits on the
      // gate the refresh itself waits on, so a queued refresh starts before this await.
      startupAwaited = true;
      const startupReadThrough = readCoverageThrough(edited);
      startupCoverage = startupReadThrough;
      const pending = startupRefreshNow(instance.startupModelRefresh).catch(() => {});
      startupPending = pending;
      try {
        await pending;
      } finally {
        if (startupPending === pending) startupPending = null;
      }
      if (disposed) return;
      // The start-up read may have saved a newer list. A save during it is newer than `edited`, and the completion
      // may already be reading that mtime: join that read instead of returning the list it began with.
      includeSavedReadTime();
      const seenNow = mtime();
      const started = inflight;
      if (started) return followUpIfEdited(started, allowFollowUp);
      if (coveredConfigMtime !== null && seenNow === coveredConfigMtime) return;
      // A save dated on this read's own stamp can still be newer than the mtime the wait began with.
      const changedSinceStartup = startupReadThrough < seenNow;
      if (catalogCoveredThrough !== null && !(seenNow > catalogCoveredThrough) && !changedSinceStartup) return;
      if (!catalogConfirmed(instance)) retryAt = now() + CONFIG_REFRESH_RETRY_MS;
      if (now() < retryAt) return;
      if (changedSinceStartup && allowFollowUp) return refreshIfEdited(false, startupReadThrough);
    }
    if (now() < retryAt) return;
    return followUpIfEdited(refreshCatalog(mtime()), allowFollowUp);
  };

  const refreshWhenDue = (retryEmpty: boolean) => {
    if (disposed) return;
    if ((retryEmpty && !instance.models.options.length) || now() - openCodeCatalogRefreshedAt(instanceId) >= everyMs) {
      if (inflight) return;
      void refreshCatalog(mtime());
      return;
    }
    void refreshIfEdited();
  };

  const timer = setInterval(() => refreshWhenDue(true), schedule.checkMs ?? REFRESH_CHECK_MS);
  timer.unref?.();
  void (instance.startupModelRefresh ?? Promise.resolve()).finally(() => refreshWhenDue(false)).catch(() => {});
  const dispose = instance.dispose.bind(instance);
  instance.dispose = async () => {
    disposed = true;
    clearInterval(timer);
    await dispose();
  };
  return refreshIfEdited;
}
