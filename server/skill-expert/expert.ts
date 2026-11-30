import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** A hidden, admin-only service over the offline skill bench. It answers one
 * question for a skill author: does this skill measurably beat not having it,
 * and is the fixture trustworthy enough to act on the answer? */

export interface BenchPrompt {
  id: string;
}

/** The parts of a bench fixture this service reads. The runner validates the
 * rest; the whole fixture is handed back to it unchanged. */
export interface BenchFixture {
  id: string;
  title: string;
  skill: { id: string; name: string };
  prompts: BenchPrompt[];
  replicates: number;
  [key: string]: unknown;
}

export interface BenchAssertionDelta {
  promptId: string;
  index: number;
  label: string;
  delta: number;
  nonDiscriminating: boolean;
  highVariance: boolean;
}

export interface BenchArmSummary {
  passed: number;
  total: number;
  passRate: number;
  durationMeanMs: number;
  estimatedTokensMean: number;
}

/** The runner's report fields this service scores. Kept structural so the
 * server bundle never imports the eval runner (its world boots a whole
 * server and pulls dev-only tooling). */
export interface BenchReport {
  fixtureId: string;
  title: string;
  generatedAt: string;
  replicates: number;
  prompts: Array<{ promptId: string; text: string; runs: Array<{ arm: "with" | "without"; pass: boolean }> }>;
  assertions: BenchAssertionDelta[];
  summary: {
    withSkill: BenchArmSummary;
    withoutSkill: BenchArmSummary;
    flags: { nonDiscriminating: number; highVariance: number };
  };
  errors: string[];
}

export interface SkillExpertRequest {
  fixture?: string;
  skill?: string;
  /** Prompt ids from the resolved fixture; omitted means every prompt. */
  prompts?: string[];
  replicates?: number;
}

export type SkillExpertRecommendation = "keep" | "revise" | "drop";

export interface SkillExpertAnalysis {
  fixtureId: string;
  title: string;
  skill: { id: string; name: string };
  prompts: string[];
  replicates: number;
  deltas: { passRate: number; tokens: number; timeMs: number };
  flags: {
    nonDiscriminating: number;
    highVariance: number;
    nonDiscriminatingAssertions: Array<{ promptId: string; index: number; label: string }>;
    highVarianceAssertions: Array<{ promptId: string; index: number; label: string }>;
  };
  recommendation: SkillExpertRecommendation;
  reasons: string[];
  report: BenchReport;
}

export class SkillExpertInputError extends Error {
  status: 400 | 404 | 409 | 503;

  constructor(message: string, status: 400 | 404 | 409 | 503 = 400) {
    super(message);
    this.name = "SkillExpertInputError";
    this.status = status;
  }
}

interface RunnerModule {
  loadSkillBenches(): BenchFixture[];
  runSkillBench(bench: BenchFixture, replicates?: number): Promise<BenchReport>;
}

/** The runner is a source-checkout tool: a packaged server ships no evals.
 * Resolving it from disk keeps the eval world (and its dev-only tooling) out
 * of the bundled server; a package answers 503 until evals ship with it. */
