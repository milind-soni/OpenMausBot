import { readFileSync } from "node:fs";
import path from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

import { E2E, hostE2eOnly, isPortableE2e } from "./host-e2e.ts";

// Vitest's --shard cuts equal-count slices; this balances them by recorded
// seconds instead (slowest first, each to the shard with the least time so
// far), and `--shard=n/8` on the same OS with the same OMB_VITEST_E2E and
// OMB_VITEST_WORKERS picks the same files as that CI shard.
export const SHARD_WEIGHTS_FILE = "scripts/testing/vitest-shard-weights.json";

// A file absent from the weights is light (the file lists every file over
// five seconds and every e2e file); a second covers its setup and import.
const UNLISTED_SECONDS = 1;

export type ShardWeights = Readonly<Record<string, number>>;
/** Each CI platform's own seconds: a file's share of a Windows run is not its share of a Linux run. */
export type PlatformShardWeights = Readonly<Partial<Record<"linux" | "win32" | "darwin", ShardWeights>>>;

export function loadPlatformShardWeights(root: string): PlatformShardWeights {
  return JSON.parse(readFileSync(path.join(root, SHARD_WEIGHTS_FILE), "utf8")) as PlatformShardWeights;
}

/** A platform without seconds of its own is weighed by Linux's. */
export function loadShardWeights(root: string, platform: NodeJS.Platform = process.platform): ShardWeights {
  const weights = loadPlatformShardWeights(root);
  return (platform === "linux" || platform === "win32" || platform === "darwin" ? weights[platform] : undefined) ?? weights.linux ?? {};
}

// Weights are keyed by POSIX path from the repo root. On Windows vitest hands
// over forward-slash paths whose drive letter case can differ from the root's;
// path.win32.relative compares case-insensitively. A file outside the root
// gets no key and is weighed as unlisted.
export function weightKey(root: string, moduleId: string, paths: typeof path = path): string | null {
  const relative = paths.relative(root, moduleId);
  if (!relative || paths.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${paths.sep}`)) return null;
  return relative.split(paths.sep).join("/");
}

// A new e2e file has no recorded time yet; it is charged the median e2e file
// rather than a second, so one heavy newcomer cannot quietly skew a shard.
function unlistedE2eSeconds(weights: ShardWeights): number {
  const e2e = Object.entries(weights).filter(([key]) => E2E.test(key)).map(([, seconds]) => seconds).sort((a, b) => a - b);
  if (e2e.length === 0) return UNLISTED_SECONDS;
  const middle = Math.floor(e2e.length / 2);
  return e2e.length % 2 ? e2e[middle] : (e2e[middle - 1] + e2e[middle]) / 2;
}

// Shard 1 of a platform's run also runs the node:test suites after vitest
// (ci.yml's matrix.node_tests). These are measured on each platform's runners.
export const NODE_TESTS_SECONDS: Readonly<Partial<Record<NodeJS.Platform, number>>> = { darwin: 120, linux: 110, win32: 120 };

/** Each file's recorded seconds, or what a file without any is charged. */
function secondsOf(keys: readonly string[], weights: ShardWeights): number[] {
  const e2eSeconds = unlistedE2eSeconds(weights);
  return keys.map((key) => Object.hasOwn(weights, key) ? weights[key] : E2E.test(key) ? e2eSeconds : UNLISTED_SECONDS);
}

/** What the node:test step takes from the first shard, in the weights' unit: seconds of one test file at a time. Every
 * worker sits idle while it runs, so a shard of four files at once gives up four times its seconds. */
export function nodeTestsLoad(platform: NodeJS.Platform = process.platform, workers = Number(process.env.OMB_VITEST_WORKERS) || 1): number {
  return (NODE_TESTS_SECONDS[platform] ?? 0) * workers;
}

// Longest-processing-time first: sort by seconds (ties by key, so the result
// never depends on the order vitest found the files), then give each file to
// the shard with the least time so far, the lowest index winning a tie. The
// first shard starts at `firstShardSeconds`.
export function planShards(keys: readonly string[], weights: ShardWeights, count: number, firstShardSeconds = 0) {
  const seconds = secondsOf(keys, weights);
  const order = keys.map((_, i) => i)
    .sort((a, b) => seconds[b] - seconds[a] || (keys[a] < keys[b] ? -1 : keys[a] > keys[b] ? 1 : 0));
  const loads = Array.from({ length: count }, (_, shard) => shard === 0 ? firstShardSeconds : 0);
  const shardOf: number[] = [];
  for (const i of order) {
    let target = 0;
    for (let shard = 1; shard < count; shard++) if (loads[shard] < loads[target]) target = shard;
    loads[target] += seconds[i];
    shardOf[i] = target;
  }
  return { shardOf, loads };
}

export class DurationSequencer extends BaseSequencer {
  // A CI runner has no record of earlier runs, so vitest starts the largest files first; a slow file of few lines then
  // started last and ran alone (evals/evals.test.ts, 75 s in December 2026). A shard starts its slowest files first.
  // Not on Windows: its slowest files are the ones that start servers and write databases, and four of those at once ran
  // several times slower and past their timeouts, for no shorter a shard.
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    const sorted = await super.sort(files);
    if (!shard || process.platform === "win32") return sorted;
    const seconds = secondsOf(sorted.map((spec) => weightKey(root, spec.moduleId) ?? spec.moduleId), loadShardWeights(root));
    // Files of the same recorded seconds keep vitest's order: the largest first.
    return sorted.map((spec, i) => ({ spec, seconds: seconds[i] })).sort((a, b) => b.seconds - a.seconds).map(({ spec }) => spec);
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    const weights = loadShardWeights(root);
    const keys = files.map((spec) => weightKey(root, spec.moduleId) ?? spec.moduleId);
    const nodeTests = process.env.OMB_VITEST_SUBSET ? 0 : nodeTestsLoad();
    const { shardOf, loads } = planShards(keys, weights, shard.count, nodeTests);
    const mine = files.filter((_, i) => shardOf[i] === shard.index - 1);
    // One line per run, so a CI log shows the weights were applied. If most
    // weighted files go unmatched (a path-key mismatch on some platform), the
    // shards fall back toward equal file counts: annotate, but run the tests.
    const hostOnly = hostE2eOnly();
    const skip = (process.env.OMB_VITEST_SKIP ?? "").split(/\s+/).filter(Boolean);
    const left = (key: string) => (hostOnly && isPortableE2e(key)) || skip.some((glob) => path.posix.matchesGlob(key, glob));
    const listed = Object.keys(weights).filter((key) => !left(key)).length;
    const found = keys.filter((key) => Object.hasOwn(weights, key)).length;
    this.ctx.logger.log(
      `duration-sequencer: shard ${shard.index}/${shard.count} runs ${mine.length} of ${files.length} files, ` +
      `~${Math.round(loads[shard.index - 1])}s recorded; ${found} of ${listed} weighted files found`,
    );
    // A run of a chosen few files (OMB_VITEST_SUBSET: ci.yml's locale and docs tests) finds few by design.
    if (process.env.GITHUB_ACTIONS === "true" && !process.env.OMB_VITEST_SUBSET && found < listed * 0.9) {
      this.ctx.logger.log(
        `::warning title=duration-sequencer::Only ${found} of ${listed} weighted test files were found, so shards fall ` +
        `back to about equal file counts. Check ${SHARD_WEIGHTS_FILE} against the test file paths.`,
      );
    }
    return mine;
  }
}
