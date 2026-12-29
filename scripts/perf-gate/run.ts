#!/usr/bin/env -S node --experimental-strip-types
// Is this checkout slower than the commit it started from? Builds the page of both, streams one long reply into a real page
// on each in turn, and compares the medians of what was counted. Exit 1 when a counter got worse or is over its budget.
// On that commit itself, only the budgets are checked.
//   pnpm perf:gate [--base origin/main] [--rounds 3] [--looks] [--ignore CSS_PROPERTY] [--desktop] [--gone COUNTER,...]
//     [--budgets DIR] [--chrome PATH] [--out DIR]
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { removeTempDir } from "../../server/testing/cleanup.ts";
import { ensureUiBrowser } from "../testing/control-omb-ui.ts";

const ROOT = resolve(import.meta.dirname, "..", "..");
const LOOKS = ["desktop light", "desktop dark", "advanced", "phone width", "right to left"];
/** The base is measured with this checkout's tools, so both sides are counted in the same way. */
const TOOLS = [
  "scripts/perf-gate", "scripts/bench-desktop.ts", "scripts/testing/bench-desktop-page.ts", "scripts/testing/bench-desktop-seed.ts",
  "scripts/testing/bench-server-tally.mjs", "scripts/testing/bench-long-reply.ts", "server/testing/cleanup.ts",
];

const { values } = parseArgs({
  options: {
    base: { type: "string", default: "origin/main" },
    rounds: { type: "string", default: "3" },
    looks: { type: "boolean", default: false },
    desktop: { type: "boolean", default: false },
    ignore: { type: "string" },
    gone: { type: "string" },
    budgets: { type: "string", default: join(import.meta.dirname, "budgets") },
    chrome: { type: "string" },
    out: { type: "string", default: join(ROOT, ".omb-scratch", "perf-gate") },
  },
});
const rounds = Number(values.rounds);
if (!Number.isInteger(rounds) || rounds < 1) throw new Error("--rounds needs a whole number from 1");
if (process.platform === "win32") throw new Error("the performance gate runs on macOS and Linux");
const out = resolve(values.out);

/** With one of these set, git works on the repository it names, whatever folder it is started in. */
const GIT_PLACES = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_PREFIX"]);
const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !GIT_PLACES.has(name)));
const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, env, encoding: "utf8" }).trim();
const say = (line: string) => process.stderr.write(`perf-gate: ${line}\n`);

const running = new Set<ChildProcess>();
function run(command: string, args: string[], cwd: string, extra: NodeJS.ProcessEnv = {}, stdout: "ignore" | "inherit" = "ignore"): Promise<number> {
  return new Promise((done, fail) => {
    if (ending) return;
    const child = spawn(command, args, { cwd, env: { ...env, ...extra }, stdio: ["ignore", stdout, "inherit"] });
    running.add(child);
    child.on("error", fail);
    child.on("close", (code) => { running.delete(child); done(code ?? 1); });
  });
}
async function must(what: string, ...call: Parameters<typeof run>): Promise<void> {
  const code = await run(...call);
  if (code !== 0) throw new Error(`${what} failed with exit ${code}`);
}
/** A run that ends early leaves no report, and a comparison without one says that the run is broken. */
async function reported(what: string, report: string, ...call: Parameters<typeof run>): Promise<void> {
  rmSync(report, { force: true });
  const code = await run(...call);
  if (code !== 0) say(`${what} ended with exit ${code}`);
}
const STRIP = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];

interface Side { name: "base" | "head"; root: string; reports: string[]; windows: string[] }
const work = mkdtempSync(join(tmpdir(), "omb-perf-gate-"));
const built = (side: Side, variant: "page" | "profile") => join(work, `${side.name}-${variant}`);
/** The app's data and profile. macOS allows about 104 characters for the path of a socket, so the folder stands in /tmp. */
const windowData = values.desktop ? mkdtempSync("/tmp/openmausbot-bench-window-") : "";
const head: Side = { name: "head", root: ROOT, reports: [], windows: [] };
let base: Side = head;
let chrome = "";

async function clean(): Promise<void> {
  if (base !== head) {
    try {
      git("worktree", "remove", "--force", base.root);
    } catch { /* git had not added it yet */ }
  }
  await Promise.all([work, windowData].filter(Boolean).map(removeTempDir));
}
let ending: Promise<void> | undefined;
/** The last step and a signal both end here, whichever is first: what still runs is stopped before its folders go. */
function end(code: number): Promise<void> {
  return ending ??= (async () => {
    await Promise.all([...running].map((child) => { child.kill(); return once(child, "close"); }));
    await clean();
    process.exit(code);
  })();
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => void end(130));