export function runnerPath(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  // Never candidate from process.cwd(): the launch directory is
  // attacker-controlled and the import runs with the server's permissions.
  const candidates = [
    join(here, "..", "..", "evals", "runners", "run-skill-bench.ts"),
    join(here, "..", "evals", "runners", "run-skill-bench.ts"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

let runner: Promise<RunnerModule> | undefined;

function loadRunner(): Promise<RunnerModule> {
  const path = runnerPath();
  if (path === null) {
    return Promise.reject(new SkillExpertInputError("the offline skill bench runner is not available in this build", 503));
  }
  // Vite would try to rewrite a dynamic import it can see; the path is only
  // known at run time.
  runner ??= import(/* @vite-ignore */ pathToFileURL(path).href) as Promise<RunnerModule>;
  return runner;
}

const REQUEST_KEYS = new Set(["fixture", "skill", "prompts", "replicates"]);
const MAX_REPLICATES = 10;

function text(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new SkillExpertInputError(field + " must be a non-empty string");
  }
  return value.trim();
}

/** Validates the wire request. Identifier existence is checked once the
 * fixture catalog is loaded, so a typo names what was available. */
export function parseSkillExpertRequest(body: unknown): SkillExpertRequest {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new SkillExpertInputError("body must be a JSON object");
  }
  const record = body as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !REQUEST_KEYS.has(key));
  if (unknown.length > 0) {
    throw new SkillExpertInputError("unknown field " + unknown.join(", ") + "; expected fixture, skill, prompts or replicates");
  }
  const fixture = text(record.fixture, "fixture");
  const skill = text(record.skill, "skill");
  if (fixture !== undefined && skill !== undefined) {
    throw new SkillExpertInputError("name either a fixture or a skill, not both");
  }
  if (fixture === undefined && skill === undefined) {
    throw new SkillExpertInputError("name a fixture or a skill");
  }
  let prompts: string[] | undefined;
  if (record.prompts !== undefined) {
    if (!Array.isArray(record.prompts) || record.prompts.length === 0) {
      throw new SkillExpertInputError("prompts must be a non-empty array of prompt ids");
    }
    prompts = record.prompts.map((entry, index) => {
      if (typeof entry !== "string" || entry.trim() === "") {
        throw new SkillExpertInputError("prompts[" + index + "] must be a non-empty string");
      }
      return entry.trim();
    });
    if (new Set(prompts).size !== prompts.length) {
      throw new SkillExpertInputError("prompt ids must be unique");
    }
  }
  let replicates: number | undefined;
  if (record.replicates !== undefined) {
    if (!Number.isInteger(record.replicates) || (record.replicates as number) < 1 || (record.replicates as number) > MAX_REPLICATES) {
      throw new SkillExpertInputError("replicates must be an integer from 1 to " + MAX_REPLICATES);
    }
    replicates = record.replicates as number;
  }
  const request: SkillExpertRequest = {};
  if (fixture !== undefined) request.fixture = fixture;
  if (skill !== undefined) request.skill = skill;
  if (prompts !== undefined) request.prompts = prompts;
  if (replicates !== undefined) request.replicates = replicates;
  return request;
}

export async function loadBenchCatalog(): Promise<BenchFixture[]> {
  const { loadSkillBenches } = await loadRunner();
  return loadSkillBenches();
}

/** A fixture id or a skill id/name; names are matched case-insensitively
 * because that is how a person refers to the skill. */
export function selectBenchFixture(benches: BenchFixture[], request: Pick<SkillExpertRequest, "fixture" | "skill">): BenchFixture {
  const ids = () => benches.map((bench) => bench.id).sort().join(", ") || "(none)";
  if (request.fixture !== undefined) {
    const bench = benches.find((entry) => entry.id === request.fixture);
    if (bench === undefined) {
      throw new SkillExpertInputError("unknown skill bench fixture " + request.fixture + "; available: " + ids(), 404);
    }
    return bench;
  }
  const wanted = (request.skill ?? "").toLowerCase();
  const matches = benches.filter((bench) => bench.skill.id.toLowerCase() === wanted || bench.skill.name.toLowerCase() === wanted);
  if (matches.length === 0) {
    throw new SkillExpertInputError("unknown skill " + request.skill + "; available fixtures: " + ids(), 404);
  }
  if (matches.length > 1) {
    throw new SkillExpertInputError("skill " + request.skill + " matches " + matches.map((bench) => bench.id).join(", ") + "; name a fixture", 409);
  }
  return matches[0]!;
}

export function selectBenchPrompts(bench: BenchFixture, wanted: string[] | undefined): BenchPrompt[] {
  if (wanted === undefined) return bench.prompts;
  const known = new Set(bench.prompts.map((prompt) => prompt.id));
  const unknown = wanted.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new SkillExpertInputError(
      "unknown prompt " + unknown.join(", ") + " for " + bench.id + "; available: " + bench.prompts.map((prompt) => prompt.id).join(", "),
      404,
    );
  }
  const selected = new Set(wanted);
  return bench.prompts.filter((prompt) => selected.has(prompt.id));
}

const round = (value: number, digits = 1): number => Math.round(value * 10 ** digits) / 10 ** digits;
const percent = (value: number): string => Math.round(value * 100) + "%";
const signed = (value: number, digits = 1): string => (value >= 0 ? "+" : "") + round(value, digits);

/** The recommendation reads the evidence, not the skill's prose: a skill is
 * kept when it raises the pass rate without regressions or unstable
 * replicates, revised when the signal is mixed or marginal for its context
 * cost, and dropped when no assertion improved. */
