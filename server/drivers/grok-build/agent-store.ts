// Per-agent isolated JSONL stores with cross-process directory locking and read-only migration from legacy flat stores.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  AgentOptions,
  LocalAgentDocument,
  LocalAgentStore,
  LocalAgentStoreAgents,
  LocalAgentStoreCheckpoints,
  LocalAgentStoreRunEvents,
  LocalAgentStoreRuns,
} from "@cursor/sdk";
import { isWindowsSharingRace, retryWindowsSharing, RM_RETRY_OPTIONS, sleep } from "./fs-retry.ts";

export type GrokBuildStore = NonNullable<NonNullable<AgentOptions["local"]>["store"]>;
export type JsonlStoreCtor = new (rootDir: string) => GrokBuildStore;

const LOCK_FILENAME = ".lock";
const REAP_LOCK_FILENAME = ".lock.reap";
const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const DEFAULT_UNREADABLE_STALE_MS = 5_000;
/** A lock covers one JSONL rewrite; one this old outlived its holder even if its pid now names another process. */
const DEFAULT_HELD_STALE_MS = 60_000;
const CORRUPT_CHECKPOINT_RE = /Corrupt local agent (?:checkpoint|store)\b/i;

const inProcessLocks = new Map<string, Promise<unknown>>();
const ownedLockTokens = new Set<string>();

export class CorruptCheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorruptCheckpointError";
  }
}

export function isCorruptCheckpointError(error: unknown): boolean {
  if (error instanceof CorruptCheckpointError) return true;
  const message = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return CORRUPT_CHECKPOINT_RE.test(message);
}

export function agentDirKey(agentId: string): string {
  return createHash("sha256").update(agentId).digest("hex");
}

export function agentStoreDir(storeDir: string, agentId: string): string {
  return join(storeDir, "by-agent", agentDirKey(agentId));
}

function isLocalAgentStore(value: unknown): value is LocalAgentStore {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<LocalAgentStore>;
  return (
    typeof candidate.agents === "object" && candidate.agents !== null
    && typeof candidate.checkpoints === "object" && candidate.checkpoints !== null
    && typeof candidate.runs === "object" && candidate.runs !== null
    && typeof candidate.runEvents === "object" && candidate.runEvents !== null
  );
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseLockRecord(raw: string): { pid: number; token: string } | null {
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown } | null;
    if (
      parsed && typeof parsed === "object"
      && typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0
      && typeof parsed.token === "string" && parsed.token.length > 0
    ) {
      return { pid: parsed.pid, token: parsed.token };
    }
    return null;
  } catch {
    return null;
  }
}

async function serializeInProcess<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = inProcessLocks.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(fn);
  const settled = current.then(() => {}, () => {});
  inProcessLocks.set(key, settled);
  try {
    return await current;
  } finally {
    if (inProcessLocks.get(key) === settled) inProcessLocks.delete(key);
  }
}

function isStaleLock(raw: string, mtimeMs: number, unreadableStaleMs: number): boolean {
  if (Date.now() - mtimeMs > DEFAULT_HELD_STALE_MS) return true;
  const record = parseLockRecord(raw);
  if (!record) return Date.now() - mtimeMs > unreadableStaleMs;
  if (record.pid === process.pid) return !ownedLockTokens.has(record.token);
  return !isProcessAlive(record.pid);
}

async function readStaleLock(path: string, unreadableStaleMs: number): Promise<string | undefined> {
  const [raw, { mtimeMs }] = await Promise.all([readFile(path, "utf8"), stat(path)]);
  return isStaleLock(raw, mtimeMs, unreadableStaleMs) ? raw : undefined;
}

function lockDisappeared(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return true;
  if (isWindowsSharingRace(code)) return false;
  throw error;
}

async function releaseOwnedLock(path: string, token: string): Promise<void> {
  try {
    await retryWindowsSharing(10, async () => {
      const raw = await readFile(path, "utf8");
      if (parseLockRecord(raw)?.token === token) await unlink(path);
    });
  } catch {
  } finally {
    ownedLockTokens.delete(token);
  }
}

