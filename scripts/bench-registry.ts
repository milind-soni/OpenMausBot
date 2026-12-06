// What one registry save costs as bots and threads grow: bots.json and groups.json rewritten whole, with fsync, by the
// real Store. Synthetic data in a throwaway folder per cell; never the person's own. Opt-in only (pnpm bench:registry),
// never part of the test suite.
//   pnpm bench:registry                         the default matrix
//   pnpm bench:registry 34x200 1x11168          only these cells (bots x threads per bot)
//   pnpm bench:registry --samples 200           more samples per operation (default 40, 20 at 20,000 threads and up)
//   pnpm bench:registry --save out.json         also write the results
//   pnpm bench:registry --gate base.json        fail when an operation writes more bytes or fsyncs, or costs more median
//                                               CPU, than the same cell and operation in base.json (made with --save)
//   pnpm bench:registry --median-gate a1.json,a2.json,a3.json b1.json,b2.json,b3.json
//                                               no run: the gate on the medians of interleaved rounds saved with --save
//                                               (b's median CPU per op against a's, bytes and fsyncs as below); one round's
//                                               CPU is too noisy for the gate on a busy laptop
//   pnpm bench:registry --layout json           where threads are kept: json (thread rows off, today's files only) or
//                                               dual (stage (b) of docs/design/threads-in-sqlite.md: the same files, and
//                                               the changed threads as rows in registry.db after each write)
// In dual, registry.db is written by SQLite, which node:fs never sees: its bytes are the growth of registry.db-wal per
// operation (walKbPerOp, beside kbPerOp, which stays the JSON's), its commits are counted per operation, and its syncs
// are inferred, not counted: a commit at synchronous = NORMAL in WAL mode does not sync, and automatic checkpoints are off
// (registry-db.ts), so the only syncs are the idle-timer checkpoints, counted apart (checkpoints). The start of the rows
// (rowsStartMs: the backfill at first start; rowsTrustedMs: a later start whose identity matches; rowsRebuildMs: one whose
// file changed behind the rows) and the database's size are recorded too.
// The gate compares bytes written and fsyncs per operation (deterministic) and CPU time per operation, never wall time:
// a cell of 11,168 threads is too noisy in wall time for a 2 ms budget. Each operation is also timed in wall time, p50 /
// p95 / max, for the record.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { arch, cpus, platform, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const DEFAULT_CELLS = ["1x5", "5x50", "34x200", "100x200", "200x200", "1x100", "1x1000", "1x11168"];
const CELL = /^(\d+)x(\d+)$/;
const LAYOUTS = ["json", "dual"];
/** The gate's allowance on CPU per operation: a ratio and a floor, for the noise of one host. */
const CPU_SLACK = { ratio: 1.15, ms: 0.5 };

type OpResult = { p50Ms: number; p95Ms: number; maxMs: number; cpuP50Ms: number; cpuMeanMs: number; kbPerOp: number; fsyncsPerOp: number; samples: number; walKbPerOp?: number; commitsPerOp?: number };
type Result = {
  bots: number; threadsPerBot: number; rooms: number; threadsPerRoom: number;
  botsJsonKb: number; groupsJsonKb: number; loadMs: number; heapMb: number; heapAfterSaveMb: number;
  serializeP50Ms: number;
  heapEndMb?: number;
  rows?: { rowsStartMs: number; rowsTrustedMs: number; rowsRebuildMs: number; dbKb: number; walKbAtEnd: number; checkpoints: number; rows: number; verifyPassMs: number; verifyRows: number; longestSliceMs: number };
  ops: Record<string, OpResult>;
};

const round = (value: number) => Number(value.toFixed(2));
const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!);
};

