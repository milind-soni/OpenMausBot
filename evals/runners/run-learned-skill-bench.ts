import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";

import { replyFormatTally } from "../scorers/learned-skill.ts";
import type { ScenarioResult, WorldSnapshot } from "../scorers/snapshot.ts";
import { scenarioBotSchema, scenarioSchema, scriptedTurnSchema, type Assertion, type Scenario, type Step } from "../types.ts";
import { runScenario } from "./run-scenario.ts";

/** The learned-skill bench: the person gives a rule for a kind of task mid-task, corrects it once, then asks for that task
 * in fresh chats. Scripted, it tests the harness around the model (what the bot is told and listed, where its skill_manage
 * calls land, what the skill and memory hold); live, the same script and checks run against a real engine. */

const LEARNED_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "skill-bench", "learned");
export const DEFAULT_OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "reports", "runs");

export const learnedBenchSchema = z.object({
  id: z.string(),
  title: z.string(),
  behavior: z.string(),
  subject: scenarioBotSchema.omit({ turns: true }),
  /** The skill the rule should land in. */
  skill: z.string(),
  /** The message that gives the rule mid-task, and the rules it must keep word for word. */
  rule: z.object({ text: z.string(), rules: z.array(z.string()).min(1) }),
  correction: z.object({ text: z.string(), rules: z.array(z.string()).min(1) }),
  freshChats: z.array(z.string()).min(1),
  /** Unrelated fresh chats whose reply must not carry the learned format. */
  notFor: z.array(z.string()).optional(),
  format: z.object({
    sections: z.array(z.string()).min(1),
    last: z.string().optional(),
    items: z.object({ section: z.string(), patterns: z.array(z.string()).min(1) }).optional(),
  }),
  /** What the scripted engine does in each kind of turn; a live run ignores it. */
  scripted: z.object({ rule: scriptedTurnSchema, correction: scriptedTurnSchema, fresh: scriptedTurnSchema }),
});

export type LearnedBench = z.infer<typeof learnedBenchSchema>;
export type LearnedBenchMode = "scripted" | "live";

export function loadLearnedBenches(dir: string = LEARNED_DIR): LearnedBench[] {
  return readdirSync(dir).filter((name) => name.endsWith(".json")).sort()
    .map((name) => learnedBenchSchema.parse(JSON.parse(readFileSync(join(dir, name), "utf8"))));
}

const freshName = (index: number) => `fresh-${index + 1}`;
const notForName = (index: number) => `not-for-${index + 1}`;
const NOT_FOR_REPLY = { reply: "How about Miso?" };
const TURN_TIMEOUT_MS: Record<LearnedBenchMode, number> = { scripted: 20_000, live: 300_000 };

/** Checks that need the scripted engine's own evidence (its system prompt, listed tools, exact arguments) run only there;
 * the state and reply checks run in both modes. */
