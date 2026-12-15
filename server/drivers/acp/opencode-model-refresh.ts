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

/** Reads the instance's models again past every cache once they are `everyMs` old, and when `configMtimeMs` is newer
 * than the list already saved. Checked once its start-up read is done and every `checkMs` after, on the wall clock,
 * which keeps counting while a Cloud is suspended. Returns the check a model list runs, so an unchanged file does not
 * discover again. */
export function keepOpenCodeModelsFresh(instance: ProviderInstance, instanceId: string, schedule: OpenCodeRefreshSchedule = {}): () => Promise<void> {
  const now = schedule.now ?? Date.now;
  const everyMs = schedule.everyMs ?? OPENCODE_MODEL_REFRESH_MS;
  let disposed = false;
  /** When the catalog in hand was read: the saved list's checkedAt (stamped when its read began) first. A config saved after this is read again. */
  let covered: number | null = null;
  /** mtime of the config file that read saw unchanged. Kept apart from `covered` so a future-dated file does not hide a later save. */
  let coveredMtime: number | null = null;
  /** The read under way, and the config mtime seen when it began. */
  let inflight: { done: Promise<void>; seen: number } | null = null;
  let retryAt = 0;
  /** The start-up read's settled promise stays on the instance, so it is waited for and judged only once. */
  let startupAwaited = false;
  /** The start-up promise a list is already awaiting. A second list waits for it, then judges the same result. */
  let startupPending: Promise<void> | null = null;

  const mtime = () => schedule.configMtimeMs?.() ?? Number.NEGATIVE_INFINITY;

  const savedCheckedAt = () => {
    const noted = notedStartupModelCheckedAt(instanceId);
    const checkedAt = noted !== undefined ? noted : readStartupModelCacheEntry(instanceId)?.checkedAt;
    return typeof checkedAt === "number" && checkedAt > 0 ? checkedAt : null;
  };

  /** Moves `covered` up to the saved list's stamp, never down: an unconfirmed list is stamped 0. */
  const syncCovered = () => {
    const saved = savedCheckedAt();
    if (saved !== null && (covered === null || saved > covered)) covered = saved;
  };

  /** When the read under way in the catalog began, if it began before `seen` was taken. */
  const beganBefore = (seen: number) => {
    const began = modelReadBeganAt(instanceId);
    return began !== undefined && began < seen ? began : seen;
  };

  /** One fresh read. Once it returns, its catalog covers the config as it was when that read began (`seen`), unless
   * the read failed or is unconfirmed. A fresh read already under way (Settings' Refresh) is shared, so the read may
   * have begun earlier. */
  const read = (seen: number): { done: Promise<void>; seen: number } => {
    const entry = { seen, done: Promise.resolve() };
    entry.done = (async () => {
      let confirmed = false;
      try {
        const calledAt = Date.now();
        const before = modelReadBeganAt(instanceId);
        const pending = instance.refreshModels?.();
        const began = modelReadBeganAt(instanceId);
        // A read this call started began at or after the call; one already under way began before it.
        const startedHere = began !== undefined && began !== before && began >= calledAt;
        entry.seen = beganBefore(seen);
        await pending;
        confirmed = !modelReadHasFailed(instance.models) && !modelReadIsUnconfirmed(instance.models);
        // A read started here, with the file unchanged until it returned, read this file even when its mtime is ahead
        // of the clock. That mtime stays off `covered`: a later save can be dated earlier than a future-dated file.
        if (confirmed && startedHere) coveredMtime = mtime() === seen ? seen : null;
      } catch {}
      if (inflight === entry) inflight = null;
      if (confirmed) {
        if (covered === null || entry.seen > covered) covered = entry.seen;
        retryAt = 0;
      } else retryAt = now() + CONFIG_REFRESH_RETRY_MS;
    })();
    inflight = entry;
    return entry;
  };

  /** Awaits `running`. When it began before the config's mtime now, its catalog does not cover that save: checks
   * again, which reads once more unless the retry wait after a failed or unconfirmed read is running. */
  const followUp = async (running: { done: Promise<void>; seen: number }, again: boolean): Promise<void> => {
    await running.done;
    if (again && running.seen < mtime() && !disposed) return refreshIfEdited(false, running.seen);
  };

  /** `again`: this call may follow up once on a read that began before the edit. So one list starts at most two reads.
   * `seenBefore`: the mtime that read began with, when this call is its one follow-up. */
  const refreshIfEdited = async (again = true, seenBefore?: number): Promise<void> => {
    if (disposed) return;
    const edited = mtime();
    if (coveredMtime !== null && edited === coveredMtime) return;
    syncCovered();
    // A save dated on the read's own stamp is not after `covered`, and is still newer than the mtime that read began with.
    const changedSinceRead = seenBefore !== undefined && edited > seenBefore;
    if (covered !== null && !(edited > covered) && !changedSinceRead) return;
    if (startupPending) {
      await startupPending;
      if (disposed) return;
      return refreshIfEdited(again, seenBefore);
    }
    if (now() < retryAt) return;
    const running = inflight;
    if (running) return followUp(running, again);
    if (!startupAwaited && instance.startupModelRefresh) {
      // The start-up read is not in `inflight`: judge it by when it began. A list inside that read waits on the
      // gate the refresh itself waits on, so a queued refresh starts before this await.
      startupAwaited = true;
      const startupSeen = beganBefore(edited);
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
      syncCovered();
      const seenNow = mtime();
      const started = inflight;
      if (started) return followUp(started, again);
      if (coveredMtime !== null && seenNow === coveredMtime) return;
      // A save dated on this read's own stamp is not after `covered`, and is still newer than the mtime the wait began with.
      const changedSinceStartup = startupSeen < seenNow;
      if (covered !== null && !(seenNow > covered) && !changedSinceStartup) return;
      if (modelReadHasFailed(instance.models) || modelReadIsUnconfirmed(instance.models)) retryAt = now() + CONFIG_REFRESH_RETRY_MS;
      if (now() < retryAt) return;
      if (changedSinceStartup && again) return refreshIfEdited(false, startupSeen);
    }
    if (now() < retryAt) return;
    return followUp(read(mtime()), again);
  };

  const refreshWhenDue = () => {
    if (disposed) return;
    if (now() - openCodeCatalogRefreshedAt(instanceId) >= everyMs) {
      if (inflight) return;
      void read(mtime());
      return;
    }
    void refreshIfEdited();
  };

  const timer = setInterval(refreshWhenDue, schedule.checkMs ?? REFRESH_CHECK_MS);
  timer.unref?.();
  void (instance.startupModelRefresh ?? Promise.resolve()).then(refreshWhenDue, refreshWhenDue);
  const dispose = instance.dispose.bind(instance);
  instance.dispose = async () => {
    disposed = true;
    clearInterval(timer);
    await dispose();
  };
  return refreshIfEdited;
}
