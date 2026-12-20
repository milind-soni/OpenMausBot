// Per-turn token usage read from Antigravity's native SQLite conversation store.
//
// Adapted from pingdotgg/t3code@6764796ffcc, MIT License, Copyright (c) 2026
// T3 Tools Inc. (full text in third_party/t3-code/LICENSE); modified:
//   - apps/server/src/provider/Drivers/antigravityUsageReader.ts (gen_metadata
//     and steps protobuf tags, token formulas, and union-find call deduplication).
import type { DatabaseSync } from "node:sqlite";

import type { PromptTokenUsage } from "./acp/prompt-usage.ts";
import {
  ANTIGRAVITY_MAX_LOG_BYTES,
  ANTIGRAVITY_MAX_STEP_BYTES,
  antigravityManagedPath,
  antigravityMaxRowId,
  antigravityTableColumns,
  decodeProtoFields,
  locateAntigravityConversationDb,
  openAntigravityDbReadOnly,
  protoBytes,
  protoNumber,
  protoText,
  sameAntigravityFile,
  type ProtoFields,
} from "./antigravity-sqlite.ts";

export type AntigravityPromptTokens = PromptTokenUsage & { contextTokens?: number };
export type AntigravityPromptTokensCheck = (result: unknown) => Promise<AntigravityPromptTokens | null>;

export interface AntigravityTokenWait {
  readonly times: number;
  readonly ms: number;
}

export interface AntigravityUsageCandidate {
  readonly uncachedInput: number;
  readonly cacheCreation: number;
  readonly cachedInput: number;
  readonly output: number;
  readonly reasoning: number;
  readonly keys: readonly string[];
}

const DEFAULT_WAIT: AntigravityTokenWait = { times: 2, ms: 25 };
const MAX_ROWS_PER_TABLE = 2048;
const MAX_TURN_DECODE_BYTES = 16 * 1024 * 1024;

// Native Antigravity protobuf tags for generation metadata, step metadata, retries, and usage messages.
const ROOT_FIELDS: ReadonlySet<number> = new Set([1]);
const GEN_FIELDS: ReadonlySet<number> = new Set([4, 17]);
const STEP_FIELDS: ReadonlySet<number> = new Set([9, 28]);
const RETRY_FIELDS: ReadonlySet<number> = new Set([2]);
const USAGE_FIELDS: ReadonlySet<number> = new Set([2, 3, 4, 5, 7, 9, 10, 11, 12]);
const DEDUPE_ID_FIELDS = [11, 12, 7] as const;

const none: AntigravityPromptTokensCheck = async () => null;

function candidateFromUsage(usage: ProtoFields): AntigravityUsageCandidate | null {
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
  return { uncachedInput, cacheCreation, cachedInput, output, reasoning, keys };
}

/** Decodes primary and retry usage records from a single `gen_metadata.data` (`step = false`) or `steps.metadata` (`step = true`) blob. */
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
  const usages: ProtoFields[] = [];
  const primary = protoBytes(data, step ? 9 : 4);
  // Copy embedded usage bytes so decoded slices never retain the full row blob.
  if (primary !== undefined) usages.push(decodeProtoFields(primary.slice(), USAGE_FIELDS));
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = protoBytes(decodeProtoFields(retry, RETRY_FIELDS), 2);
    if (retryUsage !== undefined) usages.push(decodeProtoFields(retryUsage.slice(), USAGE_FIELDS));
  }
  const out: AntigravityUsageCandidate[] = [];
  for (const usage of usages) {
    const candidate = candidateFromUsage(usage);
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
  parent: number;
  size: number;
  owner: number;
}

/** Deduplicates calls across `gen_metadata` and `steps` by shared request IDs and sums per-turn totals. */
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
    target.owner = Math.min(target.owner, source.owner);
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
      parent: index,
      size: 1,
      owner: index,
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
  deduplicated.sort((a, b) => a.owner - b.owner);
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
  const last = deduplicated.at(-1);
  const contextTokens = last ? last.uncachedInput + last.cacheCreation + last.cachedInput + last.output : 0;
  return {
    input,
    output,
    cachedInput,
    ...(reasoning > 0 ? { reasoning } : {}),
    ...(contextTokens > 0 ? { contextTokens } : {}),
  };
}

function queryBoundedBlobs(
  db: DatabaseSync,
  table: "gen_metadata" | "steps",
  column: "data" | "metadata",
  afterRowId: number,
): Array<{ blob?: unknown }> {
  // typeof() and length() inspect SQLite record headers without reading oversized blobs or non-blobs into memory.
  return db
    .prepare(
      `SELECT CASE WHEN typeof(${column}) = 'blob' AND length(${column}) <= ? THEN ${column} ELSE NULL END AS blob
       FROM ${table}
       WHERE rowid > ?
       ORDER BY rowid ASC
       LIMIT ?`,
    )
    .all(ANTIGRAVITY_MAX_STEP_BYTES, afterRowId, MAX_ROWS_PER_TABLE) as Array<{ blob?: unknown }>;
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
  | { readonly kind: "rows"; readonly tokens: AntigravityPromptTokens | null };

function readTurnUsage(file: string, watermarks: SnapshotWatermarks): TurnReadOutcome {
  return openAntigravityDbReadOnly(
    file,
    (db) => {
      const hasGen = antigravityTableColumns(db, "gen_metadata").has("data");
      const hasSteps = antigravityTableColumns(db, "steps").has("metadata");
      if (!hasGen && !hasSteps) return { kind: "unsupported" };
      const candidates: AntigravityUsageCandidate[] = [];
      let rawRowCount = 0;
      let remainingBytes = MAX_TURN_DECODE_BYTES;
      const scan = (table: "gen_metadata" | "steps", column: "data" | "metadata", afterRowId: number, step: boolean) => {
        for (const row of queryBoundedBlobs(db, table, column, afterRowId)) {
          rawRowCount++;
          if (!(row.blob instanceof Uint8Array) || row.blob.byteLength > remainingBytes) continue;
          remainingBytes -= row.blob.byteLength;
          try {
            for (const candidate of decodeAntigravityUsageBlob(row.blob, step)) candidates.push(candidate);
          } catch {}
        }
      };
      if (hasGen) scan("gen_metadata", "data", watermarks.genMaxRowId, false);
      if (hasSteps) scan("steps", "metadata", watermarks.stepsMaxRowId, true);
      if (rawRowCount === 0) return { kind: "empty" };
      return { kind: "rows", tokens: summarizeAntigravityUsage(candidates) };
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
      if (located.file.info.size > ANTIGRAVITY_MAX_LOG_BYTES) return none;
      try {
        watermarks = readWatermarks(located.file.path);
      } catch {
        return none;
      }
    }
    const identity = located.file?.info;
    return async () => {
      try {
        const attempts = Math.max(0, wait.times);
        for (let attempt = 0; attempt <= attempts; attempt++) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, wait.ms));
          const after = await antigravityManagedPath(located.root, located.segments, "file").catch(() => undefined);
          if (after === undefined || !sameAntigravityFile(identity, after.info) || after.info.size > ANTIGRAVITY_MAX_LOG_BYTES) {
            return null;
          }
          const outcome = readTurnUsage(after.path, watermarks);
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
