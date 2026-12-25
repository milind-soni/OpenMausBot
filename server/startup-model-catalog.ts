import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { isEffortLevel } from "../shared/wire.ts";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelCatalog } from "./contracts.ts";
import { buildStamp } from "./environment.ts";
import { boxMemory, isSmallBox } from "./box-memory.ts";
import { afterFirstEngineRead, afterStartupRead } from "./first-engine-read.ts";

const SAFE_INSTANCE_ID = /^[\w.-]+$/;
/** A list this server's build read this recently is used as it is at start; an older one, or one an earlier build read,
 * is read again in the background. A sleeping Cloud wakes many times an hour, and each read can start the engine's CLI. */
export const STARTUP_MODEL_CACHE_FRESH_MS = 6 * 60 * 60_000;
/** Engines opened since this server started: opening one again means its key or settings just changed. */
const openedThisRun = new Set<string>();
const invalidated = new Set<string>();
const notedCheckedAt = new Map<string, number | null>();

export function startupModelCachePath(instanceId: string): string | null {
  if (!SAFE_INSTANCE_ID.test(instanceId)) return null;
  return join(DATA_DIR, "providers", "engine-models", `${instanceId}.json`);
}

export function forgetStartupModelCache(instanceId: string): void {
  const path = startupModelCachePath(instanceId);
  if (!path) return;
  notedCheckedAt.delete(instanceId);
  try { rmSync(path, { force: true }); } catch { invalidated.add(instanceId); }
}

export function laterStartup(): boolean {
  try {
    const parsed = JSON.parse(readFileSync(join(DATA_DIR, "bots.json"), "utf8")) as unknown;
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

function variantList(value: unknown): Array<{ id: string; label: string }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const variants = value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const variant = entry as { id?: unknown; label?: unknown };
    return typeof variant.id === "string" && typeof variant.label === "string"
      ? [{ id: variant.id, label: variant.label }]
      : [];
  });
  return variants.length || (Array.isArray(value) && value.length === 0) ? variants : undefined;
}

function catalogFrom(value: unknown): ModelCatalog | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { default?: unknown; options?: unknown };
  if (typeof raw.default !== "string" || !Array.isArray(raw.options) || raw.options.length === 0) return null;
  const options: ModelCatalog["options"] = [];
  for (const entry of raw.options) {
    if (!entry || typeof entry !== "object") return null;
    const option = entry as {
      id?: unknown;
      label?: unknown;
      custom?: unknown;
      loaded?: unknown;
      provider?: unknown;
      contextWindow?: unknown;
      effortLevels?: unknown;
      variants?: unknown;
      orgBlocked?: unknown;
      needsCliUpdate?: unknown;
    };
    if (typeof option.id !== "string" || typeof option.label !== "string") return null;
    const effortLevels = Array.isArray(option.effortLevels) ? option.effortLevels.filter(isEffortLevel) : undefined;
    const variants = variantList(option.variants);
    options.push({
      id: option.id,
      label: option.label,
      ...(option.custom === true ? { custom: true } : {}),
      ...(option.loaded === true ? { loaded: true } : {}),
      ...(typeof option.provider === "string" ? { provider: option.provider } : {}),
      ...(typeof option.contextWindow === "number" && Number.isFinite(option.contextWindow)
        ? { contextWindow: option.contextWindow }
        : {}),
      ...(effortLevels?.length ? { effortLevels } : {}),
      ...(variants ? { variants } : {}),
      ...(option.orgBlocked === true ? { orgBlocked: true as const } : {}),
      ...(typeof option.needsCliUpdate === "string" ? { needsCliUpdate: option.needsCliUpdate } : {}),
    });
  }
  return { default: raw.default, options };
}

const unconfirmed = new WeakSet<ModelCatalog>();

/** The engine did not give this list (its CLI timed out, or answered nothing): it is saved, but read again at the next start. */
export function unconfirmedModelCatalog(catalog: ModelCatalog): void {
  unconfirmed.add(catalog);
}

const failedReads = new WeakSet<ModelCatalog>();

export function modelReadFailed(catalog: ModelCatalog): void {
  failedReads.add(catalog);
}

