import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EVALS_LANE, lanesFor, PACKAGED_SERVER_LANE, runLanes, vitestLane } from "./ci-linux-lanes.mjs";
import { SOURCE_GUARD_SKIP, vitestMatrix } from "./ci-scope.mjs";

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function scratch() {
  const directory = mkdtempSync(join(tmpdir(), "omb-ci-lanes-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("Linux lanes", () => {
  it("gives every Linux shard its own lane, the node tests only on the first, then evals and the packaged server", () => {
    const shards = vitestMatrix(["ubuntu-latest"]).include;
    const lanes = lanesFor({ vitest: shards, evals: true, packaged_server: true }, "/t/retries.jsonl");
    expect(lanes.map((lane) => lane.name)).toEqual([
      ...shards.map((entry) => `vitest (ubuntu-latest, ${entry.part})`), EVALS_LANE.name, PACKAGED_SERVER_LANE.name,
    ]);
    expect(lanes[0]).toEqual({
      name: "vitest (ubuntu-latest, shard 1/8)",
      env: { OMB_VITEST_RETRY_LOG: "/t/retries.jsonl", OMB_VITEST_E2E: "all", OMB_VITEST_SUBSET: "", OMB_VITEST_SKIP: SOURCE_GUARD_SKIP.join(" "), OMB_VITEST_WORKERS: 4, OMB_TEST_SERVER_BUNDLE: "1", OMB_TEST_WORKER_BASE: "0" },
      commands: ["pnpm exec vitest run  --shard=1/8 --reporter=default --reporter=github-actions", "pnpm broker:test && pnpm test:electron"],
    });
    expect(lanes.slice(1, 8).every((lane) => lane.commands.length === 1)).toBe(true);
    // One loopback for every lane: each lane's workers come after the workers of the lanes before it.
    expect(lanes.map((lane) => lane.env.OMB_TEST_WORKER_BASE)).toEqual(["0", "4", "8", "12", "16", "20", "24", "28", "32", "33"]);
  });

  it("runs a subset's files and leaves out what the plan leaves out", () => {
    const entry = { os: "ubuntu-latest", part: "docs tests", shard: 1, shards: 1, files: "a.test.ts b.test.ts", e2e: "all", node_tests: false, workers: 4 };
    const base = (lane: { env: Record<string, unknown> }, at: string) => ({ ...lane, env: { ...lane.env, OMB_TEST_WORKER_BASE: at } });
    expect(lanesFor({ vitest: [entry], evals: false, packaged_server: false }, "/r")).toEqual([base(vitestLane(entry, "/r"), "0")]);
    expect(vitestLane(entry, "/r").commands).toEqual(["pnpm exec vitest run a.test.ts b.test.ts --shard=1/1 --reporter=default --reporter=github-actions"]);
    expect(lanesFor({ vitest: [], evals: true, packaged_server: false }, "/r")).toEqual([base(EVALS_LANE, "0")]);
  });

  // The lanes run on one Linux VM: a lane is a process group, stopped with kill(-pid), which Windows has no form of.
  it.skipIf(process.platform === "win32")("runs lanes at once, prints each log whole when it ends, and names every lane that failed or ran out of time", async () => {
    const lines: string[] = [];
    let summary = "";
    const failed = await runLanes([
      { name: "slow pass", env: { WORD: "late" }, commands: ["sleep 0.6", "echo \"$WORD one\"", "echo two"] },
      { name: "quick fail", env: {}, commands: ["echo before", "exit 3", "echo never"] },
      { name: "hang", env: {}, commands: ["echo hanging", "sleep 30"] },
    ], { dir: scratch(), timeoutMs: 1_500, heartbeatMs: 250, log: (line) => lines.push(line), summary: (text) => { summary = text; } });
    expect(failed.sort()).toEqual(["hang", "quick fail"]);
    const groups = lines.filter((line) => line.startsWith("::group::"));
    expect(groups[0]).toMatch(/^::group::quick fail: FAILED \(exit 3\) after 0m0\ds$/);
    expect(groups[1]).toMatch(/^::group::slow pass: passed after 0m0\ds$/);
    expect(groups[2]).toMatch(/^::group::hang: FAILED \(SIGKILL\) after 0m0[12]s$/);
    expect(lines[lines.indexOf(groups[1]) + 1]).toBe("late one\ntwo");
    expect(lines[lines.indexOf(groups[0]) + 1]).toBe("before");
    expect(lines).toContain("::error title=hang::still running after 0m02s, so it was stopped");
    expect(lines.some((line) => /still running .*hang/.test(line))).toBe(true);
    expect(summary).toContain("| quick fail | FAILED (exit 3) |");
    expect(summary).toContain("| slow pass | passed |");
  });

  it.skipIf(process.platform === "win32")("starts no waiting lane after cancellation", async () => {
    const dir = scratch();
    const trace = join(dir, "trace");
    writeFileSync(trace, "");
    const listeners = new Set(process.listeners("SIGINT"));
    const result = runLanes([
      { name: "running", commands: ["sleep 10"] },
      { name: "waiting", env: { TRACE: trace }, commands: ['echo started >> "$TRACE"'] },
    ], { dir, timeoutMs: 15_000, atOnce: 1, log: () => {} });
    const stop = process.listeners("SIGINT").find(listener => !listeners.has(listener));
    expect(stop).toBeDefined();
    stop!("SIGINT");
    expect(await result).toEqual(["running"]);
    expect(readFileSync(trace, "utf8")).toBe("");
  });

  it.skipIf(process.platform === "win32")("runs at most atOnce lanes at a time, starting the next in plan order as one ends", async () => {
    const dir = scratch();
    const trace = join(dir, "trace.txt");
    const lane = (name: string, waitForPeer = false) => ({ name, env: { TRACE: trace }, commands: [
      `echo "start ${name}" >> "$TRACE"`,
      ...(waitForPeer ? ['until [ "$(grep -c "^start " "$TRACE")" -ge 2 ]; do sleep 0.02; done'] : []),
      `echo "end ${name}" >> "$TRACE"`,
    ] });
    const quiet = { dir, timeoutMs: 10_000, heartbeatMs: 60_000, log: () => {} };

    expect(await runLanes([lane("a"), lane("b"), lane("c")], { ...quiet, atOnce: 1 })).toEqual([]);
    expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);

    writeFileSync(trace, "");
    expect(await runLanes([lane("a", true), lane("b", true), lane("c")], { ...quiet, atOnce: 2 })).toEqual([]);
    const two = readFileSync(trace, "utf8").trim().split("\n");
    expect(two.slice(0, 2).sort()).toEqual(["start a", "start b"]);
    expect(two.indexOf("start c")).toBeGreaterThan(Math.min(two.indexOf("end a"), two.indexOf("end b")));
  });
});