async function prepare(): Promise<Side[]> {
  const commit = git("merge-base", "HEAD", values.base);
  if (commit === git("rev-parse", "HEAD") && !git("status", "--porcelain")) {
    say(`this is ${commit.slice(0, 10)}, the base itself: only the budgets are checked`);
  } else {
    base = { name: "base", root: join(work, "base"), reports: [], windows: [] };
    say(`the base is ${commit.slice(0, 10)}`);
    git("worktree", "add", "--quiet", "--detach", base.root, commit);
    for (const tool of TOOLS) cpSync(join(ROOT, tool), join(base.root, tool), { recursive: true });
    await must("pnpm install", "pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], base.root, { OMB_SKIP_HOOKS: "1" });
  }
  const sides = [...new Set([base, head])];
  for (const variant of ["page", "profile"] as const) {
    say(`building the ${variant}`);
    await Promise.all(sides.map((side) => must(`the ${side.name}'s build`, process.execPath,
      ["--max-old-space-size=8192", "scripts/perf-gate/build.mjs", built(side, variant), ...(variant === "profile" ? ["--profile"] : [])], side.root)));
  }
  return sides;
}

/** Adds the same number of runs on both sides and compares all but the first `skip` of each. */
async function measure(sides: Side[], skip: number): Promise<number> {
  for (let round = 0; round < rounds; round += 1) {
    for (const side of sides) {
      const report = join(out, `${side.name}-${side.reports.length + 1}.json`);
      await reported(`the ${side.name}'s run`, report, process.execPath, [...STRIP, "scripts/bench-desktop.ts", "--only", "stream", "--chrome", chrome, "--out", report], side.root,
        { OMB_BENCH_DIST: built(side, "page"), OMB_BENCH_PROFILE_DIST: built(side, "profile") });
      side.reports.push(report);
    }
  }
  return run(process.execPath, [join(import.meta.dirname, "perf-compare.mjs"), "--base", base.reports.slice(skip).join(","), "--head", head.reports.slice(skip).join(","),
    "--budgets", resolve(values.budgets), ...(values.gone ? ["--gone", values.gone] : [])], ROOT, {}, "inherit");
}

async function buildApps(sides: Side[]): Promise<void> {
  say("building the app itself");
  await Promise.all(sides.map(async (side) => {
    rmSync(join(side.root, "dist"), { recursive: true, force: true });
    cpSync(built(side, "page"), join(side.root, "dist"), { recursive: true });
    await must(`the ${side.name}'s server`, "pnpm", ["build:server"], side.root);
  }));
}

/** The app itself, Electron with its own server and its own window, started on each side in turn with the same data. */
async function measureWindow(sides: Side[], skip: number): Promise<number> {
  for (let round = 0; round < rounds; round += 1) {
    for (const side of sides) {
      const report = join(out, `window-${side.name}-${side.windows.length + 1}.json`);
      await reported(`the ${side.name}'s window`, report, process.execPath, [...STRIP, "scripts/bench-launch.mjs", "--root", windowData, "--app", side.root, "--seed", "30,60,300",
        "--runs", "1", "--session", "--label", side.name, "--out", report], ROOT);
      side.windows.push(report);
    }
  }
  return run(process.execPath, [join(import.meta.dirname, "window-compare.mjs"), "--base", base.windows.slice(skip).join(","), "--head", head.windows.slice(skip).join(",")], ROOT, {}, "inherit");
}

const BROKEN_RUN = 2, NO_BUDGETS = 3;
/** One unlucky run must not decide: when something looks worse, the same number of runs is added on both sides. When a run is
 * broken or the computer was busy, only the new ones count. */
async function decide(compare: (sides: Side[], skip: number) => Promise<number>, sides: Side[]): Promise<number> {
  const first = await compare(sides, 0);
  if (first === 0 || first === NO_BUDGETS) return first;
  say(`${first === BROKEN_RUN ? "these runs do not count" : "something looks worse"}: ${rounds} more runs a side decide`);
  return compare(sides, first === BROKEN_RUN ? rounds : 0);
}

/** A row of the chat mounts its buttons when it passes under the pointer, and which rows do so while the chat scrolls varies. So
 * a look that differs is taken once more and has to differ again. */
async function compareLooks(): Promise<number> {
  const left = [...LOOKS];
  let worst = 0;
  const compare = (look: string) => run(process.execPath, [...STRIP, "scripts/perf-gate/compare-looks.ts", "--a", built(base, "page"), "--b", built(head, "page"), "--look", look,
    ...(values.ignore ? [`--ignore=${values.ignore}`] : []), "--chrome", chrome, "--out", join(out, `look-${look.replaceAll(" ", "-")}.json`)], ROOT, {}, "inherit");
  const next = async () => {
    for (let look = left.shift(); look; look = left.shift()) {
      if (await compare(look) === 0) continue;
      say(`"${look}" differs: it is taken once more`);
      worst = Math.max(worst, await compare(look));
    }
  };
  await Promise.all([next(), next()]);
  return worst;
}

let exitCode = 1;
try {
  mkdirSync(out, { recursive: true });
  chrome = resolve(values.chrome ?? (await ensureUiBrowser(process.env, say)).chrome ?? "");
  const sides = await prepare();
  exitCode = await decide(measure, sides);
  if (values.looks && base !== head) exitCode = Math.max(exitCode, await compareLooks());
  if (values.desktop && base !== head) {
    await buildApps(sides);
    exitCode = Math.max(exitCode, await decide(measureWindow, sides));
  }
  say(`the reports are in ${out}`);
} catch (error) {
  exitCode = 1;
  say(error instanceof Error ? error.message : String(error));
}
await end(exitCode);