/**
 * Serializes stale `.lock` removal behind a short-lived exclusive `.lock.reap` guard so two concurrent waiters
 * inspecting the same dead lock cannot have the second waiter unlink the first waiter's newly acquired live lock.
 */
async function tryReclaimStaleLock(lockPath: string, reapPath: string, unreadableStaleMs: number): Promise<boolean> {
  let expectedRaw: string | undefined;
  try {
    expectedRaw = await readStaleLock(lockPath, unreadableStaleMs);
  } catch (error) {
    return lockDisappeared(error);
  }
  if (expectedRaw === undefined) return false;

  const reapToken = `${process.pid}:reap:${randomUUID()}`;
  ownedLockTokens.add(reapToken);
  try {
    await writeFile(reapPath, JSON.stringify({ pid: process.pid, token: reapToken, at: Date.now() }), { flag: "wx", mode: 0o600 });
  } catch (error) {
    ownedLockTokens.delete(reapToken);
    const code = (error as NodeJS.ErrnoException).code;
    if (isWindowsSharingRace(code)) return false;
    if (code !== "EEXIST") throw error;
    try {
      const reapRaw = await readStaleLock(reapPath, unreadableStaleMs);
      if (reapRaw !== undefined && await readFile(reapPath, "utf8") === reapRaw) await unlink(reapPath);
    } catch (inspectError) {
      const inspectCode = (inspectError as NodeJS.ErrnoException).code;
      if (inspectCode !== "ENOENT" && !isWindowsSharingRace(inspectCode)) throw inspectError;
    }
    return false;
  }

  try {
    const currentRaw = await readFile(lockPath, "utf8");
    if (currentRaw !== expectedRaw) return false;
    await unlink(lockPath);
    return true;
  } catch (error) {
    return lockDisappeared(error);
  } finally {
    await releaseOwnedLock(reapPath, reapToken);
  }
}

/** Coordinates reads and writes inside one store directory across concurrent Node processes. */
export async function withDirectoryLock<T>(
  dir: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; unreadableStaleMs?: number } = {},
): Promise<T> {
  const resolvedDir = resolve(dir);
  const lockPath = join(resolvedDir, LOCK_FILENAME);
  const reapPath = join(resolvedDir, REAP_LOCK_FILENAME);
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const unreadableStaleMs = options.unreadableStaleMs ?? DEFAULT_UNREADABLE_STALE_MS;

  return serializeInProcess(resolvedDir, async () => {
    await mkdir(resolvedDir, { recursive: true, mode: 0o700 });
    const token = `${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      ownedLockTokens.add(token);
      try {
        await writeFile(lockPath, JSON.stringify({ pid: process.pid, token, at: Date.now() }), { flag: "wx", mode: 0o600 });
        break;
      } catch (error) {
        ownedLockTokens.delete(token);
        const code = (error as NodeJS.ErrnoException).code;
        let retryImmediately = false;
        if (code === "ENOENT") {
          await mkdir(resolvedDir, { recursive: true, mode: 0o700 });
          retryImmediately = true;
        } else if (code === "EEXIST") {
          retryImmediately = await tryReclaimStaleLock(lockPath, reapPath, unreadableStaleMs);
        } else if (!isWindowsSharingRace(code)) {
          throw error;
        }

        if (!retryImmediately && Date.now() < deadline) await sleep(10 + Math.floor(Math.random() * 25));
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for agent store lock in ${resolvedDir}`);
      }
    }

    try {
      return await fn();
    } finally {
      await releaseOwnedLock(lockPath, token);
    }
  });
}

