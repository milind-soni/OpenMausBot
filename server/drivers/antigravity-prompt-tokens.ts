// Per-turn token usage read from Antigravity's native SQLite conversation store.
//
// Adapted from pingdotgg/t3code@6764796ffcc, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/Drivers/antigravityUsageReader.ts (gen_metadata
//     and steps protobuf tags, token formulas, and union-find call deduplication).
import type { DatabaseSync } from "node:sqlite";

import { promptTokenUsage, type PromptTokenUsage } from "./acp/prompt-usage.ts";
import {
  ANTIGRAVITY_MAX_LOG_BYTES,
  ANTIGRAVITY_MAX_STEP_BYTES,
  antigravityMaxRowId,
  antigravityTableColumns,
  decodeProtoFields,
  locateAntigravityConversationDb,
  openAntigravityDbReadOnly,
  probeAntigravityManagedFile,
  protoBytes,
  protoNested,
  protoNumber,
  protoText,
  protoTimestampMs,
  sameAntigravityFile,
  type ProtoFields,
} from "./antigravity-sqlite.ts";

export type AntigravityPromptTokens = PromptTokenUsage & { contextTokens?: number };
export type AntigravityPromptTokensCheck = (result: unknown) => Promise<AntigravityPromptTokens | null>;

export interface AntigravityTokenWait {
  readonly times: number;
  readonly ms: number;
  readonly sleep?: (ms: number, attempt: number) => Promise<void> | void;
}

export interface AntigravityUsageCandidate {
  readonly uncachedInput: number;
  readonly cacheCreation: number;
  readonly cachedInput: number;
  readonly output: number;
  readonly reasoning: number;
  readonly timestampMs: number | null;
  readonly isPrimary: boolean;
  readonly source: "step" | "gen";
  readonly keys: readonly string[];
}

const DEFAULT_WAIT: AntigravityTokenWait = { times: 2, ms: 25 };
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const MAX_ROWS_PER_TABLE = 2048;
const MAX_TURN_DECODE_BYTES = 16 * 1024 * 1024;

// Native Antigravity protobuf tags for generation metadata, step metadata, retries, timestamps, and usage messages.
const ROOT_FIELDS: ReadonlySet<number> = new Set([1]);
const GEN_FIELDS: ReadonlySet<number> = new Set([4, 9, 17]);
const STEP_FIELDS: ReadonlySet<number> = new Set([1, 8, 9, 28]);
const RETRY_FIELDS: ReadonlySet<number> = new Set([2]);
const TIME_WRAPPER_FIELDS: ReadonlySet<number> = new Set([4]);
const TIMESTAMP_FIELDS: ReadonlySet<number> = new Set([1, 2]);
const USAGE_FIELDS: ReadonlySet<number> = new Set([2, 3, 4, 5, 7, 9, 10, 11, 12]);
const DEDUPE_ID_FIELDS = [11, 12, 7] as const;

const none: AntigravityPromptTokensCheck = async () => null;

function candidateFromUsage(
  usage: ProtoFields,
  timestampMs: number | null,
  isPrimary: boolean,
  source: "step" | "gen",
): AntigravityUsageCandidate | null {
  const uncachedInput = protoNumber(usage, 2);
  const rawOutput = protoNumber(usage, 3);
  const cacheCreation = protoNumber(usage, 4);
  const cachedInput = protoNumber(usage, 5);
  const thinking = protoNumber(usage, 9);
  const completion = protoNumber(usage, 10);
  const output = Math.max(rawOutput, thinking + completion);
  const reasoning = Math.min(output, thinking);
  if (uncachedInput + cacheCreation + cachedInput + output <= 0) return null;
  const keys: string[] = [];
  for (const field of DEDUPE_ID_FIELDS) {
    const id = protoText(usage, field);
    if (id) keys.push(`${field}:${id}`);
  }
  return { uncachedInput, cacheCreation, cachedInput, output, reasoning, timestampMs, isPrimary, source, keys };
}

