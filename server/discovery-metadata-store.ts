/** Bounded, fail-closed metadata store. No live/user data or provider history is reclaimed.
 * All writers share an exclusive directory lock. Exhaustion retains active/inflight
 * snapshots and bindings and refuses admission; offline reclamation requires a new namespace.
 * A crashed writer's lock is deliberately not stolen. */
import { constants, mkdirSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, openSync, closeSync, fstatSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, basename, parse } from "node:path";
import { randomUUID } from "node:crypto";
export const METADATA_LIMITS = { bytes: 64 * 1024 * 1024, files: 2048, sessions: 64, generationsPerSession: 32, fileBytes: 4 * 1024 * 1024 } as const;
const SESSION = /^[a-f0-9]{64}$/;
function rootOf(path: string): string {
  let dir = dirname(resolve(path));
  while (dir !== parse(dir).root) {
    if (SESSION.test(basename(dir))) return dirname(dir);
    dir = dirname(dir);
  }
  throw new Error("Metadata path is outside an owned session");
}
function safeDirs(path: string): void {
  const abs = resolve(path); let cursor = parse(abs).root;
  for (const part of abs.slice(cursor.length).split('/').filter(Boolean)) {
    cursor = join(cursor, part);
    try { mkdirSync(cursor, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    if (!lstatSync(cursor).isDirectory() || lstatSync(cursor).isSymbolicLink()) throw new Error("Unsafe metadata directory");
  }
}
export function withMetadataLock<T>(path: string, fn: () => T): T {
  const root = rootOf(path); safeDirs(root);
  const lock = join(root, '.writer-lock'); let held = false;
  for (let i = 0; i < 50; i++) {
    try { mkdirSync(lock, { mode: 0o700 }); held = true; break; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
  }
  if (!held) throw new Error("Discovery metadata writer busy; retry at a new boundary");
  try { return fn(); } finally { rmSync(lock, { recursive: true }); }
}
export function writeMetadataUnlocked(path: string, value: unknown): void {
  const root = rootOf(path); const text = JSON.stringify(value); const bytes = Buffer.byteLength(text);
  if (bytes > METADATA_LIMITS.fileBytes) throw new Error("Discovery metadata exceeds its bound");
  let used = 0, files = 0, old = 0, generations = 0, sessions = 0; let existingSession = false;
  for (const session of readdirSync(root)) {
    if (session === '.writer-lock') continue;
    if (!SESSION.test(session)) continue; // Never inspect or reclaim unrelated entries.
    const dir = join(root, session); const stat = lstatSync(dir);
    sessions++; if (dir === dirname(resolve(path))) existingSession = true;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe metadata session");
    for (const name of readdirSync(dir)) {
      if (!/^[a-f0-9]{64}(?:\.(?:manifest|selection|catalog))?\.json$|^native-session\.json$/.test(name)) throw new Error("Unknown discovery metadata file");
      const file = join(dir, name); const st = lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new Error("Unsafe discovery metadata file");
      used += st.size; files++;
      if (file === resolve(path)) old = st.size;
      if (dir === dirname(resolve(path)) && name.endsWith('.catalog.json')) generations++;
    }
  }
  // Each immutable catalog snapshot is a generation admission. Retaining everything avoids
  // deleting a catalog that a delayed server, active lease or resumed session still needs.
  if (used + bytes > METADATA_LIMITS.bytes || files + 1 > METADATA_LIMITS.files
    || (!existingSession && sessions >= METADATA_LIMITS.sessions)
    || (!old && path.endsWith('.catalog.json') && generations >= METADATA_LIMITS.generationsPerSession)) {
    throw new Error("Discovery metadata quota exhausted; active manifests retained; use reviewed offline namespace rotation");
  }
  safeDirs(dirname(path));
  const stage = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    const fd = openSync(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, text); } finally { closeSync(fd); }
    renameSync(stage, path);
  } finally { rmSync(stage, { force: true }); }
}
export function writeMetadata(path: string, value: unknown): void { withMetadataLock(path, () => writeMetadataUnlocked(path, value)); }
export function readMetadata<T>(path: string): T | undefined {
  try {
    let parent = dirname(resolve(path));
    while (parent !== parse(parent).root) {
      if (lstatSync(parent).isSymbolicLink()) throw new Error("Unsafe metadata parent");
      parent = dirname(parent);
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > METADATA_LIMITS.fileBytes) throw new Error("Unsafe metadata");
      return JSON.parse(readFileSync(fd, 'utf8')) as T;
    } finally { closeSync(fd); }
  } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw new Error("Corrupt or unsafe discovery metadata"); }
}