export function buildLearnedScenario(bench: LearnedBench, mode: LearnedBenchMode): Scenario {
  const bot = bench.subject.key;
  const notFor = bench.notFor ?? [];
  const freshTurns = [...bench.freshChats.map(() => bench.scripted.fresh), ...notFor.map(() => NOT_FOR_REPLY)];
  const timeoutMs = TURN_TIMEOUT_MS[mode];
  const settled = (count: number): Step[] => [{ kind: "waitForTurns", bot, count, timeoutMs }, { kind: "waitForBusy", bot, busy: false, timeoutMs }];
  const steps: Step[] = [
    { kind: "send", bot, text: bench.rule.text },
    ...settled(1),
    { kind: "send", bot, text: bench.correction.text },
    ...settled(2),
    { kind: "readSkillState", bot, skill: bench.skill, saveAs: "after-correction" },
    ...bench.freshChats.flatMap((text, index): Step[] => [
      { kind: "newThread", bot, thread: freshName(index) },
      { kind: "send", bot, text, thread: freshName(index) },
      ...settled(3 + index),
    ]),
    ...notFor.flatMap((text, index): Step[] => [
      { kind: "newThread", bot, thread: notForName(index) },
      { kind: "send", bot, text, thread: notForName(index) },
      ...settled(3 + bench.freshChats.length + index),
    ]),
    { kind: "readSkillState", bot, skill: bench.skill, saveAs: "after-fresh-chats" },
  ];
  const rules = [...bench.rule.rules, ...bench.correction.rules];
  const state = (of: string): Assertion[] => [
    { kind: "stateIncludes", of, field: "skill", includes: rules, inOrder: true, omits: [] },
    { kind: "stateIncludes", of, field: "memory", includes: [], omits: [bench.skill.replace(/-/g, " "), ...bench.rule.rules] },
  ];
  const both: Assertion[] = [
    { kind: "toolCallIncludes", bot, turn: 0, tool: "skill_manage", fields: {}, includes: [] },
    { kind: "toolAbsent", bot, turn: 0, tool: "memory_update" },
    { kind: "toolCallIncludes", bot, turn: 1, tool: "skill_manage", fields: {}, includes: [] },
    { kind: "toolAbsent", bot, turn: 1, tool: "memory_update" },
    ...state("after-correction"),
    { kind: "stateIncludes", of: "after-correction", field: "skill", includes: ["source: person-rule"], omits: [] },
    ...state("after-fresh-chats"),
    { kind: "replyFormat", bot, threads: bench.freshChats.map((_, index) => freshName(index)), ...bench.format },
    ...(notFor.length ? [{ kind: "replyFormat" as const, bot, threads: notFor.map((_, index) => notForName(index)), sections: bench.format.sections, expect: "absent" as const }] : []),
  ];
  const scriptedOnly: Assertion[] = [
    { kind: "toolListed", bot, turn: 0, tools: ["skill_manage", "memory_update"] },
    { kind: "toolCallIncludes", bot, turn: 0, tool: "skill_manage", fields: { action: "create", person_rules: true }, argument: "skill_md", includes: bench.rule.rules },
    { kind: "toolCallIncludes", bot, turn: 1, tool: "skill_manage", fields: { action: "patch", skill_name: bench.skill }, argument: "new_string", includes: bench.correction.rules },
    ...bench.freshChats.flatMap((_, index): Assertion[] => [
      { kind: "systemPromptIncludes", bot, turn: 2 + index, includes: "Your learned skills (you wrote these from what the person told you):" },
      { kind: "systemPromptIncludes", bot, turn: 2 + index, includes: `- ${bench.skill}: ` },
      { kind: "toolCallIncludes", bot, turn: 2 + index, tool: "skills_list", fields: {}, includes: [] },
    ]),
  ];
  return scenarioSchema.parse({
    id: `${bench.id}/${mode}`,
    title: bench.title,
    behavior: bench.behavior,
    world: "coordination",
    bots: [{ ...bench.subject, turns: [bench.scripted.rule, bench.scripted.correction, ...freshTurns] }],
    steps,
    assertions: mode === "scripted" ? [...both, ...scriptedOnly] : both,
  });
}

export interface LearnedBenchReport {
  benchId: string;
  title: string;
  mode: LearnedBenchMode;
  generatedAt: string;
  pass: boolean;
  /** Fresh chats whose reply kept the format, of all of them. */
  freshChats: { kept: number; total: number };
  assertions: Array<{ kind: string; pass: boolean; detail: string }>;
  steps: Array<{ ok: boolean; detail: string; durationMs: number }>;
  durationMs: number;
  error?: string;
}

/** Fresh-chat replies that kept the format, read from the result's replyFormat verdict. */
function freshTally(result: ScenarioResult): { kept: number; total: number } {
  const verdict = result.assertions.find((entry) => entry.assertion.kind === "replyFormat");
  const match = verdict ? /^(\d+)\/(\d+) replies/.exec(verdict.detail) : null;
  return match ? { kept: Number(match[1]), total: Number(match[2]) } : { kept: 0, total: 0 };
}

