import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { antigravityProfileDirectory, antigravityTokenPath } from "./antigravity-acp.ts";
import {
  decodeAntigravityUsageBlob,
  summarizeAntigravityUsage,
  watchAntigravityPromptTokens,
  type AntigravityTokenWait,
} from "./antigravity-prompt-tokens.ts";
import {
  ANTIGRAVITY_MAX_LOG_BYTES,
  ANTIGRAVITY_MAX_STEP_BYTES,
  decodeProtoFields,
  protoNested,
  protoText,
  protoTimestampMs,
  sameAntigravityFile,
} from "./antigravity-sqlite.ts";
import { AntigravityDriver } from "./antigravity.ts";

const NO_WAIT: AntigravityTokenWait = { times: 0, ms: 0 };
const scratch: string[] = [];
const profilesToClean: string[] = [];
const instances: ProviderInstance[] = [];

function encodeVarint(value: number | bigint): Uint8Array {
  let n = typeof value === "bigint" ? value : BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Uint8Array.from(out);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function pbVarint(field: number, value: number | bigint): Uint8Array {
  return concatBytes([encodeVarint(field * 8), encodeVarint(value)]);
}

function pbBytes(field: number, payload: Uint8Array): Uint8Array {
  return concatBytes([encodeVarint(field * 8 + 2), encodeVarint(payload.byteLength), payload]);
}

function pbText(field: number, text: string): Uint8Array {
  return pbBytes(field, new TextEncoder().encode(text));
}

interface UsageSpec {
  uncachedInput?: number;
  rawOutput?: number;
  cacheCreation?: number;
  cachedInput?: number;
  thinking?: number;
  completion?: number;
  id11?: string | Uint8Array;
  id12?: string | Uint8Array;
  id7?: string | Uint8Array;
}

function encodeUsage(spec: UsageSpec): Uint8Array {
  const parts: Uint8Array[] = [];
  if (spec.uncachedInput !== undefined) parts.push(pbVarint(2, spec.uncachedInput));
  if (spec.rawOutput !== undefined) parts.push(pbVarint(3, spec.rawOutput));
  if (spec.cacheCreation !== undefined) parts.push(pbVarint(4, spec.cacheCreation));
  if (spec.cachedInput !== undefined) parts.push(pbVarint(5, spec.cachedInput));
  if (spec.id7 !== undefined) parts.push(typeof spec.id7 === "string" ? pbText(7, spec.id7) : pbBytes(7, spec.id7));
  if (spec.thinking !== undefined) parts.push(pbVarint(9, spec.thinking));
  if (spec.completion !== undefined) parts.push(pbVarint(10, spec.completion));
  if (spec.id11 !== undefined) parts.push(typeof spec.id11 === "string" ? pbText(11, spec.id11) : pbBytes(11, spec.id11));
  if (spec.id12 !== undefined) parts.push(typeof spec.id12 === "string" ? pbText(12, spec.id12) : pbBytes(12, spec.id12));
  return concatBytes(parts);
}

function encodeTimestamp(timestampMs: number): Uint8Array {
  const seconds = Math.floor(timestampMs / 1000);
  const nanos = (timestampMs % 1000) * 1_000_000;
  return concatBytes([pbVarint(1, seconds), ...(nanos > 0 ? [pbVarint(2, nanos)] : [])]);
}

function encodeGenMetadata(
  primary?: UsageSpec,
  retries: readonly UsageSpec[] = [],
  timestampMs?: number,
): Uint8Array {
  const inner: Uint8Array[] = [];
  if (primary) inner.push(pbBytes(4, encodeUsage(primary)));
  if (timestampMs !== undefined) inner.push(pbBytes(9, pbBytes(4, encodeTimestamp(timestampMs))));
  for (const retry of retries) inner.push(pbBytes(17, pbBytes(2, encodeUsage(retry))));
  return pbBytes(1, concatBytes(inner));
}

function encodeStepMetadata(
  primary?: UsageSpec,
  retries: readonly UsageSpec[] = [],
  timestampMs?: number,
  timestampField: 1 | 8 = 8,
): Uint8Array {
  const parts: Uint8Array[] = [];
  if (timestampMs !== undefined) parts.push(pbBytes(timestampField, encodeTimestamp(timestampMs)));
  if (primary) parts.push(pbBytes(9, encodeUsage(primary)));
  for (const retry of retries) parts.push(pbBytes(28, pbBytes(2, encodeUsage(retry))));
  return concatBytes(parts);
}

function makeProfile(createConversations = true): { directory: string; conversations: string } {
  const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-tokens-"));
  scratch.push(directory);
  const conversations = join(directory, "antigravity-acp", "conversations");
  if (createConversations) mkdirSync(conversations, { recursive: true });
  return { directory, conversations };
}

function writeDb(
  file: string,
  options: {
    wal?: boolean;
    genRows?: ReadonlyArray<{ idx?: number; data: unknown }>;
    stepRows?: ReadonlyArray<{ idx?: number; metadata: unknown }>;
    createGen?: boolean;
    createSteps?: boolean;
    stepsWithoutMetadata?: boolean;
  },
): void {
  const db = new DatabaseSync(file);
  try {
    if (options.wal) db.exec("PRAGMA journal_mode = WAL");
    if (options.createGen || (options.genRows && options.genRows.length > 0)) {
      db.exec("CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
    }
    if (options.stepsWithoutMetadata) {
      db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)");
    } else if (options.createSteps || (options.stepRows && options.stepRows.length > 0)) {
      db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, metadata BLOB)");
    }
    if (options.genRows) {
      for (const row of options.genRows) {
        if (row.idx !== undefined) db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(row.idx, row.data as any);
        else db.prepare("INSERT INTO gen_metadata (data) VALUES (?)").run(row.data as any);
      }
    }
    if (options.stepRows && !options.stepsWithoutMetadata) {
      for (const row of options.stepRows) {
        if (row.idx !== undefined) {
          db.prepare("INSERT INTO steps (idx, step_type, step_payload, metadata) VALUES (?, 15, X'', ?)").run(row.idx, row.metadata as any);
        } else {
          db.prepare("INSERT INTO steps (step_type, step_payload, metadata) VALUES (15, X'', ?)").run(row.metadata as any);
        }
      }
    }
  } finally {
    db.close();
  }
}

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.dispose();
  while (scratch.length) await removeTempDir(scratch.pop()!);
  while (profilesToClean.length) rmSync(profilesToClean.pop()!, { recursive: true, force: true });
});

