import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  analyzeSkillBench,
  buildAnalysis,
  loadBenchCatalog,
  parseSkillExpertRequest,
  recommendSkill,
  runnerPath,
  selectBenchFixture,
  selectBenchPrompts,
  SkillExpertInputError,
  type BenchAssertionDelta,
  type BenchFixture,
  type BenchReport,
} from "./expert.ts";

function assertion(overrides: Partial<BenchAssertionDelta> = {}): BenchAssertionDelta {
  return { promptId: "prompt-1", index: 0, label: "#0 transcriptIncludes", delta: 1, nonDiscriminating: false, highVariance: false, ...overrides };
}

function report(overrides: {
  assertions?: BenchAssertionDelta[];
  withPassRate?: number;
  withoutPassRate?: number;
  withTokens?: number;
  withoutTokens?: number;
  withTime?: number;
  withoutTime?: number;
  errors?: string[];
} = {}): BenchReport {
  const assertions = overrides.assertions ?? [assertion()];
  const withPassRate = overrides.withPassRate ?? 0.75;
  const withoutPassRate = overrides.withoutPassRate ?? 0.25;
  return {
    fixtureId: "bench-test",
    title: "Test fixture",
    generatedAt: "2026-11-30T00:00:00.000Z",
    replicates: 1,
    prompts: [{ promptId: "prompt-1", text: "Do the thing.", runs: [] }],
    assertions,
    summary: {
      withSkill: { passed: 3, total: 4, passRate: withPassRate, durationMeanMs: overrides.withTime ?? 2000, estimatedTokensMean: overrides.withTokens ?? 1000 },
      withoutSkill: { passed: 1, total: 4, passRate: withoutPassRate, durationMeanMs: overrides.withoutTime ?? 1000, estimatedTokensMean: overrides.withoutTokens ?? 500 },
      flags: {
        nonDiscriminating: assertions.filter((entry) => entry.nonDiscriminating).length,
        highVariance: assertions.filter((entry) => entry.highVariance).length,
      },
    },
    errors: overrides.errors ?? [],
  };
}

describe("skill expert request", () => {
  it("accepts a fixture or a skill and a prompt subset", () => {
    expect(parseSkillExpertRequest({ fixture: " bench-data-retention ", prompts: ["apply-export-retention"], replicates: 2 })).toEqual({
      fixture: "bench-data-retention",
      prompts: ["apply-export-retention"],
      replicates: 2,
    });
    expect(parseSkillExpertRequest({ skill: "Data Retention Handoff" })).toEqual({ skill: "Data Retention Handoff" });
  });

  it("rejects a body that names no bench, both, or fields the service does not take", () => {
    const message = (body: unknown) => {
      try {
        parseSkillExpertRequest(body);
        return "accepted";
      } catch (error) {
        return error instanceof SkillExpertInputError ? error.message : String(error);
      }
    };
    expect(message(null)).toBe("body must be a JSON object");
    expect(message([])).toBe("body must be a JSON object");
    expect(message({})).toBe("name a fixture or a skill");
    expect(message({ fixture: "a", skill: "b" })).toBe("name either a fixture or a skill, not both");
    expect(message({ fixture: "a", prompt: ["x"] })).toBe("unknown field prompt; expected fixture, skill, prompts or replicates");
    expect(message({ fixture: "  " })).toBe("fixture must be a non-empty string");
    expect(message({ fixture: "a", prompts: [] })).toBe("prompts must be a non-empty array of prompt ids");
    expect(message({ fixture: "a", prompts: ["x", "x"] })).toBe("prompt ids must be unique");
    expect(message({ fixture: "a", prompts: [1] })).toBe("prompts[0] must be a non-empty string");
    for (const replicates of [0, 11, 1.5, "2"]) {
      expect(message({ fixture: "a", replicates })).toBe("replicates must be an integer from 1 to 10");
    }
  });
});