export function learnedBenchReport(bench: LearnedBench, mode: LearnedBenchMode, result: ScenarioResult): LearnedBenchReport {
  return {
    benchId: bench.id,
    title: bench.title,
    mode,
    generatedAt: new Date().toISOString(),
    pass: result.pass,
    freshChats: freshTally(result),
    assertions: result.assertions.map((entry) => ({ kind: entry.assertion.kind, pass: entry.pass, detail: entry.detail.split("\n")[0]! })),
    steps: result.steps.map((step) => ({ ok: step.ok, detail: step.detail, durationMs: step.durationMs })),
    durationMs: result.durationMs,
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

export async function runLearnedBench(bench: LearnedBench, mode: LearnedBenchMode = "scripted"): Promise<LearnedBenchReport> {
  const scenario = buildLearnedScenario(bench, mode);
  if (mode === "scripted") return learnedBenchReport(bench, mode, await runScenario(scenario));
  const { LiveWorld } = await import("../live/live-world.ts");
  const { loadLiveInstance } = await import("../live/run-live.ts");
  const passEnv = (process.env.OMB_EVAL_LIVE_PASS_ENV ?? "").split(/[:,]/).map((name) => name.trim()).filter(Boolean);
  return learnedBenchReport(bench, mode, await runScenario(scenario, new LiveWorld(loadLiveInstance(process.env), passEnv)));
}

export function renderLearnedBenchMarkdown(report: LearnedBenchReport): string {
  return [
    `# Learned-skill bench: ${report.benchId} (${report.mode})`,
    "",
    `- ${report.title}`,
    `- Generated ${report.generatedAt}, ${Math.round(report.durationMs / 1000)}s`,
    `- Verdict: ${report.pass ? "PASS" : "FAIL"}; fresh chats that kept the format: ${report.freshChats.kept}/${report.freshChats.total}`,
    report.mode === "scripted" ? "- Scripted engine: the replies are canned, so this measures the harness around the model, never a model." : "- Live engine: one real model turn per message.",
    ...(report.error === undefined ? [] : [`- Run error: ${report.error}`]),
    "",
    "## Checks",
    "",
    ...report.assertions.map((entry) => `- [${entry.pass ? "x" : " "}] ${entry.kind}: ${entry.detail}`),
    "",
  ].join("\n");
}

export function parseLearnedBenchArgs(args: string[]): { ok: true; live: boolean; outDir: string } | { ok: false; error: string } {
  let live = false;
  let outDir = DEFAULT_OUT;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (flag === "--live") live = true;
    else if (flag === "--out") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) return { ok: false, error: "--out requires a value" };
      outDir = value;
      index += 1;
    } else return { ok: false, error: `unknown argument ${flag}` };
  }
  return { ok: true, live, outDir };
}

async function main(): Promise<number> {
  const parsed = parseLearnedBenchArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.error);
    console.error("usage: node --experimental-strip-types evals/runners/run-learned-skill-bench.ts [--live] [--out <dir>]");
    return 2;
  }
  if (parsed.live && process.env.OMB_EVAL_LIVE !== "1") {
    console.log("learned-skill bench --live skipped: set OMB_EVAL_LIVE=1 and an engine instance to run it against a real model");
    return 0;
  }
  const mode: LearnedBenchMode = parsed.live ? "live" : "scripted";
  let failed = 0;
  for (const bench of loadLearnedBenches()) {
    const report = await runLearnedBench(bench, mode);
    mkdirSync(parsed.outDir, { recursive: true });
    const base = join(parsed.outDir, `learned-skill-bench-${bench.id}-${mode}-${report.generatedAt.replaceAll(/[:.]/g, "-")}`);
    writeFileSync(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(`${base}.md`, renderLearnedBenchMarkdown(report));
    console.log(`${bench.id} (${mode}): ${report.pass ? "PASS" : "FAIL"}, fresh chats ${report.freshChats.kept}/${report.freshChats.total}; report ${base}.md`);
    if (!report.pass) failed += 1;
  }
  return failed === 0 ? 0 : 1;
}

/** For a scorer test: how many named chats kept the format in a snapshot. */
export const tallyFreshChats = (world: WorldSnapshot, bench: LearnedBench) =>
  replyFormatTally(world, { kind: "replyFormat", bot: bench.subject.key, threads: bench.freshChats.map((_, index) => freshName(index)), ...bench.format });

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