describe("antigravity-sqlite protobuf helpers", () => {
  it("decodes nested timestamps, safe text, and guards 64-bit varint overflow and bad wire types", () => {
    const tsPayload = pbBytes(4, concatBytes([pbVarint(1, 1_700_000_000), pbVarint(2, 250_000_000)]));
    const decoded = decodeProtoFields(tsPayload);
    expect(protoTimestampMs(protoNested(decoded, 4))).toBe(1_700_000_000_250);

    // Invalid UTF-8 bytes yield empty text without throwing.
    const corruptText = decodeProtoFields(pbBytes(11, Uint8Array.from([0xff, 0xfe, 0x80])));
    expect(protoText(corruptText, 11)).toBe("");

    // Valid 64-bit max varint succeeds; 10th byte > 1 overflows.
    const max64 = Uint8Array.from([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
    expect(decodeProtoFields(max64).get(1)?.[0]).toBe(0xffff_ffff_ffff_ffffn);
    const overflow64 = Uint8Array.from([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02]);
    expect(() => decodeProtoFields(overflow64)).toThrow("Invalid Antigravity protobuf varint");

    // Unsupported wire type (3 = legacy start group) and truncated field throw.
    expect(() => decodeProtoFields(Uint8Array.from([0x0b]))).toThrow("Unsupported protobuf wire type");
    expect(() => decodeProtoFields(Uint8Array.from([0x0a, 0x05, 0x01, 0x02]))).toThrow("Truncated protobuf field");
  });

  it("distinguishes 64-bit NTFS-style bigint inodes that collide as IEEE 754 numbers", () => {
    const firstIno = (0x100n << 48n) | 1024n;
    const secondIno = (0x100n << 48n) | 1025n;
    expect(Number(firstIno)).toBe(Number(secondIno));
    expect(sameAntigravityFile({ dev: 1n, ino: firstIno }, { dev: 1n, ino: firstIno })).toBe(true);
    expect(sameAntigravityFile({ dev: 1n, ino: firstIno }, { dev: 1n, ino: secondIno })).toBe(false);
    expect(sameAntigravityFile(undefined, { dev: 1n, ino: secondIno })).toBe(true);
  });
});

describe("decodeAntigravityUsageBlob and summarizeAntigravityUsage", () => {
  it("decodes gen_metadata and steps retry + primary usages with output/reasoning/input/contextTokens formulas", () => {
    const genBlob = encodeGenMetadata(
      { uncachedInput: 100, cacheCreation: 50, cachedInput: 200, rawOutput: 40, thinking: 30, completion: 25, id11: "call-1" },
      [{ uncachedInput: 10, rawOutput: 90, thinking: 20, completion: 10, id12: "retry-1" }],
      1_700_000_001_500,
    );
    const genCandidates = decodeAntigravityUsageBlob(genBlob, false);
    expect(genCandidates).toHaveLength(2);
    // Retries emit before primary so primary always wins contextTokens tie-breaking.
    // Retry: output = max(90, 20 + 10) = 90, reasoning = min(90, 20) = 20.
    expect(genCandidates[0]).toEqual({
      uncachedInput: 10,
      cacheCreation: 0,
      cachedInput: 0,
      output: 90,
      reasoning: 20,
      timestampMs: 1_700_000_001_500,
      isPrimary: false,
      source: "gen",
      keys: ["12:retry-1"],
    });
    // Primary: output = max(40, 30 + 25) = 55, reasoning = min(55, 30) = 30.
    expect(genCandidates[1]).toEqual({
      uncachedInput: 100,
      cacheCreation: 50,
      cachedInput: 200,
      output: 55,
      reasoning: 30,
      timestampMs: 1_700_000_001_500,
      isPrimary: true,
      source: "gen",
      keys: ["11:call-1"],
    });
    // Single row with retry + primary selects primary (100+50+200+55 = 405), not retry (100).
    expect(summarizeAntigravityUsage(genCandidates)).toEqual({
      input: 360,
      output: 145,
      cachedInput: 200,
      reasoning: 50,
      contextTokens: 405,
    });

    const stepBlob = encodeStepMetadata(
      { uncachedInput: 300, rawOutput: 60, id7: "step-call" },
      [{ uncachedInput: 0, cacheCreation: 0, cachedInput: 0, rawOutput: 0 }], // zero-token entry skipped
      1_700_000_002_000,
      1,
    );
    const stepCandidates = decodeAntigravityUsageBlob(stepBlob, true);
    expect(stepCandidates).toHaveLength(1);
    expect(stepCandidates[0]).toEqual({
      uncachedInput: 300,
      cacheCreation: 0,
      cachedInput: 0,
      output: 60,
      reasoning: 0,
      timestampMs: 1_700_000_002_000,
      isPrimary: true,
      source: "step",
      keys: ["7:step-call"],
    });

    const summary = summarizeAntigravityUsage([...genCandidates, ...stepCandidates]);
    // input = (100+50+200) + 10 + 300 = 660; cachedInput = 200; output = 55+90+60 = 205; reasoning = 50; last call context = 300+60 = 360.
    expect(summary).toEqual({
      input: 660,
      output: 205,
      cachedInput: 200,
      reasoning: 50,
      contextTokens: 360,
    });
  });

  it("selects primary over retry in a single steps row for contextTokens", () => {
    const stepBlob = encodeStepMetadata(
      { uncachedInput: 500, cachedInput: 100, rawOutput: 80, id11: "primary" },
      [{ uncachedInput: 50, rawOutput: 10, id12: "retry" }],
      1_700_000_010_000,
    );
    expect(summarizeAntigravityUsage(decodeAntigravityUsageBlob(stepBlob, true))).toEqual({
      input: 650,
      output: 90,
      cachedInput: 100,
      contextTokens: 680,
    });
  });

  it("deduplicates across tables with union-find including transitive merges, keeps unkeyed entries distinct, and emits numeric 0 cachedInput", () => {
    const candidates = [
      // Group 1 (transitive): A has id11, B has id12, C bridges id11 + id12.
      ...decodeAntigravityUsageBlob(encodeGenMetadata({ uncachedInput: 100, rawOutput: 20, id11: "req-a" }), false),
      ...decodeAntigravityUsageBlob(encodeGenMetadata({ uncachedInput: 150, rawOutput: 15, id12: "req-b" }), false),
      ...decodeAntigravityUsageBlob(encodeStepMetadata({ uncachedInput: 120, cacheCreation: 30, rawOutput: 25, id11: "req-a", id12: "req-b" }), true),
      // Two unkeyed calls stay distinct (including corrupt UTF-8 key treated as empty).
      ...decodeAntigravityUsageBlob(encodeGenMetadata({ uncachedInput: 50, rawOutput: 10, id11: Uint8Array.from([0xc3, 0x28]) }), false),
      ...decodeAntigravityUsageBlob(encodeStepMetadata({ uncachedInput: 60, rawOutput: 12, id11: Uint8Array.from([0xc3, 0x28]) }), true),
    ];

    const summary = summarizeAntigravityUsage(candidates);
    // Group 1 max: uncached=150, cacheCreation=30, cached=0, output=25 -> input=180, output=25.
    // Unkeyed 1 (gen-only): input=50, output=10. Unkeyed 2 (steps-only): input=60, output=12.
    // Without timestamps across disjoint tables, totals remain exact while ambiguous contextTokens is omitted.
    expect(summary).toEqual({
      input: 290,
      output: 47,
      cachedInput: 0,
    });
    expect("contextTokens" in summary!).toBe(false);
    expect("reasoning" in summary!).toBe(false);
  });

  it("omits ambiguous contextTokens across untimestamped disjoint tables and orders shared-table calls by table order", () => {
    const disjoint = summarizeAntigravityUsage([
      ...decodeAntigravityUsageBlob(encodeStepMetadata({ uncachedInput: 800, rawOutput: 10, id11: "later-step" }), true),
      ...decodeAntigravityUsageBlob(encodeGenMetadata({ uncachedInput: 100, rawOutput: 10, id11: "earlier-gen" }), false),
    ]);
    expect(disjoint).toEqual({ input: 900, output: 20, cachedInput: 0 });
    expect("contextTokens" in disjoint!).toBe(false);

    // Earlier gen-only call + later call present in both gen_metadata and steps: gen_metadata orders both calls.
    const orderedByGen = summarizeAntigravityUsage([
      ...decodeAntigravityUsageBlob(encodeStepMetadata({ uncachedInput: 800, rawOutput: 10, id11: "later-shared" }), true),
      ...decodeAntigravityUsageBlob(encodeGenMetadata({ uncachedInput: 100, rawOutput: 10, id11: "earlier-gen" }), false),
      ...decodeAntigravityUsageBlob(encodeGenMetadata({ uncachedInput: 800, rawOutput: 10, id11: "later-shared" }), false),
    ]);
    expect(orderedByGen).toEqual({ input: 900, output: 20, cachedInput: 0, contextTokens: 810 });

    // Equal-timestamped calls with equal primary status in disjoint tables omit ambiguous contextTokens.
    const equalTsDisjoint = summarizeAntigravityUsage([
      ...decodeAntigravityUsageBlob(encodeStepMetadata({ uncachedInput: 800, rawOutput: 10, id11: "step-tie" }, [], 1_700_000_500_000), true),
      ...decodeAntigravityUsageBlob(encodeGenMetadata({ uncachedInput: 100, rawOutput: 10, id11: "gen-tie" }, [], 1_700_000_500_000), false),
    ]);
    expect(equalTsDisjoint).toEqual({ input: 900, output: 20, cachedInput: 0 });
    expect("contextTokens" in equalTsDisjoint!).toBe(false);

    // Equal-timestamped retry (steps-only) vs primary (gen-only) still selects the primary call.
    const equalTsRetryVsPrimary = summarizeAntigravityUsage([
      ...decodeAntigravityUsageBlob(encodeStepMetadata(undefined, [{ uncachedInput: 50, rawOutput: 10, id12: "retry-tie" }], 1_700_000_500_000), true),
      ...decodeAntigravityUsageBlob(encodeGenMetadata({ uncachedInput: 400, rawOutput: 25, id11: "primary-tie" }, [], 1_700_000_500_000), false),
    ]);
    expect(equalTsRetryVsPrimary).toEqual({ input: 450, output: 35, cachedInput: 0, contextTokens: 425 });
  });
});

describe("watchAntigravityPromptTokens", () => {
  it("handles Turn 1 creation (including idx = 0 and lazy conversations dir) and Turn 2 delta-only reads across both tables", async () => {
    const { directory, conversations } = makeProfile(false);
    const sessionId = "sess-multi-turn";
    const dbPath = join(conversations, `${sessionId}.db`);

    // Turn 1: neither conversations/ nor DB exists before prompt.
    const turn1 = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, sessionId, NO_WAIT);
    mkdirSync(conversations, { recursive: true });
    writeDb(dbPath, {
      genRows: [
        { idx: 0, data: encodeGenMetadata({ uncachedInput: 400, cachedInput: 100, rawOutput: 80, thinking: 20, id11: "t1-c1" }) },
      ],
      stepRows: [
        { idx: 0, metadata: null },
        { idx: 1, metadata: encodeStepMetadata({ uncachedInput: 400, cachedInput: 100, rawOutput: 90, thinking: 30, id11: "t1-c1" }) },
      ],
    });
    expect(await turn1({ stopReason: "end_turn" })).toEqual({
      input: 500,
      output: 90,
      cachedInput: 100,
      reasoning: 30,
      contextTokens: 590,
    });

    // Turn 2: sums only rows added after Turn 1's watermarks.
    const turn2 = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, sessionId, NO_WAIT);
    writeDb(dbPath, {
      genRows: [
        { idx: 1, data: encodeGenMetadata({ uncachedInput: 250, cacheCreation: 50, rawOutput: 40, id11: "t2-c1" }) },
      ],
      stepRows: [
        { idx: 2, metadata: encodeStepMetadata({ uncachedInput: 250, cacheCreation: 50, rawOutput: 40, id11: "t2-c1" }) },
      ],
    });
    expect(await turn2({ stopReason: "end_turn" })).toEqual({
      input: 300,
      output: 40,
      cachedInput: 0,
      contextTokens: 340,
    });
  });

  it("supports steps-only, gen_metadata-only, and steps-without-metadata schemas", async () => {
    const { directory, conversations } = makeProfile();

    // steps-only DB
    const stepsOnly = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "steps-only", NO_WAIT);
    writeDb(join(conversations, "steps-only.db"), {
      stepRows: [{ idx: 0, metadata: encodeStepMetadata({ uncachedInput: 120, cachedInput: 30, rawOutput: 45 }) }],
    });
    expect(await stepsOnly({})).toEqual({ input: 150, output: 45, cachedInput: 30, contextTokens: 195 });

    // gen_metadata-only DB
    const genOnly = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "gen-only", NO_WAIT);
    writeDb(join(conversations, "gen-only.db"), {
      genRows: [{ idx: 0, data: encodeGenMetadata({ uncachedInput: 200, rawOutput: 50 }) }],
    });
    expect(await genOnly({})).toEqual({ input: 200, output: 50, cachedInput: 0, contextTokens: 250 });

    // minimal steps table without metadata column exits immediately without sleeping for retries
    let minimalSleeps = 0;
    const minimal = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "steps-minimal", {
      times: 3,
      ms: 200,
      sleep: () => {
        minimalSleeps += 1;
      },
    });
    writeDb(join(conversations, "steps-minimal.db"), { stepsWithoutMetadata: true });
    expect(await minimal({})).toBeNull();
    expect(minimalSleeps).toBe(0);
  });

  it("orders contextTokens across steps and gen_metadata for steps-only retries and cross-table timestamps", async () => {
    const { directory, conversations } = makeProfile();

    // Step 0 steps-only retry + Step 1 call in both tables picks Step 1 for contextTokens.
    const stepOrderCheck = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "step-order", NO_WAIT);
    writeDb(join(conversations, "step-order.db"), {
      stepRows: [
        { idx: 0, metadata: encodeStepMetadata(undefined, [{ uncachedInput: 90, rawOutput: 10, id12: "step0-retry" }]) },
        { idx: 1, metadata: encodeStepMetadata({ uncachedInput: 800, cachedInput: 200, rawOutput: 150, id11: "step1-primary" }) },
      ],
      genRows: [
        { idx: 0, data: encodeGenMetadata({ uncachedInput: 800, cachedInput: 200, rawOutput: 150, id11: "step1-primary" }) },
      ],
    });
    expect(await stepOrderCheck({})).toEqual({
      input: 1090,
      output: 160,
      cachedInput: 200,
      contextTokens: 1150,
    });

    // Cross-table timestamp ordering: earlier call only in steps, later call only in gen_metadata -> picks gen_metadata.
    const stepsEarlier = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "ts-steps-first", NO_WAIT);
    writeDb(join(conversations, "ts-steps-first.db"), {
      stepRows: [
        { idx: 0, metadata: encodeStepMetadata({ uncachedInput: 200, rawOutput: 20, id11: "early-step" }, [], 1_700_000_100_000) },
      ],
      genRows: [
        { idx: 0, data: encodeGenMetadata({ uncachedInput: 900, rawOutput: 50, id11: "late-gen" }, [], 1_700_000_200_000) },
      ],
    });
    expect(await stepsEarlier({})).toEqual({
      input: 1100,
      output: 70,
      cachedInput: 0,
      contextTokens: 950,
    });

    // Reverse cross-table timestamp ordering: earlier call only in gen_metadata, later call only in steps -> picks steps.
    const genEarlier = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "ts-gen-first", NO_WAIT);
    writeDb(join(conversations, "ts-gen-first.db"), {
      stepRows: [
        { idx: 0, metadata: encodeStepMetadata({ uncachedInput: 750, rawOutput: 50, id11: "late-step" }, [], 1_700_000_400_000) },
      ],
      genRows: [
        { idx: 0, data: encodeGenMetadata({ uncachedInput: 150, rawOutput: 10, id11: "early-gen" }, [], 1_700_000_300_000) },
      ],
    });
    expect(await genEarlier({})).toEqual({
      input: 900,
      output: 60,
      cachedInput: 0,
      contextTokens: 800,
    });
  });

  it("keeps primary ahead of failed retries across skewed steps/gen_metadata timestamps", async () => {
    const { directory, conversations } = makeProfile();

    // steps has [retry, primary] at T2 and gen_metadata mirrors [primary] at T1 < T2 -> selects primary.
    const stepsLater = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "skew-steps-later", NO_WAIT);
    writeDb(join(conversations, "skew-steps-later.db"), {
      stepRows: [
        {
          idx: 0,
          metadata: encodeStepMetadata(
            { uncachedInput: 600, cachedInput: 100, rawOutput: 80, id11: "primary-a" },
            [{ uncachedInput: 50, rawOutput: 10, id12: "retry-a" }],
            1_700_000_200_000,
          ),
        },
      ],
      genRows: [
        {
          idx: 0,
          data: encodeGenMetadata(
            { uncachedInput: 600, cachedInput: 100, rawOutput: 80, id11: "primary-a" },
            [],
            1_700_000_100_000,
          ),
        },
      ],
    });
    expect(await stepsLater({})).toEqual({
      input: 750,
      output: 90,
      cachedInput: 100,
      contextTokens: 780,
    });

    // steps has [primary] at T1 and gen_metadata has [retry, primary] at T2 >= T1 -> selects primary.
    const genLater = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "skew-gen-later", NO_WAIT);
    writeDb(join(conversations, "skew-gen-later.db"), {
      stepRows: [
        {
          idx: 0,
          metadata: encodeStepMetadata(
            { uncachedInput: 500, cachedInput: 50, rawOutput: 70, id11: "primary-b" },
            [],
            1_700_000_300_000,
          ),
        },
      ],
      genRows: [
        {
          idx: 0,
          data: encodeGenMetadata(
            { uncachedInput: 500, cachedInput: 50, rawOutput: 70, id11: "primary-b" },
            [{ uncachedInput: 40, rawOutput: 15, id12: "retry-b" }],
            1_700_000_400_000,
          ),
        },
      ],
    });
    expect(await genLater({})).toEqual({
      input: 590,
      output: 85,
      cachedInput: 50,
      contextTokens: 620,
    });
  });

  it("reads active uncheckpointed WAL frames and retries briefly when 0 new rows appear on attempt 0", async () => {
    const { directory, conversations } = makeProfile();
    const dbPath = join(conversations, "wal-session.db");

    // Seed an initial WAL database.
    writeDb(dbPath, {
      wal: true,
      genRows: [{ idx: 0, data: encodeGenMetadata({ uncachedInput: 10, rawOutput: 5, id11: "old" }) }],
    });

    // Open a WAL writer, commit a new row between attempt 0 and attempt 1 without checkpointing, and keep it open while reading.
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec("PRAGMA wal_autocheckpoint = 0");
      let sleeps = 0;
      const check = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "wal-session", {
        times: 3,
        ms: 15,
        sleep: () => {
          sleeps += 1;
          if (sleeps === 1) {
            writer.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
              1,
              encodeGenMetadata({ uncachedInput: 700, cachedInput: 300, rawOutput: 120, id11: "wal-new" }),
            );
          }
        },
      });
      expect(await check({})).toEqual({
        input: 1000,
        output: 120,
        cachedInput: 300,
        contextTokens: 1120,
      });
      expect(sleeps).toBe(1);
    } finally {
      writer.close();
    }
  });

  it("keeps retrying WAL flush when steps already has a USER_INPUT NULL-metadata row before gen_metadata arrives", async () => {
    const { directory, conversations } = makeProfile();
    const dbPath = join(conversations, "wal-user-input.db");

    writeDb(dbPath, {
      wal: true,
      createGen: true,
      stepRows: [{ idx: 0, metadata: null }],
    });

    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec("PRAGMA wal_autocheckpoint = 0");
      let sleeps = 0;
      const check = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "wal-user-input", {
        times: 3,
        ms: 15,
        sleep: () => {
          sleeps += 1;
          if (sleeps === 1) {
            writer.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
              0,
              encodeGenMetadata({ uncachedInput: 450, cachedInput: 150, rawOutput: 75, id11: "late-wal-gen" }),
            );
          }
        },
      });
      // Turn start writes USER_INPUT (metadata = NULL) into steps before attempt 0.
      writer.prepare("INSERT INTO steps (idx, step_type, step_payload, metadata) VALUES (1, 14, X'', NULL)").run();
      expect(await check({})).toEqual({
        input: 600,
        output: 75,
        cachedInput: 150,
        contextTokens: 675,
      });
      expect(sleeps).toBe(1);
    } finally {
      writer.close();
    }
  });

  it("pins the Turn-1 inode on attempt 0 and rejects a DB swapped between retry attempts", async () => {
    const { directory, conversations } = makeProfile();
    const dbPath = join(conversations, "turn1-swap.db");
    const swapPath = join(conversations, "turn1-swap.tmp");

    // DB does not exist before Turn 1; swap deterministically after attempt 0 pins the Turn-1 inode.
    let sleeps = 0;
    let swapped = false;
    const check = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "turn1-swap", {
      times: 3,
      ms: 30,
      sleep: () => {
        sleeps += 1;
        if (sleeps === 1) {
          writeDb(swapPath, {
            genRows: [{ idx: 0, data: encodeGenMetadata({ uncachedInput: 999, rawOutput: 99, id11: "swapped" }) }],
          });
          renameSync(swapPath, dbPath);
          swapped = true;
        }
      },
    });

    // Attempt 0 sees the Turn-1 DB with only a NULL-metadata step and pins its inode.
    writeDb(dbPath, { createGen: true, stepRows: [{ idx: 0, metadata: null }] });

    expect(await check({})).toBeNull();
    expect(swapped).toBe(true);
    expect(sleeps).toBe(1);
  });

  it("retries Turn-1 database creation while missing, and aborts immediately when a pinned DB vanishes or a path becomes unsafe", async () => {
    const { directory, conversations } = makeProfile(false);
    const delayedPath = join(conversations, "turn1-delayed.db");
    let delayedSleeps = 0;
    const delayedCheck = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "turn1-delayed", {
      times: 4,
      ms: 15,
      sleep: () => {
        delayedSleeps += 1;
        if (delayedSleeps === 1) {
          mkdirSync(conversations, { recursive: true });
          writeDb(delayedPath, {
            genRows: [{ idx: 0, data: encodeGenMetadata({ uncachedInput: 320, cachedInput: 80, rawOutput: 40, id11: "delayed-1" }) }],
          });
        }
      },
    });
    expect(await delayedCheck({ stopReason: "end_turn" })).toEqual({
      input: 400,
      output: 40,
      cachedInput: 80,
      contextTokens: 440,
    });
    expect(delayedSleeps).toBe(1);

    // Once a DB is pinned, deleting it mid-turn fails fast without sleeping through retries.
    const removedPath = join(conversations, "removed-mid-turn.db");
    writeDb(removedPath, { genRows: [{ idx: 0, data: encodeGenMetadata({ uncachedInput: 10, rawOutput: 5 }) }] });
    let removedSleeps = 0;
    const removedCheck = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "removed-mid-turn", {
      times: 3,
      ms: 200,
      sleep: () => {
        removedSleeps += 1;
      },
    });
    rmSync(removedPath);
    expect(await removedCheck({ stopReason: "end_turn" })).toBeNull();
    expect(removedSleeps).toBe(0);

    // A wrong-type entry (directory where <sessionId>.db belongs) created mid-turn aborts immediately without sleeping.
    let wrongTypeSleeps = 0;
    const wrongTypeCheck = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "dir-not-file", {
      times: 3,
      ms: 200,
      sleep: () => {
        wrongTypeSleeps += 1;
      },
    });
    mkdirSync(join(conversations, "dir-not-file.db"), { recursive: true });
    expect(await wrongTypeCheck({ stopReason: "end_turn" })).toBeNull();
    expect(wrongTypeSleeps).toBe(0);

    if (process.platform !== "win32") {
      const peerPath = join(conversations, "delayed-peer.db");
      writeDb(peerPath, { genRows: [{ idx: 0, data: encodeGenMetadata({ uncachedInput: 500, rawOutput: 50 }) }] });
      let linkedSleeps = 0;
      const linkedCheck = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "delayed-link", {
        times: 3,
        ms: 200,
        sleep: () => {
          linkedSleeps += 1;
        },
      });
      symlinkSync(peerPath, join(conversations, "delayed-link.db"));
      expect(await linkedCheck({ stopReason: "end_turn" })).toBeNull();
      expect(linkedSleeps).toBe(0);
    }
  });

  it("defers to inline promptTokenUsage(result) when present so SQLite does not emit a second report", async () => {
    const { directory, conversations } = makeProfile();
    const dbPath = join(conversations, "inline-wins.db");
    const check = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "inline-wins", NO_WAIT);
    writeDb(dbPath, {
      genRows: [{ idx: 0, data: encodeGenMetadata({ uncachedInput: 900, rawOutput: 90, id11: "sqlite-call" }) }],
    });
    expect(await check({ stopReason: "end_turn", usage: { inputTokens: 123, outputTokens: 45 } })).toBeNull();
    expect(await check({ stopReason: "end_turn", _meta: { inputTokens: 123, outputTokens: 45 } })).toBeNull();
    expect(await check({ stopReason: "end_turn" })).toEqual({ input: 900, output: 90, cachedInput: 0, contextTokens: 990 });
  });

  it("rejects invalid session IDs, missing GEMINI_HOME, mid-turn DB replacement, oversized DB/blobs, non-blobs, corrupt DB, and malformed protobuf", async () => {
    const { directory, conversations } = makeProfile();

    // Missing GEMINI_HOME / invalid session IDs / missing profile.
    expect(await (await watchAntigravityPromptTokens({}, "valid-session", NO_WAIT))({})).toBeNull();
    expect(await (await watchAntigravityPromptTokens({ GEMINI_HOME: "" }, "valid-session", NO_WAIT))({})).toBeNull();
    expect(await (await watchAntigravityPromptTokens({ GEMINI_HOME: join(directory, "missing") }, "valid-session", NO_WAIT))({})).toBeNull();
    expect(await (await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "../escape", NO_WAIT))({})).toBeNull();

    // Mid-turn DB replacement (dev/ino mismatch -> null).
    const replacedPath = join(conversations, "replaced.db");
    writeDb(replacedPath, { genRows: [{ idx: 0, data: encodeGenMetadata({ uncachedInput: 10, rawOutput: 5 }) }] });
    const checkReplaced = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "replaced", NO_WAIT);
    const swapPath = join(conversations, "swap.tmp");
    writeDb(swapPath, {
      genRows: [
        { idx: 0, data: encodeGenMetadata({ uncachedInput: 10, rawOutput: 5 }) },
        { idx: 1, data: encodeGenMetadata({ uncachedInput: 999, rawOutput: 99 }) },
      ],
    });
    renameSync(swapPath, replacedPath);
    expect(await checkReplaced({})).toBeNull();

    // Oversized DB (> 256 MiB sparse file -> null).
    const hugePath = join(conversations, "oversized.db");
    const checkHuge = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "oversized", NO_WAIT);
    writeFileSync(hugePath, "");
    truncateSync(hugePath, ANTIGRAVITY_MAX_LOG_BYTES + 1);
    expect(await checkHuge({})).toBeNull();

    // Oversized blob (> 1 MiB), non-blob text/int, and malformed protobuf rows are skipped while valid sibling rows decode.
    const mixedPath = join(conversations, "mixed.db");
    const checkMixed = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "mixed", NO_WAIT);
    writeDb(mixedPath, {
      genRows: [
        { idx: 0, data: Buffer.alloc(ANTIGRAVITY_MAX_STEP_BYTES + 32, 0x08) },
        { idx: 1, data: "not-a-blob" },
        { idx: 2, data: 12345 },
        { idx: 3, data: Uint8Array.from([0x0a, 0x05, 0x01]) }, // truncated protobuf
        { idx: 4, data: encodeGenMetadata({ uncachedInput: 88, rawOutput: 12, id11: "good-row" }) },
      ],
    });
    expect(await checkMixed({})).toEqual({ input: 88, output: 12, cachedInput: 0, contextTokens: 100 });

    // Corrupt non-SQLite DB file -> null (never throws).
    const corruptPath = join(conversations, "corrupt.db");
    writeFileSync(corruptPath, "not a sqlite database");
    expect(await (await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "corrupt", NO_WAIT))({})).toBeNull();
  });

  it("enforces the 16 MiB cumulative decoded byte cap per turn", async () => {
    const { directory, conversations } = makeProfile();
    const cappedPath = join(conversations, "capped.db");
    const check = await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "capped", NO_WAIT);
    // 17 rows of ~980 KiB (~16.3 MiB total): first 16 fit inside 16 MiB, 17th is skipped.
    const pad = new Uint8Array(980 * 1024);
    const paddedRow = (id: string) =>
      pbBytes(1, concatBytes([pbBytes(4, encodeUsage({ uncachedInput: 10, rawOutput: 2, id11: id })), pbBytes(99, pad)]));
    writeDb(cappedPath, {
      genRows: Array.from({ length: 17 }, (_, i) => ({ idx: i, data: paddedRow(`row-${i}`) })),
    });
    expect(await check({})).toEqual({ input: 160, output: 32, cachedInput: 0, contextTokens: 12 });
  });

  it.skipIf(process.platform === "win32")("rejects symlinked conversations directories and symlinked conversation DBs", async () => {
    const { directory, conversations } = makeProfile();
    const peerPath = join(conversations, "peer.db");
    writeDb(peerPath, { genRows: [{ idx: 0, data: encodeGenMetadata({ uncachedInput: 500, rawOutput: 50 }) }] });

    // Symlinked DB file.
    symlinkSync(peerPath, join(conversations, "linked.db"));
    expect(await (await watchAntigravityPromptTokens({ GEMINI_HOME: directory }, "linked", NO_WAIT))({})).toBeNull();

    // Symlinked conversations directory.
    const otherProfile = makeProfile(false);
    mkdirSync(join(otherProfile.directory, "antigravity-acp"), { recursive: true });
    symlinkSync(conversations, join(otherProfile.directory, "antigravity-acp", "conversations"));
    expect(await (await watchAntigravityPromptTokens({ GEMINI_HOME: otherProfile.directory }, "peer", NO_WAIT))({})).toBeNull();
  });
});