/** Decodes retry and primary usage records (retries first, then primary) from a single `gen_metadata.data` (`step = false`) or `steps.metadata` (`step = true`) blob. */
export function decodeAntigravityUsageBlob(bytes: Uint8Array, step: boolean): AntigravityUsageCandidate[] {
  const root = decodeProtoFields(bytes, step ? STEP_FIELDS : ROOT_FIELDS);
  let data: ProtoFields;
  if (step) {
    data = root;
  } else {
    const outer = protoBytes(root, 1);
    if (outer === undefined) return [];
    data = decodeProtoFields(outer, GEN_FIELDS);
  }
  const timestampMs = step
    ? protoTimestampMs(protoNested(data, 8, TIMESTAMP_FIELDS)) ?? protoTimestampMs(protoNested(data, 1, TIMESTAMP_FIELDS))
    : protoTimestampMs(protoNested(protoNested(data, 9, TIME_WRAPPER_FIELDS), 4, TIMESTAMP_FIELDS));
  const usages: Array<{ readonly usage: ProtoFields; readonly isPrimary: boolean }> = [];
  // Emit retries before primary so chronological tie-breaking always selects the final primary call.
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = protoBytes(decodeProtoFields(retry, RETRY_FIELDS), 2);
    // Copy embedded usage bytes so decoded slices never retain the full row blob.
    if (retryUsage !== undefined) usages.push({ usage: decodeProtoFields(retryUsage.slice(), USAGE_FIELDS), isPrimary: false });
  }
  const primary = protoBytes(data, step ? 9 : 4);
  if (primary !== undefined) usages.push({ usage: decodeProtoFields(primary.slice(), USAGE_FIELDS), isPrimary: true });
  const out: AntigravityUsageCandidate[] = [];
  const source = step ? "step" : "gen";
  for (const { usage, isPrimary } of usages) {
    const candidate = candidateFromUsage(usage, timestampMs, isPrimary, source);
    if (candidate !== null) out.push(candidate);
  }
  return out;
}

interface UsageGroup {
  uncachedInput: number;
  cacheCreation: number;
  cachedInput: number;
  output: number;
  reasoning: number;
  timestampMs: number | null;
  isPrimary: boolean;
  stepOrder: number | null;
  genOrder: number | null;
  parent: number;
  size: number;
}

function mergeMax(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
}

