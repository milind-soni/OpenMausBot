import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as immediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = fileURLToPath(import.meta.url);
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const rounded = (value) => Number(value.toFixed(3));
const cgroupLimit = (name) => {
  try { return readFileSync(`/sys/fs/cgroup/${name}`, "utf8").trim(); } catch { return null; }
};

if (process.argv[2] === "--child") {
  const [scenario, label, modulePath, database] = process.argv.slice(3);
  const originalSetTimeout = globalThis.setTimeout, originalClearTimeout = globalThis.clearTimeout, originalNow = Date.now;
  const idleTimers = new Map();
  let advanced = 0;
  Date.now = () => originalNow() + advanced;
  globalThis.setTimeout = (callback, ms, ...args) => {
    const timer = originalSetTimeout(callback, ms, ...args);
    if (ms === 60_000 || ms === 300_000) idleTimers.set(timer, () => callback(...args));
    return timer;
  };
  globalThis.clearTimeout = (timer) => { idleTimers.delete(timer); originalClearTimeout(timer); };
  const workers = new Set();
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (...args) { workers.add(this); return post.apply(this, args); };
  const liveWorkers = () => [...workers].filter((worker) => worker.threadId !== -1);
  const waitForWorkers = () => Promise.all(liveWorkers().map((worker) => once(worker, "exit")));
  const collect = async () => { for (let i = 0; i < 5; i++) { await immediate(); globalThis.gc(); } };
  const memory = () => {
    const usage = process.memoryUsage();
    return { rssMiB: rounded(usage.rss / 1024 ** 2), heapMiB: rounded(usage.heapUsed / 1024 ** 2), liveWorkers: liveWorkers().length };
  };
  const expire = async () => {
    advanced += 300_001;
    const exiting = scenario === "search" && idleTimers.size ? waitForWorkers() : Promise.resolve();
    for (const [timer, callback] of idleTimers) { globalThis.clearTimeout(timer); callback(); }
    await exiting;
    await collect();
  };
  const module = await import(pathToFileURL(modulePath).href);
  const before = memory();
  let search;
  try {
    if (scenario === "search") {
      search = new module.MessageSearchWorker(database);
      let at = performance.now();
      const first = await search.search("synthetic", 40);
      const firstMs = rounded(performance.now() - at);
      assert.equal(first.length, 40);
      at = performance.now();
      const burst = await Promise.all(Array.from({ length: 8 }, () => search.search("synthetic", 40)));
      const burstMs = rounded(performance.now() - at);
      for (const hits of burst) assert.deepEqual(hits, first);
      await collect();
      const held = memory();
      await expire();
      const idle = memory();
      assert.equal(idle.liveWorkers, label === "before" ? 1 : 0);
      at = performance.now();
      assert.deepEqual(await search.search("synthetic", 40), first);
      const resumeMs = rounded(performance.now() - at);
      console.log(JSON.stringify({ scenario, label, before, held, idle, firstMs, burstMs, resumeMs, resultHash: hash(first) }));
    } else {
      const original = Array.from({ length: 6_000 }, (_, i) => `Item ${i} has the old value and needs a careful review.`).join("\n\n");
      const edited = Array.from({ length: 6_000 }, (_, i) => `Item ${i} has the new value and needs a careful review.`).join("\n\n");
      const compare = async () => {
        const at = performance.now();
        const answer = await module.compareInWorker(original, edited);
        assert.ok("list" in answer, JSON.stringify(answer));
        return { ref: new WeakRef(answer.list), resultHash: hash(answer.list), bytes: Buffer.byteLength(JSON.stringify(answer.list)), ms: rounded(performance.now() - at) };
      };
      const first = await compare();
      const repeated = await compare();
      assert.equal(first.ref.deref(), repeated.ref.deref());
      await waitForWorkers();
      await collect();
      const held = memory();
      await expire();
      const idle = memory();
      const retained = first.ref.deref() !== undefined;
      assert.equal(retained, label === "before");
      const resumed = await compare();
      assert.equal(resumed.resultHash, first.resultHash);
      await waitForWorkers();
      console.log(JSON.stringify({ scenario, label, before, held, idle, retained, resultBytes: first.bytes,
        firstMs: first.ms, cachedMs: repeated.ms, resumeMs: resumed.ms, resultHash: first.resultHash }));
    }
  } finally {
    await search?.close();
    module.__forgetLastComparisonForTests?.();
    for (const timer of idleTimers.keys()) originalClearTimeout(timer);
    Worker.prototype.postMessage = post;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    Date.now = originalNow;
  }
} else {
  const ref = process.argv[2];
  if (!ref) throw new Error("Usage: node scripts/bench-cloud-idle-memory.mjs <baseline-ref> [rounds=3]");
  const rounds = Number(process.argv[3] ?? 3);
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error("rounds must be a positive integer");
  const directory = mkdtempSync(join(tmpdir(), "omb-cloud-idle-bench-"));
  try {
    const database = join(directory, "messages.db");
    const db = new DatabaseSync(database);
    try {
      db.exec("CREATE TABLE messages(thread_id TEXT, id TEXT, at INTEGER, role TEXT, kind TEXT, text TEXT, json TEXT); BEGIN");
      const insert = db.prepare("INSERT INTO messages VALUES(?, ?, ?, 'user', 'text', ?, '{}')");
      for (let i = 0; i < 25_000; i++) insert.run(`thread-${i % 50}`, `message-${i}`, i, `synthetic ${i}: ${"archive text ".repeat(20)}`);
      db.exec("COMMIT");
    } finally { db.close(); }
    const files = { search: "message-search-worker.ts", comparison: "text-changes-worker.ts" };
    const baseline = {};
    for (const [scenario, name] of Object.entries(files)) {
      const source = execFileSync("git", ["show", `${ref}:server/${name}`], { cwd: root, encoding: "utf8" });
      baseline[scenario] = join(directory, name);
      writeFileSync(baseline[scenario], source.replaceAll("import.meta.url", JSON.stringify(pathToFileURL(join(root, "server", name)).href)));
    }
    console.log(JSON.stringify({ benchmark: "cloud-idle-memory", baseline: ref, node: process.version, platform: process.platform, arch: process.arch,
      cgroup: { memoryMax: cgroupLimit("memory.max"), cpuMax: cgroupLimit("cpu.max"), pidsMax: cgroupLimit("pids.max") },
      scope: "Separate 256 MiB parent heaps; synthetic data, real workers, manually advanced idle timers and explicit GC. Process RSS is allocator-dependent, not whole-container or production-cloud usage." }));
    for (let round = 1; round <= rounds; round++) {
      for (const [scenario, name] of Object.entries(files)) {
        const results = [];
        for (const label of ["before", "after"]) {
          const modulePath = label === "before" ? baseline[scenario] : join(root, "server", name);
          const result = JSON.parse(execFileSync(process.execPath, ["--expose-gc", "--max-old-space-size=256", script, "--child", scenario, label, modulePath, database], {
            cwd: root, env: { ...process.env, OMB_DATA_DIR: directory }, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "inherit"],
          }));
          results.push(result);
          console.log(JSON.stringify({ round, ...result }));
        }
        assert.equal(results[0].resultHash, results[1].resultHash);
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