interface FixtureTurnPlan {
  usageUpdate?: { used: number; size: number };
  genRows?: string[];
  stepRows?: string[];
  replyText?: string;
  resultUsage?: { inputTokens: number; outputTokens: number; cachedReadTokens?: number };
}

function writeSelfContainedAcpFixture(directory: string): { executable: string; planFile: string } {
  const planFile = join(directory, "plan.json");
  const executable = join(directory, "fake-antigravity.mjs");
  const harness = join(directory, process.platform === "win32" ? "localharness_external.exe" : "localharness_external");
  const script = `#!/usr/bin/env node
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const planFile = process.env.AGY_TOKEN_FIXTURE_PLAN;
let currentMode = "bypassPermissions";
let currentModel = "gemini-3.8-flash";
let turnIndex = 0;

function configOptions() {
  return [
    {
      id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel,
      options: [{ value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }],
    },
    {
      id: "mode", name: "Mode", category: "mode", type: "select", currentValue: currentMode,
      options: [{ value: "default", name: "Default" }, { value: "bypassPermissions", name: "Bypass" }],
    },
  ];
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function writeTurnRows(sessionId, plan) {
  const home = process.env.GEMINI_HOME;
  if (!home || (!plan.genRows?.length && !plan.stepRows?.length)) return;
  const dir = join(home, "antigravity-acp", "conversations");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, sessionId + ".db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
    db.exec("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, metadata BLOB)");
    for (const b64 of plan.genRows ?? []) {
      db.prepare("INSERT INTO gen_metadata (data) VALUES (?)").run(Buffer.from(b64, "base64"));
    }
    for (const b64 of plan.stepRows ?? []) {
      db.prepare("INSERT INTO steps (step_type, step_payload, metadata) VALUES (15, X'', ?)").run(Buffer.from(b64, "base64"));
    }
  } finally {
    db.close();
  }
}

const sessionId = "e2e-session-1";
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0", id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Google Antigravity", version: "1.5.7" },
        authMethods: [{ id: "oauth-personal", name: "Google" }],
        agentCapabilities: { loadSession: true },
      },
    });
  } else if (msg.method === "authenticate") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: configOptions() } });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "mode" && typeof msg.params.value === "string") currentMode = msg.params.value;
    if (msg.params?.configId === "model" && typeof msg.params.value === "string") currentModel = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
  } else if (msg.method === "session/prompt") {
    const plans = JSON.parse(readFileSync(planFile, "utf8"));
    const plan = plans[turnIndex++] ?? {};
    if (plan.usageUpdate) {
      send({
        jsonrpc: "2.0", method: "session/update",
        params: { sessionId, update: { sessionUpdate: "usage_update", used: plan.usageUpdate.used, size: plan.usageUpdate.size } },
      });
    }
    send({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: plan.replyText ?? "ok" } } },
    });
    writeTurnRows(sessionId, plan);
    send({
      jsonrpc: "2.0", id: msg.id,
      result: { stopReason: "end_turn", ...(plan.resultUsage ? { usage: plan.resultUsage } : {}) },
    });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`;
  writeFileSync(executable, script);
  writeFileSync(harness, script);
  if (process.platform !== "win32") {
    chmodSync(executable, 0o755);
    chmodSync(harness, 0o755);
  }
  return { executable, planFile };
}

