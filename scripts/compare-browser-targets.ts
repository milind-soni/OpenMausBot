import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

interface Sample {
  round: number;
  name: string;
  expected: string;
  passed: boolean;
  wrong: boolean;
  actionMs: number;
  openMs?: number;
  snapshotMs?: number;
}

interface Report {
  os: string;
  arch: string;
  node: string;
  product?: string;
  timeoutMs?: number;
  suite: string;
  rounds: number;
  total: number;
  passed: number;
  wrong: number;
  samples: Sample[];
}

type Pair = { before: Sample; after: Sample };

function validate(report: Report) {
  const { samples, rounds } = report;
  const agent = samples[0]?.openMs !== undefined;
  const validTime = (value?: number) => value !== undefined && Number.isFinite(value) && value >= 0;
  const trials = new Set<string>();
  const names = new Set<string>();
  const shape = samples.map(s => {
    const id = JSON.stringify([s.round, s.name]);
    if (!s.name || !s.expected || trials.has(id) || !Number.isInteger(s.round) || s.round < 0 || s.round >= rounds ||
        typeof s.passed !== "boolean" || typeof s.wrong !== "boolean" || (s.wrong && s.passed) ||
        !validTime(s.actionMs) || !validTime(agent ? s.openMs : s.snapshotMs) ||
        (agent ? s.snapshotMs : s.openMs) !== undefined) throw new Error("Invalid trial " + id);
    trials.add(id);
    names.add(s.name);
    return [s.round, s.name, s.expected, agent ? "agent" : "driver"];
  });
  if (!samples.length || !Number.isInteger(rounds) || names.size * rounds !== samples.length || samples.length !== report.total ||
      samples.filter(s => s.passed).length !== report.passed || samples.filter(s => s.wrong).length !== report.wrong) {
    throw new Error("The trial counts are incomplete or inconsistent.");
  }
  return JSON.stringify([report.os, report.arch, report.node, report.product, report.timeoutMs, report.suite, rounds, shape]);
}

function timing(pairs: Pair[], measure: (s: Sample) => number) {
  if (!pairs.length) return null;
  const ordered = (side: keyof Pair) => pairs.map(pair => measure(pair[side])).sort((x, y) => x - y);
  const a = ordered("before"), b = ordered("after");
  const round = (value: number) => Number(value.toFixed(3));
  const median = (v: number[]) => (v[Math.floor((v.length - 1) / 2)]! + v[Math.floor(v.length / 2)]!) / 2;
  const changes = pairs.map(({ before, after }) => measure(after) - measure(before)).sort((x, y) => x - y);
  const compare = (stat: (values: number[]) => number) => {
    const before = stat(a), after = stat(b), delta = after - before;
    return { before: round(before), after: round(after), delta: round(delta), percent: before ? round(100 * delta / before) : null };
  };
  return {
    pairs: pairs.length,
    paired: {
      faster: changes.filter(ms => ms < 0).length, slower: changes.filter(ms => ms > 0).length,
      tied: changes.filter(ms => ms === 0).length, medianDelta: round(median(changes)),
    },
    p50: compare(median),
    p95: compare(v => v[Math.ceil(v.length * .95) - 1]!),
    max: compare(v => v[v.length - 1]!),
  };
}

export function compareTargets(reports: Report[]) {
  if (!reports.length || reports.length % 2) throw new Error("Supply one or more pairs of baseline and candidate JSON files.");
  const signature = validate(reports[0]!);
  for (const report of reports.slice(1)) {
    if (validate(report) !== signature) throw new Error("The runs differ in platform, engine, timeout, or test cases.");
  }
  const pairs: Pair[] = [];
  for (let i = 0; i < reports.length; i += 2) {
    const candidate = reports[i + 1]!.samples;
    reports[i]!.samples.forEach((before, index) => pairs.push({ before, after: candidate[index]! }));
  }
  const lost = pairs.filter(({ before, after }) => before.passed && !after.passed);
  const gained = pairs.filter(({ before, after }) => !before.passed && after.passed);
  const newWrong = pairs.filter(({ before, after }) => !before.wrong && after.wrong);
  const names = (group: Pair[]) => [...new Set(group.map(p => p.before.name))];
  const failed = new Set(names(pairs.filter(p => !p.before.passed || !p.after.passed)));
  const actions = pairs.filter(p => p.before.expected === "target" && !failed.has(p.before.name));
  const refusals = pairs.filter(p => p.before.expected !== "target" && p.before.passed && p.after.passed);
  const observation = (s: Sample) => s.openMs ?? s.snapshotMs!;
  return {
    sessions: reports.length / 2, trials: pairs.length,
    passedBefore: pairs.filter(p => p.before.passed).length, passedAfter: pairs.filter(p => p.after.passed).length,
    wrongBefore: pairs.filter(p => p.before.wrong).length, wrongAfter: pairs.filter(p => p.after.wrong).length,
    gained: gained.length, lost: lost.length, newWrong: newWrong.length,
    gainedCases: names(gained), lostCases: names(lost), newWrongCases: names(newWrong),
    stillFailing: names(pairs.filter(p => !p.before.passed && !p.after.passed)),
    actionMs: timing(actions, s => s.actionMs), observationMs: timing(actions, observation),
    totalMs: timing(actions, s => observation(s) + s.actionMs), refusalMs: timing(refusals, s => s.actionMs),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = compareTargets(process.argv.slice(2).map(file => JSON.parse(readFileSync(file, "utf8")) as Report));
  console.log(JSON.stringify(result, null, 2));
  if (result.lost || result.newWrong) process.exitCode = 1;
}
