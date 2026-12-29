// Loaded with --import into a fixture server that scripts/bench-desktop.ts starts, never into the app: it counts
// timer callbacks, child processes, file writes and database statements, and on SIGUSR2 writes the running totals, CPU and memory to $OMB_BENCH_TALLY.
import childProcess from "node:child_process";
import fs from "node:fs";
import module from "node:module";
import { basename, dirname } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import timers from "node:timers";
import { pathToFileURL } from "node:url";

const out = process.env.OMB_BENCH_TALLY;
delete process.env.OMB_BENCH_TALLY;

const fired = new Map();
const intervals = new Map();
const writes = new Map();
const fdPaths = new Map();
let fsyncs = 0;
let renames = 0;
let statements = 0;
let spawns = 0;

const fileKey = (path) => {
  const name = basename(String(path))
    .replace(/\.\d+\.[0-9a-f-]{36}\.tmp$/, "")
    .replace(/\.tmp$/, "")
    .replace(/^[0-9a-f-]{36}(?=\.)/, "<id>")
    .replace(/^[0-9a-f]{8,}(?=\.)/, "<id>");
  const folder = basename(dirname(String(path)));
  return name.startsWith("<id>") ? `${folder}/${name}` : name;
};
const CHECKOUT = dirname(dirname(import.meta.dirname));
const CHECKOUT_ADDRESS = `${pathToFileURL(CHECKOUT).href}/`;
const LARGEST_SETTINGS_FILE = 65_536;
/** The bytes that were written, without the checkout's own path: two checkouts in different folders must count the same. */
const byteLength = (data) => {
  const bytes = typeof data === "string" ? Buffer.byteLength(data) : data?.byteLength ?? 0;
  if (bytes > LARGEST_SETTINGS_FILE) return bytes;
  const text = typeof data === "string" ? data : data?.buffer ? Buffer.from(data.buffer, data.byteOffset, bytes).toString() : "";
  return bytes - (text.split(CHECKOUT).length - 1) * Buffer.byteLength(CHECKOUT);
};
const tallyWrite = (target, data) => {
  const path = typeof target === "number" ? fdPaths.get(target) : target;
  if (path === undefined) return;
  const key = fileKey(path);
  const entry = writes.get(key) ?? { bytes: 0, calls: 0 };
  entry.bytes += byteLength(data);
  entry.calls += 1;
  writes.set(key, entry);
};

const countFire = (key) => fired.set(key, (fired.get(key) ?? 0) + 1);
const siteOf = () => {
  const line = new Error().stack?.split("\n").slice(3).find((frame) => !frame.includes("bench-server-tally") && !frame.includes("node:internal"));
  return line?.trim().replace(/^at /, "").replace(/^.*\((.*)\)$/, "$1").replace(CHECKOUT_ADDRESS, "") ?? "?";
};
const wrapTimer = (original, kind) => function (callback, delay, ...args) {
  if (typeof callback !== "function") return original.call(this, callback, delay, ...args);
  const ms = Math.round(Number(delay) || 0);
  const key = kind === "interval" ? `interval:${ms}:${siteOf()}` : ms < 1000 ? `timeout:${ms}` : `timeout:${Math.round(ms / 1000)}s:${siteOf()}`;
  if (kind === "interval") intervals.set(key, (intervals.get(key) ?? 0) + 1);
  return original.call(this, function (...inner) { countFire(key); return callback.apply(this, inner); }, delay, ...args);
};
globalThis.setTimeout = timers.setTimeout = wrapTimer(timers.setTimeout, "timeout");
globalThis.setInterval = timers.setInterval = wrapTimer(timers.setInterval, "interval");