/** Deduplicates calls across `steps` and `gen_metadata` by shared request IDs and sums per-turn totals. */
export function summarizeAntigravityUsage(candidates: readonly AntigravityUsageCandidate[]): AntigravityPromptTokens | null {
  if (candidates.length === 0) return null;
  const identities = new Map<string, number>();
  const groups: UsageGroup[] = [];
  const find = (index: number): number => {
    let root = index;
    while (groups[root]!.parent !== root) root = groups[root]!.parent;
    while (index !== root) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = root;
      index = parent;
    }
    return root;
  };
  const merge = (left: number, right: number): number => {
    let a = find(left);
    let b = find(right);
    if (a === b) return a;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    target.uncachedInput = Math.max(target.uncachedInput, source.uncachedInput);
    target.cacheCreation = Math.max(target.cacheCreation, source.cacheCreation);
    target.cachedInput = Math.max(target.cachedInput, source.cachedInput);
    target.output = Math.max(target.output, source.output);
    target.reasoning = Math.max(target.reasoning, source.reasoning);
    target.timestampMs = mergeMax(target.timestampMs, source.timestampMs);
    target.isPrimary = target.isPrimary || source.isPrimary;
    target.stepOrder = mergeMax(target.stepOrder, source.stepOrder);
    target.genOrder = mergeMax(target.genOrder, source.genOrder);
    target.size += source.size;
    source.parent = a;
    return a;
  };
  for (const candidate of candidates) {
    const index = groups.length;
    groups.push({
      uncachedInput: candidate.uncachedInput,
      cacheCreation: candidate.cacheCreation,
      cachedInput: candidate.cachedInput,
      output: candidate.output,
      reasoning: candidate.reasoning,
      timestampMs: candidate.timestampMs,
      isPrimary: candidate.isPrimary,
      stepOrder: candidate.source === "step" ? index : null,
      genOrder: candidate.source === "gen" ? index : null,
      parent: index,
      size: 1,
    });
    for (const key of candidate.keys) {
      const existing = identities.get(key);
      if (existing !== undefined) merge(index, existing);
      identities.set(key, index);
    }
  }
  const deduplicated: UsageGroup[] = [];
  for (const [index, group] of groups.entries()) {
    if (group.parent === index) deduplicated.push(group);
  }
  const selectByTableOrder = (items: readonly UsageGroup[]): UsageGroup | undefined => {
    if (items.length === 1) return items[0];
    if (items.every((group) => group.stepOrder !== null)) {
      return items.reduce((best, group) => (group.stepOrder! > best.stepOrder! ? group : best));
    }
    if (items.every((group) => group.genOrder !== null)) {
      return items.reduce((best, group) => (group.genOrder! > best.genOrder! ? group : best));
    }
    return undefined;
  };
  let last: UsageGroup | undefined;
  if (deduplicated.length === 1) {
    last = deduplicated[0];
  } else if (deduplicated.every((group) => group.timestampMs !== null)) {
    let maxTimestamp = -Infinity;
    for (const group of deduplicated) {
      if (group.timestampMs! > maxTimestamp) maxTimestamp = group.timestampMs!;
    }
    const atMaxTimestamp = deduplicated.filter((group) => group.timestampMs === maxTimestamp);
    const hasPrimaryAtMax = atMaxTimestamp.some((group) => group.isPrimary);
    const topGroup = hasPrimaryAtMax ? atMaxTimestamp.filter((group) => group.isPrimary) : atMaxTimestamp;
    last = selectByTableOrder(topGroup);
  } else {
    last = selectByTableOrder(deduplicated);
  }
  let input = 0;
  let cachedInput = 0;
  let output = 0;
  let reasoning = 0;
  for (const call of deduplicated) {
    input += call.uncachedInput + call.cacheCreation + call.cachedInput;
    cachedInput += call.cachedInput;
    output += call.output;
    reasoning += call.reasoning;
  }
  if (input + output <= 0) return null;
  const contextTokens = last ? last.uncachedInput + last.cacheCreation + last.cachedInput + last.output : 0;
  return {
    input,
    output,
    cachedInput,
    ...(reasoning > 0 ? { reasoning } : {}),
    ...(contextTokens > 0 ? { contextTokens } : {}),
  };
}

function iterateBoundedBlobs(
  db: DatabaseSync,
  table: "gen_metadata" | "steps",
  column: "data" | "metadata",
  afterRowId: number,
): IterableIterator<{ blob?: unknown }> {
  // typeof() and length() inspect SQLite record headers without reading oversized blobs or non-blobs into memory, and
  // iterate() streams one row at a time so at most a single <= 1 MiB blob is live before the turn byte cap applies.
  return db
    .prepare(
      `SELECT CASE WHEN typeof(${column}) = 'blob' AND length(${column}) <= ? THEN ${column} ELSE NULL END AS blob
       FROM ${table}
       WHERE rowid > ?
       ORDER BY rowid ASC
       LIMIT ?`,
    )
    .iterate(ANTIGRAVITY_MAX_STEP_BYTES, afterRowId, MAX_ROWS_PER_TABLE) as IterableIterator<{ blob?: unknown }>;
}

interface SnapshotWatermarks {
  readonly genMaxRowId: number;
  readonly stepsMaxRowId: number;
}

function readWatermarks(file: string): SnapshotWatermarks {
  return openAntigravityDbReadOnly(
    file,
    (db) => ({
      genMaxRowId: antigravityTableColumns(db, "gen_metadata").size > 0 ? antigravityMaxRowId(db, "gen_metadata") : -1,
      stepsMaxRowId: antigravityTableColumns(db, "steps").size > 0 ? antigravityMaxRowId(db, "steps") : -1,
    }),
    { snapshot: true },
  );
}

type TurnReadOutcome =
  | { readonly kind: "unsupported" }
  | { readonly kind: "empty" }
  | { readonly kind: "rows"; readonly tokens: AntigravityPromptTokens };