export function modelReadHasFailed(catalog: ModelCatalog): boolean {
  return failedReads.has(catalog);
}

export function modelReadIsUnconfirmed(catalog: ModelCatalog): boolean {
  return unconfirmed.has(catalog);
}

export function carryModelReadMarks(from: ModelCatalog, to: ModelCatalog): void {
  if (from === to) return;
  if (failedReads.has(from)) failedReads.add(to);
  if (unconfirmed.has(from)) unconfirmed.add(to);
}

export function carryUnconfirmedModelCatalog(from: ModelCatalog, to: ModelCatalog): ModelCatalog {
  if (unconfirmed.has(from)) unconfirmed.add(to);
  return to;
}

/** Whether this exact catalog object was marked as not yet read from its engine. */
export function isUnconfirmedModelCatalog(catalog: ModelCatalog): boolean {
  return unconfirmed.has(catalog);
}

export interface StartupModelCacheEntry {
  catalog: ModelCatalog;
  checkedAt: number | null;
  build: string | null;
}

export function notedStartupModelCheckedAt(instanceId: string): number | null | undefined {
  return notedCheckedAt.get(instanceId);
}

function noteCheckedAt(instanceId: string, checkedAt: number | null): void {
  notedCheckedAt.set(instanceId, typeof checkedAt === "number" && Number.isFinite(checkedAt) ? checkedAt : null);
}

function checkedAtOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function readStartupModelCacheEntry(instanceId: string): StartupModelCacheEntry | null {
  const path = startupModelCachePath(instanceId);
  if (!path) return null;
  let checkedAt: number | null = null;
  try {
    if (invalidated.has(instanceId)) return null;
    const raw = JSON.parse(readFileSync(path, "utf8")) as { checkedAt?: unknown; build?: unknown };
    const catalog = catalogFrom(raw);
    if (!catalog) return null;
    checkedAt = checkedAtOf(raw.checkedAt);
    return {
      catalog,
      checkedAt,
      build: typeof raw.build === "string" ? raw.build : null,
    };
  } catch {
    return null;
  } finally {
    noteCheckedAt(instanceId, checkedAt);
  }
}

export function readStartupModelCache(instanceId: string): ModelCatalog | null {
  return readStartupModelCacheEntry(instanceId)?.catalog ?? null;
}

/** `observedAt`: when the list was read; a config edited after it must not count as covered by this list. */
export function writeStartupModelCache(instanceId: string, catalog: ModelCatalog, read: { checkedAt?: number; build?: string; observedAt?: number } = {}): void {
  if (!catalog.options.length) return;
  const path = startupModelCachePath(instanceId);
  if (!path) return;
  const stored = catalogFrom(catalog);
  if (!stored) return;
  const checkedAt = checkedAtOf(read.checkedAt) ?? (unconfirmed.has(catalog) ? 0 : read.observedAt ?? Date.now());
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify({ ...stored, checkedAt, build: read.build ?? buildStamp() }), { durable: false });
  noteCheckedAt(instanceId, checkedAt);
  invalidated.delete(instanceId);
}

/** On a small box the saved lists' refreshes at start wait, past the first engine read, at most this long for the
 * engines' start-up status read; then they run one at a time, each starting once the one before it has finished or has
 * run this long. */
export const SMALL_BOX_CATALOG_WAIT_MS = 15_000;
let smallBoxQueue: Promise<void> = Promise.resolve();
let startupGate: { read: Promise<void>; open: Promise<void> } | null = null;

const settledOrAfter = (promise: Promise<unknown>, ms: number): Promise<void> => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  void promise.then(() => undefined, () => undefined).then(() => { clearTimeout(timer); resolve(); });
});

/** The start-up read, waited for once however many refreshes wait on it. */
function afterStartupGate(wait: number): Promise<void> {
  return afterFirstEngineRead().then(() => {
    const read = afterStartupRead();
    if (startupGate?.read !== read) startupGate = { read, open: settledOrAfter(read, wait) };
    return startupGate.open;
  });
}

/** Refreshes a turn asked for ahead of the queue (`now`), one at a time beside the queue's own. */
let jumpQueue: Promise<void> = Promise.resolve();

