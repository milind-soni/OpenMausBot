import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("perf-compare.mjs", import.meta.url));
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "perf-compare-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Turn { settled?: string; drawn?: boolean; drawnLive?: boolean; reactCommits?: number; fsyncs?: number; frameKb?: number; scriptMs?: number; nudges?: number | null; timerLine?: number; frames?: number; callbacks?: number; seconds?: number; largestCommit?: number; newTimer?: number; unbudgeted?: number; comesRound?: number; serverTimer?: number; platform?: string }
/** One run of the scenario: `reactCommits` is a counter that moves between identical runs, `fsyncs` one that never does.
 * `callbacks` is how many animation callbacks ran in each of the `frames` that were drawn, `seconds` how long the run took. All
 * commits together rendered 15,000 components. */
const report = ({ settled = "settled", drawn = true, drawnLive = true, reactCommits = 500, fsyncs = 11, frameKb = 80, scriptMs = 1_000, nudges = 1, timerLine = 10, frames = 600, callbacks = 2.88, seconds = 10, largestCommit = 340, newTimer, unbudgeted, comesRound, serverTimer, platform = "linux-x64" }: Turn) => ({
  meta: { commit: "x", platform },
  stream: { small: { settled, drawn, drawnLive, reactCommits, componentsRendered: 15_000, componentsRenderedPerCommit: 15_000 / Math.max(1, reactCommits), maxComponentsInOneCommit: largestCommit, scriptMs, serverFrameKb: frameKb, frames, timerFires: { raf: Math.round(frames * callbacks), "interval:10s": Math.floor(seconds / 10), "timeout:<50ms": newTimer, "timeout:200ms": unbudgeted, "interval:250ms": comesRound }, recalcStyleCount: frames * 2, layoutCount: frames, perFrame: { callbacks }, server: { fsyncs, timerCallbacks: seconds * 30, fired: { [`interval:500:server/a.ts:${timerLine}:3`]: 20, "interval:50:server/b.ts:7:3": serverTimer }, writes: nudges === null ? {} : { "setting-nudges.json": { calls: nudges } } } } },
});

let made = 0;
function runs(...turns: Turn[]): string {
  return turns.map((turn) => {
    const file = join(dir, `run-${made++}.json`);
    writeFileSync(file, JSON.stringify(report(turn)));
    return file;
  }).join(",");
}
const three = (turn: Turn) => runs(turn, turn, turn);
const compare = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { status, out: stdout + stderr, stdout };
};
function budgets(...args: string[]): string {
  const folder = join(dir, `budgets-${made++}`);
  mkdirSync(folder);
  writeFileSync(join(folder, "linux-x64.json"), compare("--learn", runs({ reactCommits: 490, scriptMs: 900 }, {}, { reactCommits: 510, scriptMs: 1_100 }, { frameKb: 80.1 }, {}, {}), ...args).stdout);
  return folder;
}

