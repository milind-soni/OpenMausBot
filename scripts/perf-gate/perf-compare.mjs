#!/usr/bin/env node
// Compares two sets of benchmark runs of the same scenario. Exit 1 when a counter got worse than its own noise allows, when it
// is over its budget, when the base never did that work, or when a budgeted counter is gone without being named. Exit 2 when a
// run is broken or the computer was busy, 3 without budgets.
//   node perf-compare.mjs --base a1.json,a2.json,a3.json --head b1.json,b2.json,b3.json [--budgets FOLDER] [--gone name,name] [--all]
//   node perf-compare.mjs --learn a1.json,a2.json,a3.json,a4.json,a5.json,a6.json [--keep FOLDER] > new.json
// FOLDER holds one file of budgets for each platform, such as linux-x64.json.
// Counters (bytes, writes, syncs, renders) decide. Clocks are printed and never fail a run on their own.
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const argv = process.argv.slice(2);
const option = (name) => { const at = argv.indexOf(`--${name}`); return at < 0 ? undefined : argv[at + 1]; };
const list = (name) => option(name)?.split(",").filter(Boolean) ?? [];
const json = (file) => JSON.parse(readFileSync(file, "utf8"));

/** What depends on how fast the computer is or on how long the run took: times, memory, rates, timers that come round, tasks
 * that were long, and work done once for each drawn frame, because a page that costs less draws more of them. `perFrame`
 * holds that work by frame. Components by commit are here too: two commits joined to one cost less and hold more. So is the
 * sum of the written files, because each file is judged by itself. */
const CLOCK = /(^|\.)[A-Za-z]*(Ms|Mb|PerSec|PerSecond)([A-Z]\w*)?(\.|$)|\.fired\.|\.interval:|\.(timerCallbacks|longTasks|p50|p95|max|frames|raf|recalcStyleCount|layoutCount|componentsRenderedPerCommit|maxComponentsInOneCommit|writtenKb)$/;
/** A slow computer draws fewer frames and does more in each, so work by frame is compared with the other side and has no budget. */
const BY_FRAME = /\.perFrame\..*/;
/** React joins the changes that arrive between two frames, so how often the page renders also depends on how many were drawn. */
const WITH_FRAMES = /\.(perFrame\..*|reactCommits|componentsRendered|mounts|groups\..*\.renders)$/;
/** Other work on the computer takes frames away from some runs, and then these counters move without a change of the page. */
function busy(name, runs) {
  if (!WITH_FRAMES.test(name)) return false;
  const frames = runs.map((run) => run[name.replace(WITH_FRAMES, ".frames")] ?? 0);
  return Math.min(...frames) < 0.8 * Math.max(...frames);
}
/** How often a timer comes round depends on how long the run took, and a slow one comes round once by chance. */
const COMES_ROUND = /\.fired\.|\.interval:/, OFTEN = 5;
const DATE_NAME = /\d{4}-\d{2}(-\d{2})?/g;
const PLACE_IN_FILE = /(\.[cm]?[jt]s):\d+:\d+/g;
const kind = (name) => (CLOCK.test(name) ? "clock" : "count");

/** Every number in the report by its path. Days, process ids and the lines of server timers change without a change of the work. */
function flat(value, path = "", out = {}) {
  for (const [key, inner] of Object.entries(value ?? {})) {
    // One moment's list of running animations is a sample, not a count.
    if (key === "meta" || key === "topRendered" || key === "animationsMidTurn") continue;
    const at = (path ? `${path}.${key}` : key).replace(DATE_NAME, "<date>").replace(/\b\d+\.json/g, "<pid>.json").replace(PLACE_IN_FILE, "$1");
    if (typeof inner === "number") out[at] = (out[at] ?? 0) + inner;
    else if (inner && typeof inner === "object" && !Array.isArray(inner)) flat(inner, at, out);
  }
  return out;
}