/** After the first engine read; on a small box also after the start-up read, then one at a time: each starts the
 * engine's CLI, 190 to 300 MB for several seconds. `now`, for a turn that waits on this engine's list, starts a refresh
 * still waiting once no other refresh asked for that way is running. */
export function startupRefreshTurn(refresh: () => Promise<void>, small: boolean = isSmallBox(boxMemory().bytes), wait: number = SMALL_BOX_CATALOG_WAIT_MS): Promise<void> & { now: () => void } {
  if (!small) return Object.assign(afterFirstEngineRead().then(refresh), { now: () => {} });
  let release!: () => void, jump!: () => void, began = false, jumpRelease: (() => void) | null = null;
  const before = smallBoxQueue;
  smallBoxQueue = new Promise<void>((resolve) => (release = resolve));
  const jumped = new Promise<void>((resolve) => (jump = resolve));
  const turn = Promise.race([before.then(() => afterStartupGate(wait)), jumped]).then(() => {
    began = true;
    const running = Promise.resolve().then(refresh);
    // One that jumped the queue holds no one behind it: they wait for the refreshes queued before them, as before.
    void before.then(() => settledOrAfter(running, wait)).then(release);
    if (jumpRelease) void settledOrAfter(running, wait).then(jumpRelease);
    return running;
  });
  const now = () => {
    if (began || jumpRelease) return;
    const ahead = jumpQueue;
    jumpQueue = new Promise<void>((resolve) => (jumpRelease = resolve));
    void ahead.then(jump);
  };
  return Object.assign(turn, { now });
}

const jumpers = new WeakMap<Promise<void>, () => void>();

/** The engine's startup list refresh, started now if it still waits behind other engines': what a turn on that engine
 * awaits. */
export function startupRefreshNow(pending: Promise<void>): Promise<void> {
  jumpers.get(pending)?.();
  return pending;
}

/** An object, not a promise: an async function cannot hand back a promise without `await` following it. */
export type DeferredStartupModelRefresh = { pending: Promise<void> };

export function openStartupModelCatalog(input: {
  instanceId: string;
  use: (catalog: ModelCatalog) => void;
  current: () => ModelCatalog | null;
  refresh: () => Promise<void>;
  /** mtime of the engine's model config file: one changed after the list was saved refreshes it even when fresh. */
  modelConfigMtimeMs?: () => number | undefined;
  /** Whether the box is small (box-memory.ts), for tests; the box's own size otherwise. */
  small?: boolean;
  now?: number;
}): Promise<null> | DeferredStartupModelRefresh {
  const reopened = openedThisRun.has(input.instanceId);
  openedThisRun.add(input.instanceId);
  const entry = readStartupModelCacheEntry(input.instanceId);
  const cached = entry?.catalog ?? null;
  if (cached) input.use(cached);
  const persist = (observedAt: number) => {
    try {
      const catalog = input.current();
      if (catalog) writeStartupModelCache(input.instanceId, catalog, { observedAt });
    } catch {
    }
  };
  // Stamp the saved list with the time the refresh began, so a config edit during the refresh is still newer on the next start.
  const refresh = () => {
    const observedAt = Date.now();
    return input.refresh().then(() => persist(observedAt));
  };
  if (!laterStartup()) {
    return refresh().then(() => null);
  }
  const checkedAt = entry?.checkedAt ?? -Infinity;
  const age = (input.now ?? Date.now()) - checkedAt;
  if (cached && !reopened && entry?.build === buildStamp() && age >= 0 && age < STARTUP_MODEL_CACHE_FRESH_MS) {
    if ((input.modelConfigMtimeMs?.() ?? -Infinity) <= checkedAt) return Promise.resolve(null);
  }
  // A saved list stands in while the refresh waits; with none the engine would offer no model at all until it runs.
  const turn = cached ? startupRefreshTurn(refresh, input.small ?? isSmallBox(boxMemory().bytes)) : null;
  const pending = (turn ?? Promise.resolve().then(refresh)).then(() => undefined, () => undefined);
  if (turn) jumpers.set(pending, turn.now);
  return { pending };
}