describe("the counter gate", () => {
  it.each<[string, Turn, string]>([
    ["a counter that moved in the learning runs rises by more than three times that", { reactCommits: 561 }, "WORSE"],
    ["a counter that never moved is one higher in every run", { fsyncs: 12 }, "WORSE"],
    ["a size that moved by no more than its rounding grows by more than that", { frameKb: 82 }, "WORSE"],
    ["every drawn frame runs one more callback, although fewer frames are drawn", { frames: 300, callbacks: 3.88 }, "WORSE"],
    ["a timer runs that the base does not have", { newTimer: 200 }, "NEW"],
    ["a timer of the page comes round that the base does not have", { comesRound: 40 }, "NEW"],
    ["a timer of the server comes round that the base does not have", { serverTimer: 200 }, "NEW"],
    ["the turn does not settle", { settled: "timeout" }, "BROKEN RUN"],
    ["the page never draws the whole answer", { drawn: false }, "BROKEN RUN"],
    ["the page shows nothing of the answer until it has ended", { drawnLive: false }, "BROKEN RUN"],
    ["a page that does nothing looks cheaper", { reactCommits: 0 }, "GONE"],
    ["a write disappears without being named", { nudges: null }, "GONE"],
    ["the two sides ran on different platforms", { platform: "darwin-arm64" }, "BROKEN RUN"],
  ])("fails when %s", (_, head, verdict) => {
    const { status, out } = compare("--base", three({}), "--head", three(head), "--budgets", budgets());
    expect(out).toContain(verdict);
    expect(status).toBe(verdict === "BROKEN RUN" ? 2 : 1);
  });

  it.each<[string, Turn[], string[]]>([
    ["nothing changed", [{}, {}, {}], []],
    ["a counter moves as much as it does between identical runs", [{ reactCommits: 560 }, { reactCommits: 560 }, {}], []],
    ["a counter that never moved is one higher in only some runs", [{ fsyncs: 12 }, {}, { fsyncs: 12 }], []],
    ["a clock doubles", [{ scriptMs: 2_000 }, { scriptMs: 2_000 }, { scriptMs: 2_000 }], []],
    ["a page that costs less draws twice the frames", [{ frames: 1_200 }, { frames: 1_200 }, { frames: 1_200 }], []],
    ["the run takes longer and counts more of the timers that come round", [{ seconds: 21 }, { seconds: 21 }, { seconds: 21 }], []],
    ["a timer that the base does not have runs in only some runs", [{ newTimer: 1 }, {}, { newTimer: 1 }], []],
    ["a timer of the server that the base does not have comes round in only some runs", [{ serverTimer: 9 }, {}, { serverTimer: 9 }], []],
    ["a slow timer that the base does not have comes round once", [{ comesRound: 1 }, { comesRound: 1 }, { comesRound: 1 }], []],
    ["commits are joined, so each one holds more components", Array<Turn>(3).fill({ reactCommits: 250, largestCommit: 400 }), []],
    ["the work in each frame moves by less than its rounding", [{ callbacks: 2.9 }, { callbacks: 2.9 }, { callbacks: 2.91 }], []],
    ["a write that goes away on purpose is named", [{ nudges: null }, { nudges: null }, { nudges: null }], ["--gone", "stream.small.server.writes.setting-nudges.json.calls"]],
  ])("passes when %s", (_, head, more) => {
    const { status, out } = compare("--base", three({}), "--head", runs(...head), "--budgets", budgets(), ...more);
    expect(out).toContain("0 counters worse");
    expect(status).toBe(0);
  });

  it.each<[string, Turn, string]>([
    ["a counter that never moves rises", { fsyncs: 40 }, "WORSE"],
    ["work shows that the base never does", { newTimer: 200 }, "NEW"],
  ])("fails when %s in four of the six runs, and passes when only the first three had it", (_, worse, verdict) => {
    const against = ["--base", runs({}, {}, {}, {}, {}, {}), "--budgets", budgets(), "--head"];
    const four = compare(...against, runs(worse, worse, {}, worse, {}, worse));
    expect(four.out).toContain(verdict);
    expect(four.status).toBe(1);
    expect(compare(...against, runs(worse, worse, worse, {}, {}, {})).status).toBe(0);
  });

  it("does not judge the work in each frame or how often the page renders while something else takes frames from the base's own runs, but still judges the rest", () => {
    const slow: Turn = { frames: 350, callbacks: 3.6 }, against = ["--base", runs({}, slow, {}), "--budgets", budgets(), "--head"];
    const itself = runs({ reactCommits: 561 }, { ...slow, reactCommits: 561 }, { reactCommits: 561 });
    const all = [compare(...against, three(slow)), compare(...against, three({ reactCommits: 561 })), compare("--base", itself, "--head", itself, "--budgets", budgets())];
    for (const one of all) expect(one).toMatchObject({ status: 2, out: expect.stringContaining("BUSY") });
    expect(compare("--base", runs({ fsyncs: 8 }, {}, {}), "--head", three({ fsyncs: 12 }), "--budgets", budgets()).status).toBe(1);
    expect(compare(...against, three({ ...slow, fsyncs: 12 }))).toMatchObject({ status: 1, out: expect.stringContaining("1 counters worse") });
    expect(compare(...against, three({})).status).toBe(0);
  });

  it("fails when a counter that has no budget yet does more", () => {
    const { status, out } = compare("--base", three({ unbudgeted: 200 }), "--head", three({ unbudgeted: 2_000 }), "--budgets", budgets());
    expect(out).toContain("1 counters without a budget, 1 counters worse");
    expect(status).toBe(1);
  });

  it("fails on the base itself for budgeted work that it has lost, and only prints it for a change of that base", () => {
    const without = three({ nudges: null });
    expect(compare("--base", without, "--head", without, "--budgets", budgets())).toMatchObject({ status: 1, out: expect.stringContaining("GONE") });
    expect(compare("--base", without, "--head", three({ nudges: null }), "--budgets", budgets())).toMatchObject({ status: 0, out: expect.stringContaining("gone?") });
  });

  it("calls a run broken that ended without a report", () => {
    const { status, out } = compare("--base", three({}), "--head", `${runs({}, {})},${join(dir, "head-3.json")}`, "--budgets", budgets());
    expect(out).toContain("head-3.json: this run ended without a report");
    expect(status).toBe(2);
  });

  it("passes when a size jumps because some runs join two writes to one", () => {
    const { status, out } = compare("--base", runs({ frameKb: 78 }, { frameKb: 78 }, {}), "--head", three({}), "--budgets", budgets());
    expect(out).toContain("0 counters worse, 0 over their budget");
    expect(status).toBe(0);
  });

  it("fails when small losses, each inside the noise, have added up above the budget", () => {
    const { status, out } = compare("--base", three({ reactCommits: 550 }), "--head", three({ reactCommits: 590 }), "--budgets", budgets());
    expect(out).toContain("0 counters worse, 1 over their budget");
    expect(status).toBe(1);
  });

  it("does not hold the work in each frame to a budget, because a slow computer draws fewer frames and does more in each", () => {
    const slow = three({ frames: 200, callbacks: 5 }), { status, out } = compare("--base", slow, "--head", slow, "--budgets", budgets());
    expect(out).toContain("0 counters worse, 0 over their budget");
    expect(status).toBe(0);
  });

  it("knows a server timer again when its line has moved", () => {
    const { out } = compare("--base", three({}), "--head", three({ timerLine: 99 }), "--budgets", budgets());
    expect(out).toContain("16 numbers: 16 same");
  });

  it("does not judge runs by the budgets of another platform", () => {
    const mac = three({ platform: "darwin-arm64" }), { status, out } = compare("--base", mac, "--head", mac, "--budgets", budgets());
    expect(out).toContain("NO BUDGETS\nlearn them for darwin-arm64 first");
    expect(status).toBe(3);
  });

  it("only prints a number that has no budget", () => {
    const { status, out } = compare("--base", three({}), "--head", three({ reactCommits: 5_000 }));
    expect(out).toContain("unbudgeted");
    expect(status).toBe(0);
  });

  it("learns nothing when one of the files is no report of a run", () => {
    const look = join(dir, "look-desktop-light.json");
    writeFileSync(look, JSON.stringify([{ state: "a chat", styles: 0, pixels: 0 }]));
    const { status, stdout } = compare("--learn", `${three({})},${three({})},${look}`);
    expect(stdout).toBe("");
    expect(status).toBe(2);
  });

  it("learns nothing from three runs, or from two versions", () => {
    const of = (name: string) => [1, 2, 3].map((run) => {
      const file = join(dir, `${name}-${run}.json`);
      writeFileSync(file, JSON.stringify(report({})));
      return file;
    }).join(",");
    for (const keep of [[], ["--keep", budgets()]]) expect(compare("--learn", three({}), ...keep)).toMatchObject({ status: 2, stdout: "", out: expect.stringContaining("fewer than six runs") });
    expect(compare("--learn", `${of("base")},${of("head")}`)).toMatchObject({ status: 2, stdout: "", out: expect.stringContaining("two versions") });
  });

  it("learns lower numbers with the old slack, and keeps the old number where the new code does more", () => {
    const cheaper: Turn = { fsyncs: 12, reactCommits: 300 };
    const learned = JSON.parse(compare("--learn", runs(...Array<Turn>(6).fill(cheaper)), "--keep", budgets()).stdout) as Record<string, { today: number; slack: number }>;
    expect(learned["stream.small.server.fsyncs"]).toMatchObject({ today: 11, slack: 0 });
    expect(learned["stream.small.reactCommits"]).toMatchObject({ today: 300, slack: 60 });
  });
});