// Every byte the Store writes and every fsync, counted by wrapping node:fs before the Store loads (in the child only).
let writtenBytes = 0, fsyncs = 0;
function countWrites() {
  const length = (data: unknown) => typeof data === "string" ? Buffer.byteLength(data) : (data as { byteLength?: number } | null)?.byteLength ?? 0;
  const mutable = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["writeFileSync", "appendFileSync"]) {
    const original = mutable[name]!;
    mutable[name] = (...args: unknown[]) => { writtenBytes += length(args[1]); return original(...args); };
  }
  const writeSync = mutable.writeSync!;
  mutable.writeSync = (...args: unknown[]) => { const wrote = writeSync(...args); writtenBytes += typeof wrote === "number" ? wrote : 0; return wrote; };
  const fsyncSync = mutable.fsyncSync!;
  mutable.fsyncSync = (...args: unknown[]) => { fsyncs++; return fsyncSync(...args); };
  syncBuiltinESMExports();
}

/** In dual: the size of registry.db-wal and the rows' commits so far (no checkpoint runs inside a measure). */
let rowsProbe: (() => { wal: number; commits: number }) | null = null;
/** In dual: the turn's row transaction, which the server commits in the next turn of the event loop, run inside each
 * sample's timing (one operation is one turn). */
let rowsFlush: (() => void) | null = null;

/** `run` n times, each followed by `flush` inside the timing: wall and CPU time per sample, bytes and fsyncs per op. */
function measure(samples: number, run: (i: number) => void, flush?: () => void): OpResult {
  const wall: number[] = [], cpu: number[] = [];
  const bytes0 = writtenBytes, fsyncs0 = fsyncs, rows0 = rowsProbe?.();
  for (let i = 0; i < samples; i++) {
    const cpuAt = process.cpuUsage(), at = performance.now();
    run(i);
    flush?.();
    rowsFlush?.();
    wall.push(performance.now() - at);
    const used = process.cpuUsage(cpuAt);
    cpu.push((used.user + used.system) / 1000);
  }
  return {
    p50Ms: percentile(wall, 0.5), p95Ms: percentile(wall, 0.95), maxMs: percentile(wall, 1),
    cpuP50Ms: percentile(cpu, 0.5), cpuMeanMs: round(cpu.reduce((sum, value) => sum + value, 0) / samples),
    kbPerOp: round((writtenBytes - bytes0) / samples / 1024), fsyncsPerOp: round((fsyncs - fsyncs0) / samples), samples,
    ...(rows0 ? (() => { const rows1 = rowsProbe!(); return { walKbPerOp: round((rows1.wal - rows0.wal) / samples / 1024), commitsPerOp: round((rows1.commits - rows0.commits) / samples) }; })() : {}),
  };
}