export function recommendSkill(report: BenchReport): { recommendation: SkillExpertRecommendation; reasons: string[] } {
  const { withSkill, withoutSkill } = report.summary;
  const passDelta = withSkill.passRate - withoutSkill.passRate;
  const tokenDelta = withSkill.estimatedTokensMean - withoutSkill.estimatedTokensMean;
  const discriminating = report.assertions.length - report.summary.flags.nonDiscriminating;
  const improved = report.assertions.filter((assertion) => assertion.delta > 0).length;
  const regressed = report.assertions.filter((assertion) => assertion.delta < 0).length;
  const reasons = [
    "pass rate " + percent(withSkill.passRate) + " with the skill vs " + percent(withoutSkill.passRate) + " without (" + signed(passDelta, 3) + ")",
    "prompt tokens " + signed(tokenDelta, 0) + " per run (" + Math.round(withSkill.estimatedTokensMean) + " vs " + Math.round(withoutSkill.estimatedTokensMean) + ")",
    "time " + signed(withSkill.durationMeanMs - withoutSkill.durationMeanMs, 0) + "ms per run (" + Math.round(withSkill.durationMeanMs) + "ms vs " + Math.round(withoutSkill.durationMeanMs) + "ms)",
    report.summary.flags.nonDiscriminating + " of " + report.assertions.length + " assertion(s) do not separate the arms",
    report.summary.flags.highVariance + " assertion(s) vary across replicates",
  ];
  if (report.errors.length > 0) {
    reasons.push(report.errors.length + " bench run(s) did not complete");
    return { recommendation: "revise", reasons };
  }
  if (discriminating === 0 || improved === 0 || passDelta <= 0) {
    if (improved > 0 && regressed > 0) {
      reasons.push("the skill improves some assertions and regresses others with no net gain");
      return { recommendation: "revise", reasons };
    }
    reasons.push("no assertion improved enough to attribute a gain to the skill");
    return { recommendation: "drop", reasons };
  }
  if (report.summary.flags.highVariance > 0) {
    reasons.push("replicates disagree, so the measured gain is not yet stable");
    return { recommendation: "revise", reasons };
  }
  if (regressed > 0) {
    reasons.push(regressed + " assertion(s) regressed even though the net pass rate rose");
    return { recommendation: "revise", reasons };
  }
  const tokenRatio = withoutSkill.estimatedTokensMean > 0 ? tokenDelta / withoutSkill.estimatedTokensMean : 0;
  if (passDelta < 0.25 && tokenRatio > 1) {
    reasons.push("the pass-rate gain is marginal while the skill more than doubles the prompt tokens");
    return { recommendation: "revise", reasons };
  }
  reasons.push("the skill raises the pass rate without regressions or unstable replicates");
  return { recommendation: "keep", reasons };
}

export function buildAnalysis(bench: BenchFixture, report: BenchReport): SkillExpertAnalysis {
  const { withSkill, withoutSkill } = report.summary;
  const flagged = (pick: (assertion: BenchAssertionDelta) => boolean) =>
    report.assertions.filter(pick).map((assertion) => ({ promptId: assertion.promptId, index: assertion.index, label: assertion.label }));
  const { recommendation, reasons } = recommendSkill(report);
  return {
    fixtureId: report.fixtureId,
    title: report.title,
    skill: { id: bench.skill.id, name: bench.skill.name },
    prompts: report.prompts.map((prompt) => prompt.promptId),
    replicates: report.replicates,
    deltas: {
      passRate: round(withSkill.passRate - withoutSkill.passRate, 3),
      tokens: round(withSkill.estimatedTokensMean - withoutSkill.estimatedTokensMean),
      timeMs: round(withSkill.durationMeanMs - withoutSkill.durationMeanMs),
    },
    flags: {
      nonDiscriminating: report.summary.flags.nonDiscriminating,
      highVariance: report.summary.flags.highVariance,
      nonDiscriminatingAssertions: flagged((assertion) => assertion.nonDiscriminating),
      highVarianceAssertions: flagged((assertion) => assertion.highVariance),
    },
    recommendation,
    reasons,
    report,
  };
}

export async function analyzeSkillBench(request: SkillExpertRequest): Promise<SkillExpertAnalysis> {
  const { runSkillBench } = await loadRunner();
  const benches = await loadBenchCatalog();
  const bench = selectBenchFixture(benches, request);
  const prompts = selectBenchPrompts(bench, request.prompts);
  const report = await runSkillBench({ ...bench, prompts }, request.replicates);
  return buildAnalysis(bench, report);
}