function readTurnUsage(file: string, watermarks: SnapshotWatermarks, allowUninitialized: boolean): TurnReadOutcome {
  return openAntigravityDbReadOnly(
    file,
    (db) => {
      const hasGen = antigravityTableColumns(db, "gen_metadata").has("data");
      const hasSteps = antigravityTableColumns(db, "steps").has("metadata");
      if (!hasGen && !hasSteps) {
        if (allowUninitialized && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get() === undefined) {
          return { kind: "empty" };
        }
        return { kind: "unsupported" };
      }
      const candidates: AntigravityUsageCandidate[] = [];
      let remainingBytes = MAX_TURN_DECODE_BYTES;
      const scan = (table: "gen_metadata" | "steps", column: "data" | "metadata", afterRowId: number, step: boolean) => {
        const iter = iterateBoundedBlobs(db, table, column, afterRowId);
        let done = false;
        try {
          while (remainingBytes > 0) {
            const next = iter.next();
            if (next.done) {
              done = true;
              break;
            }
            const blob = next.value.blob;
            if (!(blob instanceof Uint8Array)) continue;
            if (blob.byteLength > remainingBytes) break;
            remainingBytes -= blob.byteLength;
            try {
              for (const candidate of decodeAntigravityUsageBlob(blob, step)) candidates.push(candidate);
            } catch {}
          }
        } finally {
          if (!done) iter.return?.();
        }
      };
      if (hasSteps) scan("steps", "metadata", watermarks.stepsMaxRowId, true);
      if (hasGen) scan("gen_metadata", "data", watermarks.genMaxRowId, false);
      const tokens = summarizeAntigravityUsage(candidates);
      return tokens === null ? { kind: "empty" } : { kind: "rows", tokens };
    },
    { snapshot: true },
  );
}

/**
 * Called before `session/prompt` with the Antigravity session environment (`GEMINI_HOME`). The returned check reads
 * only rows added to this session's unlinked SQLite conversation database during the turn and summarizes their token
 * usage. Never throws.
 */
export async function watchAntigravityPromptTokens(
  env: Record<string, string | undefined>,
  sessionId: string,
  wait: AntigravityTokenWait = DEFAULT_WAIT,
): Promise<AntigravityPromptTokensCheck> {
  try {
    const profileDirectory = env.GEMINI_HOME?.trim();
    if (!profileDirectory) return none;
    const located = await locateAntigravityConversationDb(profileDirectory, sessionId);
    if (located === undefined) return none;
    let watermarks: SnapshotWatermarks = { genMaxRowId: -1, stepsMaxRowId: -1 };
    if (located.file !== undefined) {
      if (located.file.info.size > BigInt(ANTIGRAVITY_MAX_LOG_BYTES)) return none;
      try {
        watermarks = readWatermarks(located.file.path);
      } catch {
        return none;
      }
    }
    let identity = located.file?.info;
    const existedBefore = located.file !== undefined;
    return async (result) => {
      try {
        if (promptTokenUsage(result) !== null) return null;
        const attempts = Math.max(0, wait.times);
        const sleep = wait.sleep ?? defaultSleep;
        for (let attempt = 0; attempt <= attempts; attempt++) {
          if (attempt > 0) await sleep(wait.ms, attempt);
          const probed = await probeAntigravityManagedFile(located.root, located.segments);
          if (probed.kind === "unsafe") return null;
          if (probed.kind === "missing") {
            if (identity !== undefined) return null;
            continue;
          }
          if (!sameAntigravityFile(identity, probed.entry.info) || probed.entry.info.size > BigInt(ANTIGRAVITY_MAX_LOG_BYTES)) {
            return null;
          }
          identity ??= probed.entry.info;
          const outcome = readTurnUsage(probed.entry.path, watermarks, !existedBefore);
          if (outcome.kind === "rows") return outcome.tokens;
          if (outcome.kind === "unsupported") return null;
        }
        return null;
      } catch {
        return null;
      }
    };
  } catch {
    return none;
  }
}