describe("skill expert fixture selection", () => {
  const benches: BenchFixture[] = [
    { id: "bench-data-retention", title: "Retention", skill: { id: "bench-data-retention", name: "Data Retention Handoff" }, prompts: [{ id: "a" }, { id: "b" }], replicates: 1 },
    { id: "bench-triage-handoff", title: "Triage", skill: { id: "bench-triage-handoff", name: "Triage Handoff" }, prompts: [{ id: "c" }], replicates: 1 },
  ];

  it("resolves a fixture id or a skill name, case-insensitively", () => {
    expect(selectBenchFixture(benches, { fixture: "bench-triage-handoff" }).id).toBe("bench-triage-handoff");
    expect(selectBenchFixture(benches, { skill: "data retention handoff" }).id).toBe("bench-data-retention");
    expect(selectBenchFixture(benches, { skill: "BENCH-DATA-RETENTION" }).id).toBe("bench-data-retention");
  });

  it("names the fixtures when an id or skill is unknown", () => {
    for (const request of [{ fixture: "nope" }, { skill: "nope" }] as const) {
      expect(() => selectBenchFixture(benches, request)).toThrow(SkillExpertInputError);
      expect(() => selectBenchFixture(benches, request)).toThrow(/available.*bench-data-retention, bench-triage-handoff/);
    }
  });

  it("keeps the fixture's prompt order and rejects prompt ids it does not have", () => {
    expect(selectBenchPrompts(benches[0]!, ["b", "a"]).map((prompt) => prompt.id)).toEqual(["a", "b"]);
    expect(selectBenchPrompts(benches[0]!, undefined).map((prompt) => prompt.id)).toEqual(["a", "b"]);
    expect(() => selectBenchPrompts(benches[0]!, ["missing"])).toThrow(/unknown prompt missing for bench-data-retention; available: a, b/);
  });

  it("loads the fixture catalog without running a bench", async () => {
    const catalog = await loadBenchCatalog();
    expect(catalog.map((bench) => bench.id)).toEqual(
      expect.arrayContaining(["bench-data-retention", "bench-invoice-approval", "bench-triage-handoff"]),
    );
  });
});

describe("runner resolution", () => {
  it("resolves the runner beside this module, never from the launch directory", () => {
    const decoyRoot = mkdtempSync(join(tmpdir(), "omb-skill-expert-cwd-"));
    const decoy = join(decoyRoot, "evals", "runners", "run-skill-bench.ts");
    mkdirSync(dirname(decoy), { recursive: true });
    writeFileSync(decoy, "export const loadSkillBenches = () => [];\n");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(decoyRoot);
    try {
      const beside = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "evals", "runners", "run-skill-bench.ts");
      expect(runnerPath()).toBe(beside);
      expect(runnerPath()).not.toBe(decoy);
    } finally {
      cwd.mockRestore();
      rmSync(decoyRoot, { recursive: true, force: true });
    }
  });
});

describe("keep, revise or drop", () => {
  it("keeps a skill that raises the pass rate without regressions or unstable replicates", () => {
    const answer = recommendSkill(report());
    expect(answer.recommendation).toBe("keep");
    expect(answer.reasons).toContain("the skill raises the pass rate without regressions or unstable replicates");
  });

  it("drops a skill whose assertions never separate the arms", () => {
    const answer = recommendSkill(
      report({ assertions: [assertion({ delta: 0, nonDiscriminating: true })], withPassRate: 0.25, withoutPassRate: 0.25 }),
    );
    expect(answer.recommendation).toBe("drop");
  });

  it("revises when replicates disagree, when an assertion regresses, or when runs did not complete", () => {
    expect(recommendSkill(report({ assertions: [assertion({ highVariance: true })] })).recommendation).toBe("revise");
    expect(recommendSkill(report({ assertions: [assertion(), assertion({ index: 1, delta: -0.5 })] })).recommendation).toBe("revise");
    expect(recommendSkill(report({ errors: ["prompt-1/with#1: timed out"] })).recommendation).toBe("revise");
  });

  it("revises a marginal gain that more than doubles the prompt tokens", () => {
    expect(recommendSkill(report({ withPassRate: 0.1, withoutPassRate: 0, withTokens: 3000, withoutTokens: 1000 })).recommendation).toBe("revise");
  });

  it("reports the deltas and the flagged assertions", () => {
    const flagged = assertion({ index: 1, label: "#1 transcriptIncludes", delta: 0, nonDiscriminating: true });
    const analysis = buildAnalysis(
      { id: "bench-test", title: "Test fixture", skill: { id: "bench-test", name: "Test Skill" }, prompts: [{ id: "prompt-1" }], replicates: 1 },
      report({ assertions: [assertion(), flagged] }),
    );
    expect(analysis.deltas).toEqual({ passRate: 0.5, tokens: 500, timeMs: 1000 });
    expect(analysis.flags).toMatchObject({
      nonDiscriminating: 1,
      highVariance: 0,
      nonDiscriminatingAssertions: [{ promptId: "prompt-1", index: 1, label: "#1 transcriptIncludes" }],
    });
    expect(analysis.skill).toEqual({ id: "bench-test", name: "Test Skill" });
  });
});

describe("offline bench", () => {
  it("runs one prompt of an existing fixture without a live model", async () => {
    const analysis = await analyzeSkillBench({ fixture: "bench-triage-handoff", prompts: ["queue-triage"] });
    expect(analysis.report.errors).toEqual([]);
    expect(analysis.fixtureId).toBe("bench-triage-handoff");
    expect(analysis.prompts).toEqual(["queue-triage"]);
    expect(analysis.report.summary.withSkill.total).toBe(4);
    expect(analysis.report.summary.withoutSkill.total).toBe(4);
    expect(analysis.deltas.passRate).toBe(0.75);
    expect(analysis.flags).toMatchObject({ nonDiscriminating: 1, highVariance: 0 });
    expect(analysis.recommendation).toBe("keep");
  }, 300_000);
});