// appendFileSync and appendFile go through fs.writeFileSync and fs.writeFile, so they are counted there.
const { openSync, closeSync, writeFileSync, writeSync, fsyncSync, renameSync } = fs;
fs.openSync = function (path, ...rest) { const fd = openSync.call(this, path, ...rest); fdPaths.set(fd, String(path)); return fd; };
fs.closeSync = function (fd) { fdPaths.delete(fd); return closeSync.call(this, fd); };
// For data that is not a string, Node's writeFileSync calls fs.writeSync itself.
let insideWriteFile = false;
fs.writeFileSync = function (target, data, ...rest) {
  tallyWrite(target, data);
  insideWriteFile = true;
  try { return writeFileSync.call(this, target, data, ...rest); } finally { insideWriteFile = false; }
};
fs.writeSync = function (fd, data, ...rest) { if (!insideWriteFile) tallyWrite(fd, data); return writeSync.call(this, fd, data, ...rest); };
fs.fsyncSync = function (fd) { fsyncs += 1; return fsyncSync.call(this, fd); };
fs.renameSync = function (...args) { renames += 1; return renameSync.apply(this, args); };
// SQLite writes past node:fs. Rows are changed with run(), and transactions begin and end with exec().
for (const [owner, method] of [[StatementSync.prototype, "run"], [DatabaseSync.prototype, "exec"]]) {
  const original = owner[method];
  owner[method] = function (...args) { statements += 1; return original.apply(this, args); };
}
const { writeFile, appendFile } = fs.promises;
fs.promises.writeFile = function (target, data, ...rest) { if (typeof target !== "object") tallyWrite(target, data); return writeFile.call(this, target, data, ...rest); };
fs.promises.appendFile = function (target, data, ...rest) { if (typeof target !== "object") tallyWrite(target, data); return appendFile.call(this, target, data, ...rest); };
const callbackWriteFile = fs.writeFile;
fs.writeFile = function (target, data, ...rest) { if (typeof target !== "object") tallyWrite(target, data); return callbackWriteFile.call(this, target, data, ...rest); };
const handle = await fs.promises.open(process.platform === "win32" ? "NUL" : "/dev/null", "r");
const FileHandle = Object.getPrototypeOf(handle);
await handle.close();
const { open } = fs.promises;
const handlePaths = new WeakMap();
fs.promises.open = async function (path, ...rest) { const opened = await open.call(this, path, ...rest); handlePaths.set(opened, String(path)); return opened; };
for (const method of ["write", "writeFile", "appendFile"]) {
  const original = FileHandle[method];
  FileHandle[method] = function (data, ...rest) { const path = handlePaths.get(this); if (path) tallyWrite(path, data); return original.call(this, data, ...rest); };
}
// Processes that started (a CLI that is not installed has no pid), by program and first argument. exec goes through
// execFile, so it is not counted twice.
const spawned = new Map();
const countSpawn = (file, args, started) => {
  if (!started?.pid) return;
  const first = Array.isArray(args) ? args.find((arg) => typeof arg === "string") : undefined;
  const key = `${basename(String(file)).split(" ")[0]}${first ? ` ${basename(first).slice(0, 40)}` : ""}`;
  spawned.set(key, (spawned.get(key) ?? 0) + 1);
};
for (const method of ["spawn", "spawnSync", "execFile", "fork"]) {
  const original = childProcess[method];
  childProcess[method] = function (file, args, ...rest) { const started = original.call(this, file, args, ...rest); countSpawn(file, args, started); return started; };
}
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
  const original = childProcess[name];
  childProcess[name] = function (...args) { spawns += 1; return original.apply(this, args); };
}
module.syncBuiltinESMExports();

if (out) {
  process.on("SIGUSR2", () => {
    writeFileSync(out, JSON.stringify({
      cpu: process.cpuUsage(),
      memory: process.memoryUsage(),
      uptimeMs: Math.round(process.uptime() * 1000),
      fired: Object.fromEntries(fired),
      intervals: Object.fromEntries(intervals),
      writes: Object.fromEntries(writes),
      fsyncs,
      renames,
      statements,
      spawned: Object.fromEntries(spawned),
      spawns,
    }));
  });
}