/** Where a scenario says that it did not finish, or that the page did not show its result to the end or while it came. */
function broken(value, path = "") {
  return Object.entries(value ?? {}).flatMap(([key, inner]) => {
    const at = path ? `${path}.${key}` : key;
    if (key === "settled" && inner !== "settled") return [`${at} is ${JSON.stringify(inner)}`];
    if ((key === "drawn" || key === "drawnLive") && inner !== true) return [`${at} is ${JSON.stringify(inner)}`];
    return inner && typeof inner === "object" && !Array.isArray(inner) ? broken(inner, at) : [];
  });
}

function read(files) {
  const missing = files.filter((file) => !existsSync(file));
  if (missing.length) stop(BROKEN_RUN, ...missing.map((file) => `${file}: this run ended without a report`));
  const runs = files.map((file) => ({ file, report: json(file) }));
  const problems = runs.flatMap(({ file, report }) => broken(report).map((what) => `${file}: ${what}`));
  if (!runs.length) problems.push("no runs given");
  if (problems.length) stop(BROKEN_RUN, ...problems);
  return runs.map(({ report }) => ({ platform: report.meta?.platform, numbers: flat(report) }));
}

const BROKEN_RUN = [2, "BROKEN RUN"], NO_BUDGETS = [3, "NO BUDGETS"];
function stop([code, what], ...lines) {
  console.error([what, ...lines].join("\n"));
  process.exit(code);
}