function lockedBackingStore(Ctor: JsonlStoreCtor, dir: string): LocalAgentStore {
  const inner = new Ctor(dir) as unknown as LocalAgentStore;
  const run = <T>(fn: () => Promise<T>) => withDirectoryLock(dir, fn);
  return {
    agents: {
      get: (input) => run(() => inner.agents.get(input)),
      create: (input) => run(() => inner.agents.create(input)),
      update: (input) => run(() => inner.agents.update(input)),
      delete: (input) => run(() => inner.agents.delete(input)),
      list: (input) => run(() => inner.agents.list(input)),
    },
    checkpoints: {
      get: (input) => run(() => inner.checkpoints.get(input)),
      create: (input) => run(() => inner.checkpoints.create(input)),
      update: (input) => run(() => inner.checkpoints.update(input)),
      delete: (input) => run(() => inner.checkpoints.delete(input)),
      list: (input) => run(() => inner.checkpoints.list(input)),
    },
    runs: {
      get: (input) => run(() => inner.runs.get(input)),
      create: (input) => run(() => inner.runs.create(input)),
      update: (input) => run(() => inner.runs.update(input)),
      delete: (input) => run(() => inner.runs.delete(input)),
      list: (input) => run(() => inner.runs.list(input)),
    },
    runEvents: {
      append: (input) => run(() => inner.runEvents.append(input)),
      list: (input) => run(() => inner.runEvents.list(input)),
      delete: (input) => run(() => inner.runEvents.delete(input)),
    },
  };
}

/** Routes SDK local-store calls into a locked per-agent directory under `storeDir/by-agent/<sha256>`. */
export function createIsolatedAgentStore(
  sdk: { JsonlLocalAgentStore: JsonlStoreCtor },
  storeDir: string,
  knownAgentId?: string,
): GrokBuildStore & { readonly rootDir: string } {
  const rootDir = knownAgentId ? agentStoreDir(storeDir, knownAgentId) : storeDir;
  const probe = new sdk.JsonlLocalAgentStore(rootDir);
  if (!isLocalAgentStore(probe)) return probe as GrokBuildStore & { readonly rootDir: string };

  const stores = new Map<string, LocalAgentStore>();
  const runAgents = new Map<string, string>();
  const storeFor = (agentId: string): LocalAgentStore => {
    let store = stores.get(agentId);
    if (!store) {
      store = lockedBackingStore(sdk.JsonlLocalAgentStore, agentStoreDir(storeDir, agentId));
      stores.set(agentId, store);
    }
    return store;
  };
  let primary: LocalAgentStore | null = knownAgentId ? storeFor(knownAgentId) : null;
  const bind = (agentId: string): LocalAgentStore => {
    const store = storeFor(agentId);
    primary ??= store;
    return store;
  };

  const agents: LocalAgentStoreAgents = {
    get: (input) => bind(input.agentId).agents.get(input),
    create: (input) => bind(input.agent.agentId).agents.create(input),
    update: (input) => bind(input.agent.agentId).agents.update(input),
    delete: async (input) => {
      const ids = input.filter.agentIds;
      if (ids?.length) {
        for (const id of ids) await storeFor(id).agents.delete({ filter: { ...input.filter, agentIds: [id] } });
        return;
      }
      if (primary) await primary.agents.delete(input);
    },
    list: async (input) => (primary ? primary.agents.list(input) : { items: [] }),
  };

  const checkpoints: LocalAgentStoreCheckpoints = {
    get: (input) => bind(input.agentId).checkpoints.get(input),
    create: (input) => bind(input.agentId).checkpoints.create(input),
    update: (input) => bind(input.agentId).checkpoints.update(input),
    delete: async (input) => {
      const ids = input.filter.agentIds;
      if (ids?.length) {
        for (const id of ids) await storeFor(id).checkpoints.delete({ filter: { ...input.filter, agentIds: [id] } });
        return;
      }
      if (primary) await primary.checkpoints.delete(input);
    },
    list: async (input) => {
      const ids = input?.filter?.agentIds;
      const target = ids?.length === 1 ? storeFor(ids[0]!) : primary;
      return target ? target.checkpoints.list(input) : { items: [] };
    },
  };

  const runs: LocalAgentStoreRuns = {
    get: (input) => {
      runAgents.set(input.runId, input.agentId);
      return bind(input.agentId).runs.get(input);
    },
    create: (input) => {
      runAgents.set(input.run.runId, input.run.agentId);
      return bind(input.run.agentId).runs.create(input);
    },
    update: (input) => {
      runAgents.set(input.run.runId, input.run.agentId);
      return bind(input.run.agentId).runs.update(input);
    },
    delete: async (input) => {
      const ids = input.filter.agentIds;
      if (ids?.length) {
        for (const id of ids) await storeFor(id).runs.delete({ filter: { ...input.filter, agentIds: [id] } });
        return;
      }
      if (primary) await primary.runs.delete(input);
    },
    list: async (input) => {
      const ids = input?.filter?.agentIds;
      const target = ids?.length === 1 ? storeFor(ids[0]!) : primary;
      if (!target) return { items: [] };
      const result = await target.runs.list(input);
      for (const run of result.items) runAgents.set(run.runId, run.agentId);
      return result;
    },
  };

  const runEvents: LocalAgentStoreRunEvents = {
    append: (input) => {
      const agentId = runAgents.get(input.runId);
      const target = agentId ? storeFor(agentId) : primary;
      if (!target) throw new Error(`Unknown run ${input.runId}`);
      return target.runEvents.append(input);
    },
    list: async (input) => {
      const agentId = runAgents.get(input.runId);
      const target = agentId ? storeFor(agentId) : primary;
      return target ? target.runEvents.list(input) : { items: [] };
    },
    delete: async (input) => {
      const runIds = input.filter.runIds;
      if (!runIds?.length) {
        if (primary) await primary.runEvents.delete(input);
        return;
      }
      const grouped = new Map<LocalAgentStore, string[]>();
      for (const runId of runIds) {
        const agentId = runAgents.get(runId);
        const target = agentId ? storeFor(agentId) : primary;
        if (!target) continue;
        let list = grouped.get(target);
        if (!list) {
          list = [];
          grouped.set(target, list);
        }
        list.push(runId);
      }
      for (const [target, ids] of grouped) await target.runEvents.delete({ filter: { runIds: ids } });
    },
  };

  return { rootDir, agents, checkpoints, runs, runEvents } as unknown as GrokBuildStore & { readonly rootDir: string };
}