/** One cell, in a child whose OMB_DATA_DIR is already a fresh folder: config reads it at import. */
async function runCell(bots: number, threadsPerBot: number, askedSamples: number | undefined): Promise<Result> {
  countWrites();
  const dataDir = process.env.OMB_DATA_DIR!;
  const dual = process.env.OMB_THREAD_ROWS === "shadow";
  const { Store } = await import("../server/store.ts");
  const { activeThreadRows } = await import("../server/registry-dual.ts");
  const { SLICE_MS } = await import("../server/registry-rows.ts");
  const { batchSaves, flushLaterSaves } = await import("../server/save-batch.ts");
  const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });

  // Template records written by the Store itself, so the clones carry today's fields: a thread of about 1 KB, as used.
  const seed = new Store(selection);
  const bot = seed.createBot({ name: "Template", title: "Researcher", description: "Synthetic bot for the registry bench" });
  const thread = seed.createTask(bot.id, "Synthetic thread title of a usual length", false)!;
  seed.setResumeCursor(bot.id, "claude", randomUUID(), thread.threadId);
  seed.markTaskDispatched(bot.id, thread.threadId, "claude");
  seed.setTaskAskedAt(bot.id, thread.threadId, Date.now());
  seed.addTaskUsage(bot.id, thread.threadId, { input: 123456, output: 2345, cachedInput: 100000, costUsd: 0.1234, context: { tokens: 54321, window: 200000 } });
  seed.setHandedMessages(bot.id, thread.threadId, "claude", { session: randomUUID(), config: "c".repeat(64), omitted: randomUUID(), through: randomUUID(), ids: Array.from({ length: 4 }, () => randomUUID()) } as never);
  seed.patchTask(bot.id, thread.threadId, { lastContextModel: "claude-sonnet-5" } as never);
  flushLaterSaves();
  const room = seed.createGroup("Template room", [bot.id], false, undefined, { bulletin: "Synthetic bulletin." });
  const botTemplate = JSON.parse(readFileSync(join(dataDir, "bots.json"), "utf8"))[0];
  const roomTemplate = JSON.parse(readFileSync(join(dataDir, "groups.json"), "utf8")).find((r: { id: string }) => r.id === room.id);
  const taskTemplate = botTemplate.tasks.find((t: { threadId: string }) => t.threadId === thread.threadId);
  const roomTaskTemplate = roomTemplate.tasks[0];

  const rooms = Math.ceil(bots / 10);
  const threadsPerRoom = Math.min(threadsPerBot, 20);
  const now = Date.now();
  const botRecords = Array.from({ length: bots }, (_, b) => {
    const tasks = Array.from({ length: threadsPerBot }, (_, t) => ({
      ...structuredClone(taskTemplate), threadId: randomUUID(), title: `Thread ${t} of bot ${b}`,
      createdAt: now - t * 60_000, updatedAt: now - t * 60_000, resumeCursors: { claude: randomUUID() },
    }));
    return { ...structuredClone(botTemplate), id: randomUUID(), name: `Bot ${b}`, threadId: tasks[0]!.threadId, tasks };
  });
  const roomRecords = Array.from({ length: rooms }, (_, r) => {
    const tasks = Array.from({ length: threadsPerRoom }, (_, t) => ({
      ...structuredClone(roomTaskTemplate), threadId: randomUUID(), title: `Room thread ${t}`, createdAt: now - t * 60_000, updatedAt: now - t * 60_000,
    }));
    return { ...structuredClone(roomTemplate), id: randomUUID(), name: `Room ${r}`, threadId: tasks[0]!.threadId,
      memberIds: botRecords.slice(0, 5).map((record) => record.id), tasks };
  });
  writeFileSync(join(dataDir, "bots.json"), JSON.stringify(botRecords), { mode: 0o600 });
  writeFileSync(join(dataDir, "groups.json"), JSON.stringify(roomRecords), { mode: 0o600 });

  const gc = (globalThis as { gc?: () => void }).gc;
  gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  const at = performance.now();
  let store = new Store(selection);
  const loadMs = performance.now() - at;
  gc?.();
  const heapMb = (process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024;
  flushLaterSaves();
  let rows: Result["rows"];
  let timed = () => 0, longestSlice = 0;
  if (dual) {
    // The rows' first start (the backfill, from the file as read at load), a later start that trusts them, and one whose
    // file changed behind them: each one synchronous step after the server listens.
    // The start runs in slices after listening; here they run back to back, so this is their total.
    timed = () => { const at = performance.now(); activeThreadRows()!.startNow(SLICE_MS); return round(performance.now() - at); };
    const rowsStartMs = timed();
    const registry = activeThreadRows()!;
    if (registry.health().state !== "ready") throw new Error(`rows did not start: ${JSON.stringify(registry.health())}`);
    const wal = () => { try { return statSync(join(dataDir, "registry.db-wal")).size; } catch { return 0; } };
    // The rows' own log grows by what each operation commits (no checkpoint runs inside a synchronous measure); a
    // truncating checkpoint now starts the measures from an empty log.
    registry.rows.database!.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const walStart = wal();
    let walGrowth = 0, lastWal = walStart;
    rowsProbe = () => { const now = wal(); if (now >= lastWal) walGrowth += now - lastWal; lastWal = now; return { wal: walGrowth, commits: registry.health().commits ?? 0 }; };
    rowsFlush = () => registry.flushRows();
    longestSlice = registry.health().longestSliceMs ?? 0;
    rows = { rowsStartMs, rowsTrustedMs: 0, rowsRebuildMs: 0, dbKb: 0, walKbAtEnd: 0, checkpoints: 0, rows: registry.health().rows ?? 0, verifyPassMs: 0, verifyRows: 0, longestSliceMs: 0 };
  }

  const samples = askedSamples ?? (bots * threadsPerBot >= 20_000 ? 20 : 40);
  const pick = (i: number) => {
    const owner = store.bots[(i * 7919) % store.bots.length]!;
    const tasks = owner.tasks!;
    return { botId: owner.id, threadId: tasks[(i * 104_729) % tasks.length]!.threadId };
  };
  for (let i = 0; i < 3; i++) store.renameTask(pick(i).botId, pick(i).threadId, `Warm-up ${i}`);
  // What the registry keeps once it has written (the texts of the last save), beside the records themselves.
  gc?.();
  const heapAfterSaveMb = (process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024;
  const serialize = measure(samples, () => { JSON.stringify(store.bots); });
  // Each call changes all four values whatever the thread held before (the batched and unbatched passes pick the same
  // threads), so each saves four times unbatched: the other engine, a new session, new hand-off, a later ask.
  let turns = 0;
  const turn = (i: number, tag: string) => {
    const { botId, threadId } = pick(i);
    turns++;
    store.markTaskDispatched(botId, threadId, store.taskByThread(botId, threadId)?.lastInstanceId === "claude" ? "codex" : "claude");
    store.setResumeCursor(botId, "claude", `${tag}-${i}`, threadId);
    store.setHandedMessages(botId, threadId, "claude", { session: `${tag}-${i}`, ids: [String(i)] } as never);
    store.setTaskAskedAt(botId, threadId, now + 1_000_000 + turns);
  };
  const ops: Record<string, OpResult> = {};
  // A durable change: the thread's title, saved at once with fsync.
  ops.rename = measure(samples, (i) => { const { botId, threadId } = pick(i); store.renameTask(botId, threadId, `Renamed ${i}`); });
  // Bookkeeping a turn leaves: the engine session id. Outside a batched pass it saves at once too.
  ops.bookkeeping = measure(samples, (i) => { const { botId, threadId } = pick(i); store.setResumeCursor(botId, "claude", `cursor-${i}`, threadId); });
  // One turn's bookkeeping as the server batches it (one pass, one write), and the same four saves unbatched.
  ops.turnBatched = measure(samples, (i) => batchSaves(() => turn(i, "batched")));
  ops.turnUnbatched = measure(samples, (i) => turn(i, "unbatched"));
  // A thread's usage: a "later" save, flushed inside the timing.
  ops.usageLater = measure(samples, (i) => { const { botId, threadId } = pick(i); store.addTaskUsage(botId, threadId, { input: 10, output: 5, costUsd: 0.01 }); }, () => flushLaterSaves());
  // Creating and deleting a thread: their rollback snapshot used to copy every thread of the bot.
  const created: { botId: string; threadId: string }[] = [];
  ops.create = measure(samples, (i) => { const { botId } = pick(i); created.push({ botId, threadId: store.createTask(botId, `New ${i}`, false)!.threadId }); });
  ops.delete = measure(samples, (i) => { store.deleteTask(created[i]!.botId, created[i]!.threadId); });
  ops.roomChange = measure(Math.min(samples, 20), (i) => {
    const group = store.groups[i % store.groups.length]!;
    store.patchGroupTask(group.id, group.tasks![i % group.tasks!.length]!.threadId, { title: `Room renamed ${i}` });
  });
  gc?.();
  const heapEndMb = round((process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024);
  if (rows) {
    const registry = activeThreadRows()!;
    const verify = registry.verifier.runPass();
    rows.verifyPassMs = verify.passMs;
    rows.verifyRows = verify.rowsCompared;
    if (verify.mismatches || verify.missing || verify.extra) throw new Error(`the verifier found differences after the bench: ${JSON.stringify(verify)}`);
    rows.walKbAtEnd = Math.round((() => { try { return statSync(join(dataDir, "registry.db-wal")).size; } catch { return 0; } })() / 1024);
    registry.rows.checkpoint(true);
    rows.checkpoints = registry.health().checkpoints ?? 0;
    rows.dbKb = Math.round(statSync(join(dataDir, "registry.db")).size / 1024);
    // A later start that trusts the rows, and one whose file changed behind them, after everything else is measured
    // (each opens another Store on the same folder).
    flushLaterSaves();
    store = new Store(selection);
    rows.rowsTrustedMs = timed();
    longestSlice = Math.max(longestSlice, activeThreadRows()!.health().longestSliceMs ?? 0);
    const text = readFileSync(join(dataDir, "bots.json"), "utf8");
    writeFileSync(join(dataDir, "bots.json"), text.replace("Thread 0 of bot 0", "Thread 0 of bot 0, edited"), { mode: 0o600 });
    store = new Store(selection);
    rows.rowsRebuildMs = timed();
    if (activeThreadRows()!.health().state !== "ready") throw new Error("rows did not start again");
    // The longest slice of the starts (each a separate registry), and of the verifier's pass.
    rows.longestSliceMs = Math.max(longestSlice, activeThreadRows()!.health().longestSliceMs ?? 0, verify.longestStepMs);
  }
  return {
    bots, threadsPerBot, rooms, threadsPerRoom,
    botsJsonKb: Math.round(statSync(join(dataDir, "bots.json")).size / 1024),
    groupsJsonKb: Math.round(statSync(join(dataDir, "groups.json")).size / 1024),
    loadMs: round(loadMs), heapMb: round(heapMb), heapAfterSaveMb: round(heapAfterSaveMb),
    serializeP50Ms: serialize.p50Ms,
    heapEndMb,
    ...(rows ? { rows } : {}),
    ops,
  };
}

type Baseline = { file: string; results: Result[] };

function gateFailures(results: Result[], { file: baseFile, results: baseResults }: Baseline): string[] {
  const base = { results: baseResults };
  const failures: string[] = [];
  for (const result of results) {
    const before = base.results.find((r) => r.bots === result.bots && r.threadsPerBot === result.threadsPerBot);
    if (!before) { failures.push(`${result.bots}x${result.threadsPerBot}: not in ${baseFile}`); continue; }
    for (const [name, op] of Object.entries(result.ops)) {
      const was = before.ops[name];
      if (!was) continue;
      const cell = `${result.bots}x${result.threadsPerBot} ${name}`;
      if (op.kbPerOp > was.kbPerOp * 1.01 + 0.01) failures.push(`${cell}: ${op.kbPerOp} KB written per op, was ${was.kbPerOp}`);
      if (op.fsyncsPerOp > was.fsyncsPerOp) failures.push(`${cell}: ${op.fsyncsPerOp} fsyncs per op, was ${was.fsyncsPerOp}`);
      if (op.cpuP50Ms > was.cpuP50Ms * CPU_SLACK.ratio + CPU_SLACK.ms) failures.push(`${cell}: ${op.cpuP50Ms} ms CPU per op (median), was ${was.cpuP50Ms}`);
    }
  }
  return failures;
}

function parent(cells: string[], options: { samples?: number; save?: string; gate?: string; layout: string }) {
  for (const cell of cells) if (!CELL.test(cell)) throw new Error(`not a cell: ${cell} (want BOTSxTHREADS, e.g. 34x200)`);
  if (!LAYOUTS.includes(options.layout)) throw new Error(`layout ${options.layout} does not exist; only ${LAYOUTS.join(", ")} (the flipped rows layout comes with stage (d) of docs/design/threads-in-sqlite.md)`);
  const cpu = cpus()[0]?.model ?? "unknown";
  // The baseline is read before anything runs or is saved: a missing one fails at once, and --save naming the same file
  // cannot replace it before the comparison.
  const baseline: Baseline | undefined = options.gate === undefined ? undefined
    : { file: options.gate, results: (JSON.parse(readFileSync(options.gate, "utf8")) as { results: Result[] }).results };
  const header = { benchmark: "registry-save", layout: options.layout, node: process.version, platform: platform(), arch: arch(), cpu,
    memoryGb: Math.round(totalmem() / 1024 ** 3),
    scope: "Real Store, synthetic bots and threads (about 1 KB each) cloned from records the Store wrote; one room per ten bots. Not a full turn." };
  console.log(JSON.stringify(header));
  const results: Result[] = [];
  for (const cell of cells) {
    const home = mkdtempSync(join(tmpdir(), "omb-registry-bench-home-"));
    const data = mkdtempSync(join(tmpdir(), "omb-registry-bench-data-"));
    try {
      const args = ["--experimental-strip-types", "--no-warnings", "--expose-gc", fileURLToPath(import.meta.url), "--cell", cell, ...(options.samples ? ["--samples", String(options.samples)] : [])];
      const run = spawnSync(process.execPath, args, {
        env: { ...process.env, HOME: home, USERPROFILE: home, OMB_DATA_DIR: data, OMB_BENCH: "1", OMB_DISABLE_ANNOUNCEMENTS: "1", OMB_DISABLE_MODEL_MANIFEST_FETCH: "1", OMB_THREAD_ROWS: options.layout === "dual" ? "shadow" : "off" },
        encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
      });
      const line = run.stdout.split("\n").find((text) => text.startsWith("{\"bots\""));
      if (run.status !== 0 || !line) throw new Error(`cell ${cell} failed (${run.status}):\n${run.stderr}`);
      console.log(line);
      results.push(JSON.parse(line));
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(data, { recursive: true, force: true });
    }
  }
  const ms = (op: OpResult) => `${op.p50Ms} / ${op.p95Ms} / ${op.maxMs} ms, CPU ${op.cpuP50Ms} ms, ${op.kbPerOp} KB, ${op.fsyncsPerOp} fsync${op.walKbPerOp !== undefined ? `, WAL ${op.walKbPerOp} KB, ${op.commitsPerOp} commit` : ""}`;
  console.log("\n| bots × threads | bots.json | load | heap after load | heap after a save | serialize p50 |");
  console.log("|---|---|---|---|---|---|");
  for (const r of results) console.log(`| ${r.bots} × ${r.threadsPerBot} | ${r.botsJsonKb} KB | ${r.loadMs} ms | ${r.heapMb} MB | ${r.heapAfterSaveMb} MB | ${r.serializeP50Ms} ms |`);
  if (results.some((r) => r.rows)) {
    console.log("\n| bots × threads | rows | first start (backfill) | trusted start | rebuild start | longest slice | registry.db | WAL at end | checkpoints | verifier pass | heap at end |\n|---|---|---|---|---|---|---|---|---|---|---|");
    for (const r of results) if (r.rows) console.log(`| ${r.bots} × ${r.threadsPerBot} | ${r.rows.rows} | ${r.rows.rowsStartMs} ms | ${r.rows.rowsTrustedMs} ms | ${r.rows.rowsRebuildMs} ms | ${r.rows.longestSliceMs} ms | ${r.rows.dbKb} KB | ${r.rows.walKbAtEnd} KB | ${r.rows.checkpoints} | ${r.rows.verifyPassMs} ms CPU over ${r.rows.verifyRows} rows | ${r.heapEndMb} MB |`);
  }
  const names = Object.keys(results[0]?.ops ?? {});
  console.log(`\nPer operation: wall p50 / p95 / max, median CPU, bytes written and fsyncs per operation.\n\n| bots × threads | ${names.join(" | ")} |`);
  console.log(`|---|${names.map(() => "---").join("|")}|`);
  for (const r of results) console.log(`| ${r.bots} × ${r.threadsPerBot} | ${names.map((name) => ms(r.ops[name]!)).join(" | ")} |`);
  if (options.save) writeFileSync(options.save, `${JSON.stringify({ ...header, results }, null, 1)}\n`);
  if (baseline) {
    const failures = gateFailures(results, baseline);
    for (const failure of failures) console.error(`gate: ${failure}`);
    if (failures.length) process.exit(1);
    console.log(`\ngate: every operation within ${options.gate} (bytes and fsyncs per op no more, median CPU per op at most ${CPU_SLACK.ratio}x + ${CPU_SLACK.ms} ms)`);
  }
}

/** An option's value; undefined when the option is absent, and an error when it is given without one. */
const flag = (name: string) => {
  const at = process.argv.indexOf(name);
  if (at === -1) return undefined;
  const value = process.argv[at + 1];
  if (value === undefined || value.startsWith("-")) throw new Error(`${name} needs a value`);
  return value;
};
const samplesFlag = flag("--samples");
const samples = samplesFlag === undefined ? undefined : Number(samplesFlag);
if (samples !== undefined && !(Number.isSafeInteger(samples) && samples > 0)) throw new Error("--samples needs a positive whole number");
/** Each cell's ops as the median over rounds of their median CPU (bytes and fsyncs are the same every round). */
function medianResults(files: string[]): Result[] {
  const rounds = files.map((file) => (JSON.parse(readFileSync(file, "utf8")) as { results: Result[] }).results);
  return rounds[0]!.map((first) => {
    const same = rounds.map((round) => round.find((r) => r.bots === first.bots && r.threadsPerBot === first.threadsPerBot)!);
    const ops: Record<string, OpResult> = {};
    for (const name of Object.keys(first.ops)) {
      const cpu = same.map((r) => r.ops[name]!.cpuP50Ms).sort((a, b) => a - b);
      ops[name] = { ...first.ops[name]!, cpuP50Ms: cpu[Math.floor(cpu.length / 2)]! };
    }
    return { ...first, ops };
  });
}

const medianGate = process.argv.indexOf("--median-gate");
if (medianGate !== -1) {
  const [baseFiles, newFiles] = [process.argv[medianGate + 1], process.argv[medianGate + 2]].map((list) => (list ?? "").split(",").filter(Boolean));
  if (!baseFiles?.length || !newFiles?.length) throw new Error("--median-gate needs two comma-separated lists of saved results");
  const base = medianResults(baseFiles), now = medianResults(newFiles);
  for (const r of now) for (const [name, op] of Object.entries(r.ops)) {
    const was = base.find((b) => b.bots === r.bots && b.threadsPerBot === r.threadsPerBot)?.ops[name];
    if (was) console.log(`${r.bots}x${r.threadsPerBot} ${name}: CPU ${op.cpuP50Ms} ms against ${was.cpuP50Ms} (gate ${round(was.cpuP50Ms * CPU_SLACK.ratio + CPU_SLACK.ms)}), ${op.kbPerOp} KB against ${was.kbPerOp}, ${op.fsyncsPerOp} fsync against ${was.fsyncsPerOp}`);
  }
  const failures = gateFailures(now, { file: `the medians of ${baseFiles.join(", ")}`, results: base });
  for (const failure of failures) console.error(`gate: ${failure}`);
  console.log(failures.length ? `gate: ${failures.length} over` : "gate: every operation within the medians' gate");
  process.exit(failures.length ? 1 : 0);
}

const cellFlag = flag("--cell");
if (cellFlag !== undefined) {
  const [, bots, threads] = CELL.exec(cellFlag) ?? [];
  if (!bots || !threads || !process.env.OMB_DATA_DIR) throw new Error("--cell needs BOTSxTHREADS and OMB_DATA_DIR");
  console.log(JSON.stringify(await runCell(Number(bots), Number(threads), samples)));
} else {
  const valued = new Set(["--samples", "--save", "--gate", "--layout"]);
  const asked = process.argv.slice(2).filter((arg, index, all) => !arg.startsWith("-") && !valued.has(all[index - 1] ?? ""));
  parent(asked.length ? asked : DEFAULT_CELLS, { samples, save: flag("--save"), gate: flag("--gate"), layout: flag("--layout") ?? "json" });
}