/** The budgets of the platform these runs come from: file writes and disk syncs differ between systems for the same work. */
function budgetsFor(folder, ...sides) {
  const platforms = [...new Set(sides.flat().map((run) => run.platform))];
  if (platforms.length > 1) stop(BROKEN_RUN, `these runs come from different platforms: ${platforms.join(", ")}`);
  const file = join(folder, `${platforms[0]}.json`);
  if (!existsSync(file)) stop(NO_BUDGETS, `learn them for ${platforms[0]} first: see Budgets in scripts/perf-gate/README.md`);
  return json(file);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
/** Three runs have to agree, and four of six: one run without a loss does not hide it, and three unlucky ones do not decide. */
const reached = (values) => [...values].sort((a, b) => a - b)[values.length < 6 ? 0 : (values.length >> 1) - 1];
const round = (value) => Math.round(value * 100) / 100;
/** Sizes are rounded and carry ids and dates of varying length; anything else that did not move is an exact count. */
const grain = (name, value) => (/kb$/i.test(name) ? Math.max(0.2, value * 0.02) : 0);

/** Three times what moved between identical runs, and at least one. An average can be far below one, so for it at least 5 %.
 * A size that moved by no more than its rounding did not move. */
function slackOf(name, values) {
  const spread = Math.max(...values) - Math.min(...values), average = !/kb$/i.test(name) && !values.every(Number.isInteger);
  if (spread <= grain(name, median(values)) && !average) return 0;
  return Math.max(round(average ? Math.min(1, median(values) * 0.05) : 1), round(spread * 3));
}

function learn(files, runs, kept) {
  const versions = new Set(files.flatMap((file) => /^(?:base|head)(?=-)/.exec(basename(file)) ?? []));
  if (versions.size > 1) stop(BROKEN_RUN, "base-*.json and head-*.json come from two versions: learn from one");
  if (runs.length < 6) stop(BROKEN_RUN, "fewer than six runs do not show how far a counter moves by itself");
  const budgets = {}, names = Object.keys(runs[0]).filter((each) => runs.every((run) => each in run));
  if (!names.length) stop(BROKEN_RUN, "no number stands in all of these reports: is one of them a look-*.json?");
  for (const name of names) {
    const values = runs.map((run) => run[name]);
    const old = kept?.[name];
    // A few runs that lie close together say little about the noise, so the slack never shrinks.
    const learned = { today: median(values), kind: kind(name), slack: Math.max(slackOf(name, values), old?.slack ?? 0) };
    const higher = old && learned.kind === "count" && learned.today + learned.slack > old.today + old.slack;
    if (higher) console.error(`kept ${name}: ${old.today} +${old.slack}, not ${learned.today} +${learned.slack}`);
    budgets[name] = higher ? old : learned;
  }
  return budgets;
}

function judge(name, base, head, known, { gone, budgeted, itself }) {
  const from = base.map((run) => run[name] ?? 0), to = head.map((run) => run[name] ?? 0);
  const a = median(from), b = median(to), most = Math.max(...from), slack = known?.slack ?? Math.abs(a) * 0.05, count = kind(name) === "count";
  const verdict = () => {
    if (!known && most === 0 && (count ? reached(to) > 0 : COMES_ROUND.test(name) && reached(to) >= OFTEN)) return "NEW";
    if (!known && count && budgeted && reached(to) > most + slack + grain(name, a)) return "WORSE";
    if (!known) return Math.abs(b - a) <= slack + 1e-9 ? "same" : "unbudgeted";
    if (count && known.today > 0 && Math.max(...to) === 0) return gone.has(name) ? "better" : most > 0 || itself ? "GONE" : "gone?";
    // A counter that never moved between identical runs is worse as soon as the new runs are above every old one.
    const above = (limit, value) => slack === 0 && value > limit + grain(name, limit);
    if (count && (b - a > slack + 1e-9 && slack > 0 || above(most, reached(to)))) return busy(name, base) ? "BUSY" : "WORSE";
    if (count && !BY_FRAME.test(name) && (b > known.today + slack + 1e-9 && slack > 0 || above(known.today, Math.min(...to)))) return busy(name, base) ? "BUSY" : "OVER";
    if (Math.abs(b - a) <= slack + grain(name, a) + 1e-9) return "same";
    if (b < a) return "better";
    return count ? "higher?" : "slower?";
  };
  return { name, a, b, slack, verdict: verdict(), kind: kind(name), budget: known?.today };
}

const numbers = (runs) => runs.map((run) => run.numbers);
if (option("learn")) {
  const runs = read(list("learn"));
  process.stdout.write(`${JSON.stringify(learn(list("learn"), numbers(runs), option("keep") && budgetsFor(option("keep"), runs)), null, 1)}\n`);
} else {
  const sides = [read(list("base")), read(list("head"))], [base, head] = sides.map(numbers);
  const budgets = option("budgets") ? budgetsFor(option("budgets"), ...sides) : {};
  const about = { gone: new Set(list("gone")), budgeted: option("budgets") !== undefined, itself: option("base") === option("head") };
  const names = [...new Set([...base, ...head].flatMap(Object.keys).concat(Object.keys(budgets)))].sort();
  const rows = names.map((name) => judge(name, base, head, budgets[name], about));
  const share = (row) => Math.abs(row.b - row.a) / (row.a || 1);
  for (const row of rows.filter((each) => argv.includes("--all") || each.verdict !== "same").sort((x, y) => x.verdict.localeCompare(y.verdict) || share(y) - share(x)))
    console.log(`${row.verdict.padEnd(10)} ${row.kind.padEnd(6)} ${row.name.padEnd(64)} ${String(Math.round(row.a * 10) / 10).padStart(9)} -> ${String(Math.round(row.b * 10) / 10).padStart(9)}  allowed +/-${row.slack}${row.verdict === "OVER" ? `, budget ${row.budget}` : ""}`);
  const count = (verdict) => rows.filter((row) => row.verdict === verdict).length;
  console.log(`${rows.length} numbers: ${count("same")} same, ${count("better")} better, ${count("slower?")} clocks slower and ${count("higher?")} counters higher in some runs (look, not a failure), ${rows.filter((row) => row.kind === "count" && row.budget === undefined).length} counters without a budget, ${count("WORSE")} counters worse, ${count("OVER")} over their budget, ${count("NEW")} new, ${count("GONE")} gone without being named`);
  if (count("BUSY")) console.log("BUSY: the base's own runs drew very different numbers of frames, so something else used the computer");
  process.exit(count("WORSE") + count("OVER") + count("NEW") + count("GONE") ? 1 : count("BUSY") ? 2 : 0);
}