async function readOrCorrupt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (isCorruptCheckpointError(error)) {
      throw new CorruptCheckpointError(error instanceof Error ? error.message : String(error));
    }
    throw error;
  }
}

/**
 * The SDK's `checkpoints.get` parses the whole shared file per blob, so an agent's blobs are copied in one pass over
 * `checkpoints.ndjson` in the SDK's own row shape (`@cursor/sdk` 1.7.0).
 */
async function legacyCheckpointLines(legacyDir: string, agentId: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(join(legacyDir, "checkpoints.ndjson"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let row: { agentId?: unknown; blobId?: unknown; dataBase64?: unknown } | null;
    try {
      row = JSON.parse(line) as typeof row;
    } catch {
      continue;
    }
    if (!row || row.agentId !== agentId || typeof row.blobId !== "string" || typeof row.dataBase64 !== "string" || seen.has(row.blobId)) continue;
    seen.add(row.blobId);
    lines.push(JSON.stringify({ agentId, blobId: row.blobId, dataBase64: row.dataBase64 }));
  }
  return lines;
}

async function copyLegacyAgent(
  legacy: LocalAgentStore,
  legacyDir: string,
  staging: LocalAgentStore,
  stagingDir: string,
  legacyDoc: LocalAgentDocument,
): Promise<void> {
  const agentId = legacyDoc.agentId;
  const checkpointLines = await legacyCheckpointLines(legacyDir, agentId);
  if (checkpointLines.length > 0) {
    writeFileSync(join(stagingDir, "checkpoints.ndjson"), `${checkpointLines.join("\n")}\n`, { mode: 0o600 });
  }

  const eventLines: string[] = [];
  let runCursor: string | undefined;
  for (;;) {
    const page = await readOrCorrupt(() => legacy.runs.list({ filter: { agentIds: [agentId], cursor: runCursor } }));
    for (const run of page.items) {
      await staging.runs.create({ run });
      let afterOffset: string | undefined;
      for (;;) {
        const events = await readOrCorrupt(() => legacy.runEvents.list({ runId: run.runId, afterOffset }));
        for (const ev of events.items) {
          eventLines.push(JSON.stringify({
            runId: ev.runId,
            seq: ev.seq,
            offset: ev.offset,
            eventType: ev.eventType,
            payload: ev.payload ?? null,
            payloadRef: ev.payloadRef ?? null,
            idempotencyKey: ev.idempotencyKey ?? null,
            createdAt: new Date(ev.createdAt).toISOString(),
          }));
        }
        if (!events.nextOffset || events.nextOffset === afterOffset) break;
        afterOffset = events.nextOffset;
      }
    }
    if (!page.nextCursor || page.nextCursor === runCursor) break;
    runCursor = page.nextCursor;
  }
  if (eventLines.length > 0) {
    writeFileSync(join(stagingDir, "run_events.ndjson"), `${eventLines.join("\n")}\n`, { mode: 0o600 });
  }

  await staging.agents.create({ agent: legacyDoc });
}

async function commitMigration(stagingDir: string, dir: string): Promise<void> {
  await retryWindowsSharing(8, async () => {
    try {
      await rename(stagingDir, dir);
    } catch (error) {
      if (!existsSync(join(dir, "agents.ndjson"))) throw error;
    }
  });
}

/**
 * Prepares an isolated store before `Agent.resume(agentId, ...)`: lazily migrates an intact legacy record from `storeDir`
 * without touching the legacy files, and verifies `latestCheckpoint.rootBlobId` exists so corrupted sessions fail in
 * `session/load` and rebuild cleanly instead of failing mid-prompt.
 */
export async function prepareResumeStore(
  sdk: { JsonlLocalAgentStore: JsonlStoreCtor },
  storeDir: string,
  agentId: string,
): Promise<GrokBuildStore> {
  const dir = agentStoreDir(storeDir, agentId);
  const probe = new sdk.JsonlLocalAgentStore(dir);
  if (!isLocalAgentStore(probe)) return probe;

  const isolated = createIsolatedAgentStore(sdk, storeDir, agentId) as unknown as LocalAgentStore & GrokBuildStore;
  let doc = existsSync(join(dir, "agents.ndjson")) ? await readOrCorrupt(() => isolated.agents.get({ agentId })) : null;

  if (!doc && existsSync(join(storeDir, "agents.ndjson"))) {
    const legacy = new sdk.JsonlLocalAgentStore(storeDir) as unknown as LocalAgentStore;
    const legacyDoc = await readOrCorrupt(() => legacy.agents.get({ agentId }));
    if (legacyDoc) {
      if (legacyDoc.latestCheckpoint?.rootBlobId) {
        const rootBlob = await readOrCorrupt(() => legacy.checkpoints.get({ agentId, blobId: legacyDoc.latestCheckpoint!.rootBlobId }));
        if (!rootBlob) {
          throw new CorruptCheckpointError(`Corrupt local agent checkpoint: missing root blob ${legacyDoc.latestCheckpoint.rootBlobId} for agent ${agentId}`);
        }
      }
      const byAgentRoot = join(storeDir, "by-agent");
      mkdirSync(byAgentRoot, { recursive: true, mode: 0o700 });
      const stagingDir = join(byAgentRoot, `.migrating-${agentDirKey(agentId)}-${process.pid}-${randomUUID().slice(0, 8)}`);
      mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      try {
        const staging = new sdk.JsonlLocalAgentStore(stagingDir) as unknown as LocalAgentStore;
        await copyLegacyAgent(legacy, storeDir, staging, stagingDir, legacyDoc);
        await commitMigration(stagingDir, dir);
      } finally {
        try {
          rmSync(stagingDir, { recursive: true, force: true, ...RM_RETRY_OPTIONS });
        } catch {
        }
      }
      doc = await readOrCorrupt(() => isolated.agents.get({ agentId }));
    }
  }

  if (doc?.latestCheckpoint?.rootBlobId) {
    const root = await readOrCorrupt(() => isolated.checkpoints.get({ agentId, blobId: doc.latestCheckpoint!.rootBlobId }));
    if (!root) {
      throw new CorruptCheckpointError(`Corrupt local agent checkpoint: missing root blob ${doc.latestCheckpoint.rootBlobId} for agent ${agentId}`);
    }
  }

  return isolated;
}