describe("AntigravityDriver E2E promptTokens integration", () => {
  async function createFixtureDriver(instanceId: string, plans: readonly FixtureTurnPlan[]) {
    ensureDirs();
    const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-tokens-e2e-"));
    scratch.push(directory);
    const { executable, planFile } = writeSelfContainedAcpFixture(directory);
    writeFileSync(planFile, JSON.stringify(plans));

    const profileDir = antigravityProfileDirectory(instanceId);
    rmSync(profileDir, { recursive: true, force: true });
    profilesToClean.push(profileDir);
    const token = antigravityTokenPath(instanceId);
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, "{}", { mode: 0o600 });

    const created = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      enabled: true,
      config: { cli: executable, fullAuto: false },
      environment: { AGY_TOKEN_FIXTURE_PLAN: planFile },
    });
    instances.push(created);
    return { created, directory };
  }

  it("preserves usage_update context meter while reporting SQLite totals on Turn 1 and Turn 2 delta only", async () => {
    const turn1Gen = Buffer.from(
      encodeGenMetadata({ uncachedInput: 800, cacheCreation: 100, cachedInput: 400, thinking: 50, completion: 150, id11: "e2e-1" }),
    ).toString("base64");
    const turn1Step = Buffer.from(
      encodeStepMetadata({ uncachedInput: 800, cacheCreation: 100, cachedInput: 400, thinking: 50, completion: 150, id11: "e2e-1" }),
    ).toString("base64");
    const turn2Gen = Buffer.from(
      encodeGenMetadata({ uncachedInput: 300, cachedInput: 100, rawOutput: 90, id11: "e2e-2" }),
    ).toString("base64");

    const { created, directory } = await createFixtureDriver("antigravity-tokens-e2e-meter", [
      { usageUpdate: { used: 12_000, size: 1_000_000 }, genRows: [turn1Gen], stepRows: [turn1Step], replyText: "turn-1" },
      { usageUpdate: { used: 15_500, size: 1_000_000 }, genRows: [turn2Gen], replyText: "turn-2" },
    ]);
    const recorder = recordEvents(created.adapter);

    const t1 = await created.adapter.sendTurn({ threadId: "t-meter", text: "first", model: "gemini-3.8-flash", approvalMode: "full", cwd: directory });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId)).toMatchObject({ ok: true });
    const t1Usage = recorder.events.filter((e) => e.type === "thread.token-usage.updated" && e.turnId === t1.turnId);
    expect(t1Usage).toHaveLength(2);
    expect(t1Usage[0]).toMatchObject({ input: 0, output: 0, contextTokens: 12_000, contextWindow: 1_000_000 });
    expect(t1Usage[1]).toMatchObject({ input: 1300, output: 200, cachedInput: 400, reasoning: 50 });
    expect((t1Usage[1] as { contextTokens?: number }).contextTokens).toBeUndefined();

    const t2 = await created.adapter.sendTurn({ threadId: "t-meter", text: "second", model: "gemini-3.8-flash", approvalMode: "full", cwd: directory });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId)).toMatchObject({ ok: true });
    const t2Usage = recorder.events.filter((e) => e.type === "thread.token-usage.updated" && e.turnId === t2.turnId);
    expect(t2Usage).toHaveLength(2);
    expect(t2Usage[0]).toMatchObject({ contextTokens: 15_500, contextWindow: 1_000_000 });
    expect(t2Usage[1]).toMatchObject({ input: 400, output: 90, cachedInput: 100 });
    expect((t2Usage[1] as { reasoning?: number }).reasoning).toBeUndefined();
    expect((t2Usage[1] as { contextTokens?: number }).contextTokens).toBeUndefined();
  }, 60_000);

  it("populates contextTokens fallback when no usage_update arrives, and falls back to promptTokenUsage(result) when DB has no rows", async () => {
    const call1 = Buffer.from(encodeGenMetadata({ uncachedInput: 500, rawOutput: 50, id11: "fb-1" })).toString("base64");
    const call2 = Buffer.from(encodeGenMetadata({ uncachedInput: 1000, cachedInput: 200, rawOutput: 100, id11: "fb-2" })).toString("base64");

    const { created, directory } = await createFixtureDriver("antigravity-tokens-e2e-fallback", [
      { genRows: [call1, call2], replyText: "with-sqlite" },
      { resultUsage: { inputTokens: 777, outputTokens: 88 }, replyText: "result-only" },
    ]);
    const recorder = recordEvents(created.adapter);

    const t1 = await created.adapter.sendTurn({ threadId: "t-fb", text: "first", model: "gemini-3.8-flash", approvalMode: "full", cwd: directory });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId)).toMatchObject({ ok: true });
    const t1Usage = recorder.events.filter((e) => e.type === "thread.token-usage.updated" && e.turnId === t1.turnId);
    expect(t1Usage).toHaveLength(1);
    expect(t1Usage[0]).toMatchObject({ input: 1700, output: 150, cachedInput: 200, contextTokens: 1300 });

    const t2 = await created.adapter.sendTurn({ threadId: "t-fb", text: "second", model: "gemini-3.8-flash", approvalMode: "full", cwd: directory });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId)).toMatchObject({ ok: true });
    const t2Usage = recorder.events.filter((e) => e.type === "thread.token-usage.updated" && e.turnId === t2.turnId);
    expect(t2Usage).toHaveLength(1);
    expect(t2Usage[0]).toMatchObject({ input: 777, output: 88 });
  }, 60_000);

  it("keeps inline result usage authoritative when both inline usage and SQLite rows exist with different totals", async () => {
    const sqliteCall = Buffer.from(
      encodeGenMetadata({ uncachedInput: 900, cachedInput: 100, rawOutput: 95, id11: "sqlite-different" }),
    ).toString("base64");

    const { created, directory } = await createFixtureDriver("antigravity-tokens-e2e-inline", [
      { genRows: [sqliteCall], resultUsage: { inputTokens: 210, outputTokens: 34, cachedReadTokens: 50 }, replyText: "inline-authoritative" },
    ]);
    const recorder = recordEvents(created.adapter);

    const t1 = await created.adapter.sendTurn({ threadId: "t-inline", text: "hello", model: "gemini-3.8-flash", approvalMode: "full", cwd: directory });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId)).toMatchObject({ ok: true });
    const t1Usage = recorder.events.filter((e) => e.type === "thread.token-usage.updated" && e.turnId === t1.turnId);
    expect(t1Usage).toHaveLength(1);
    expect(t1Usage[0]).toMatchObject({ input: 260, output: 34, cachedInput: 50 });
  }, 60_000);
});
