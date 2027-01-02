import { createHash, scrypt } from "node:crypto";
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync,
  mkdirSync, openSync, readFileSync, readSync, realpathSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeFileAtomic } from "./atomic.ts";
import { readRegistryFolder, type RegistryPart } from "./registry-folder.ts";
import {
  backupScopeExcluded, checkpointHistoryPath, legacyVmAppProfilePath, dataRelativePaths, excludedWorkspaceAuthPath, legacyMailboxCredentialPath,
  linkStateFile, LINK_STATE_FILES, setAsideRegistryCopy, threadRowsFile,
  type FollowedTopLevelLink,
} from "./workspace-backup-policy.ts";
import { LIVE_DATABASE_SIDECARS } from "./workspace-backup-databases.ts";

export const MAX_WORKSPACE_BACKUP_BYTES = 50 * 1024 ** 3; // one AES-256-GCM stream (~64 GiB max per IV) encrypts a V1 archive or a single V2 chunk
export const MAX_WORKSPACE_BACKUP_FILES = 100_000;
export const MAX_V2_BACKUP_ENTRIES = 2_000_000;
export const MAX_WORKSPACE_BACKUP_UPLOAD_BYTES = MAX_WORKSPACE_BACKUP_BYTES + 2 * 1024 ** 3;
export const MAX_METADATA_BYTES = 16 * 1024 ** 2;
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const WAITS_FILE = "waits.json";
// O_NONBLOCK prevents a planted POSIX FIFO from blocking openSync indefinitely before fstatSync rejects it.
export const OPEN_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | (process.platform === "win32" ? 0 : constants.O_NONBLOCK);

export const EXCLUDED = new Set([ // exported so a test can add a name that a later release excludes
  ".backups", "tools", "browser", "agent-browser-profiles", "cache", ".cache", "tmp", ".tmp", "dist-native", "tunnel-runtime", "evidence", "checkpoints",
  ".openmausbot-server-child", "environment-id", "sessions.json", "tunnel-account.json",
  "team-computers.json", ...LINK_STATE_FILES,
  "team-slack-messages.json", "team-direct",
  "openmausbot-server.lease", "box-create-requests.lock", "messages.db-wal", "messages.db-shm",
  "workflows.sqlite-wal", "workflows.sqlite-shm", "workflows.sqlite-journal",
  "runtime.db-wal", "runtime.db-shm", "registry.db", "registry.db-wal", "registry.db-shm", "registry.db-journal", "registry.generation", "registry-history.json", "bots.before-rows.json", "groups.before-rows.json", "registry-backups",
  "decider-log", "phone-notifications.json", "connected-accounts.json",
  "cloud-owner.json", "cloud-limits.json",
  "sync",
  "claude-user-skills",
  "box",
  "engine-runs", "listen-url.json", "engine-launches.json", "prepared-threads.json", "mcp-lists",
  ".removing", "orphan-sweep.json", "idle-reclaim.json",
  "engine-homes",
  WAITS_FILE, "waits-events.json",
  "data-format.json",
  "doctor-backups", "doctor-state.json",
  "backup-stage",
]);

export const EXCLUSION_NOTES = [
  "Device pairing, server identity, live leases and runtime files (existing destination identities are preserved).",
  "Saved credentials, provider and MCP connections, managed provider login homes and browser login profiles are not transferred. Destination connections are preserved; reconnect on a new device.",
  "Downloaded tools and caches (they can be installed again), and recorded browser step screenshots (export them from a conversation to keep them).",
  "Installed dependency folders (node_modules, .pnpm-store, Python virtual environments), Python bytecode caches, nested .cache folders, browser profile folders, symbolic links inside conversation work folders, and links in bot folders to nothing or to outside this backup; reinstall or recreate them in the project.",
  "External project folders, CLI login homes, browser session homes, OS keychains, companion devices and other servers.",
  "VM/container disk layers and remote cloud data; durable files inside this workspace are included.",
  "Turn rewind history (checkpoints/) stays on the source computer. Restoring keeps any existing history on the destination and starts fresh if there is none.",
  "Waits bots set up: they end within a week, so ask the bot again after restoring.",
];

export const RESTORE_WARNING = "Restoring pauses routines, webhooks and calendar calls, ends every wait, and does not resume pending delegations, queued chat messages or queued runs. Definitions and historical receipts are retained; review before enabling them again.";

export function excluded(name: string): boolean {
  return EXCLUDED.has(name) || setAsideRegistryCopy(name) || excludedWorkspaceAuthPath(name) || name.startsWith("openmausbot-server.lease.") || name.startsWith("box-create-requests.lock.") || /^perm-[A-Za-z0-9_-]+\.sock$/.test(name);
}

export function forbiddenArchivePath(path: string): boolean {
  const folded = path.toLowerCase();
  return !legacyMailboxCredentialPath(folded) && !legacyVmAppProfilePath(path) && !threadRowsFile(folded) && !linkStateFile(folded) && !checkpointHistoryPath(path) && (excluded(folded.split("/")[0]) || excludedWorkspaceAuthPath(folded) ||
    (path !== folded && ["config.json", "webhooks.json", "webhooks-events.json"].includes(folded)));
}

export function preserved(name: string): boolean {
  const folded = name.toLowerCase();
  return excluded(folded) && !LIVE_DATABASE_SIDECARS.has(folded) && folded !== WAITS_FILE && folded !== "waits-events.json" && !threadRowsFile(folded);
}

export function keptInPlace(name: string): boolean {
  return preserved(name) || name.toLowerCase() === "sessions.json.open";
}

export function folder(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("The backup directory must be a real directory, not a symbolic link.");
  chmodSync(path, 0o700);
}

/** Creates private 0o700 subdirectories under an already-verified root, skipping redundant syscalls for cached dirs. */
export function ensurePrivateDir(target: string, root: string, verified: Set<string>, maxCreatedDirs?: number): void {
  if (verified.has(target)) return;
  if (target === root) {
    folder(root);
    verified.add(root);
    return;
  }
  const parent = dirname(target);
  if (parent !== target && parent.length >= root.length) ensurePrivateDir(parent, root, verified, maxCreatedDirs);
  const created = verified.has(root) ? verified.size - 1 : verified.size;
  if (maxCreatedDirs !== undefined && created >= maxCreatedDirs) {
    throw new Error("Archive contents exceed the declared backup chunk budget.");
  }
  try {
    mkdirSync(target, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stat = lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("The backup directory must be a real directory, not a symbolic link.");
    if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) chmodSync(target, 0o700);
  }
  verified.add(target);
}

export function backupRoot(dataDir: string): string {
  const root = resolve(dataDir);
  if (root === parse(root).root) throw new Error("A filesystem root cannot be a workspace backup target.");
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("The workspace data directory must not be a symbolic link.");
  const path = join(root, ".backups");
  folder(path);
  return path;
}

export function jobPath(dataDir: string, id: string): string {
  if (!UUID_V4.test(id)) throw new Error("Invalid workspace backup identifier.");
  const path = join(backupRoot(dataDir), id);
  if (entryExists(path)) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe workspace backup job directory.");
  }
  return path;
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function entryExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

export function privateText(path: string, maxBytes = MAX_METADATA_BYTES): string {
  const fd = openSync(path, OPEN_READ_FLAGS);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error("Workspace backup metadata is too large or is not a regular file.");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

export const privateJson = (path: string, maxBytes = MAX_METADATA_BYTES): unknown => JSON.parse(privateText(path, maxBytes));

export function writeJson(path: string, value: unknown, maxBytes = MAX_METADATA_BYTES): void {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > maxBytes) throw new Error("Workspace backup metadata exceeds the size limit.");
  writeFileAtomic(path, text, { mode: 0o600 });
}

const HOME_FIELDS = new Set(["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "LOCALAPPDATA"]);

export function assertLocalAuthOutsideSnapshot(dataDir: string, followed: readonly FollowedTopLevelLink[] = [], coreOnly = false): void {
  const configPath = join(dataDir, "config.json");
  const config = existsSync(configPath) ? privateJson(configPath) : {};
  const instances = record(config) && record(config.instances) ? config.instances : {};
  const fields = ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "KIMI_CODE_HOME", "HERMES_HOME", "FACTORY_HOME_OVERRIDE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "LOCALAPPDATA"];
  const check = (value: unknown, field: string, home: string) => {
    if (typeof value !== "string" || !value.trim()) return;
    const text = value.trim();
    const expanded = text.startsWith("~/") || text.startsWith("~\\") ? join(home, text.slice(2)) : text;
    const resolved = resolve(expanded);
    const exists = entryExists(resolved);
    const carried = (found: string, path = found.replaceAll("\\", "/")) => !path || !(excluded(path.split("/")[0]) || excludedWorkspaceAuthPath(path) || backupScopeExcluded(path, coreOnly));
    if (dataRelativePaths(exists ? realpathSync(dataDir) : resolve(dataDir), followed, exists ? realpathSync(resolved) : resolved, !HOME_FIELDS.has(field)).some((found) => carried(found))) {
      throw new Error(`Provider authentication storage (${field}) is inside backed-up workspace files. Move that login storage into the excluded providers folder or outside this workspace before backing up or restoring.`);
    }
  };
  const environments = [process.env, ...Object.values(instances).filter(record).map((instance) => ({ ...process.env, ...(record(instance.environment) ? instance.environment : {}) }))];
  for (const environment of environments) {
    const home = String(environment.HOME || environment.USERPROFILE || homedir());
    for (const field of fields) check(environment[field], field, home);
  }
  for (const instance of Object.values(instances)) {
    if (!record(instance) || instance.driver !== "claudeAgent" || !record(instance.config)) continue;
    const environment = { ...process.env, ...(record(instance.environment) ? instance.environment : {}) };
    check(instance.config.configDir, "config.configDir", String(environment.HOME || environment.USERPROFILE || homedir()));
  }
}

// Bound concurrent scrypt calls (128 MiB each) so parallel requests cannot exhaust server memory.
const MAX_CONCURRENT_SCRYPT = 2;
let activeScrypt = 0;
const scryptQueue: Array<() => void> = [];

function runScryptSlot<T>(work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolveSlot, rejectSlot) => {
    const start = () => {
      activeScrypt++;
      work().then(resolveSlot, rejectSlot).finally(() => {
        activeScrypt--;
        scryptQueue.shift()?.();
      });
    };
    if (activeScrypt < MAX_CONCURRENT_SCRYPT) start();
    else scryptQueue.push(start);
  });
}

export function passwordKey(password: string, salt: Buffer): Promise<Buffer> {
  if (typeof password !== "string" || password.length < 12 || Buffer.byteLength(password) > 1024) {
    throw new Error("Use a backup password of at least 12 characters (at most 1024 bytes).");
  }
  return runScryptSlot(() => new Promise((resolveKey, reject) => {
    scrypt(password, salt, 32, { N: 131_072, r: 8, p: 1, maxmem: 256 * 1024 ** 2 }, (error, key) => {
      if (error) reject(error); else resolveKey(key);
    });
  }));
}

export function copyRegular(source: string, destination: string, scratch?: Buffer): { size: number; mode: number; sha256: string } {
  const input = openSync(source, OPEN_READ_FLAGS);
  let output: number | undefined;
  try {
    const before = fstatSync(input);
    if (!before.isFile() || before.size > MAX_WORKSPACE_BACKUP_BYTES) throw new Error("A workspace file is not regular or exceeds the 50 GB backup limit.");
    const mode = before.mode & 0o100 ? 0o700 : 0o600;
    output = openSync(destination, "wx", mode);
    const chunk = scratch ?? Buffer.allocUnsafe(Math.max(1, Math.min(before.size, 256 * 1024)));
    const hash = createHash("sha256");
    let size = 0;
    for (;;) {
      const count = readSync(input, chunk, 0, chunk.length, null);
      if (!count) break;
      size += count;
      if (size > before.size) throw new Error("A workspace file changed during backup. Stop its writer and retry.");
      hash.update(chunk.subarray(0, count));
      let offset = 0;
      while (offset < count) offset += writeSync(output, chunk, offset, count - offset);
    }
    const after = fstatSync(input);
    const current = lstatSync(source);
    if (size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
      current.ino !== before.ino || current.dev !== before.dev || current.isSymbolicLink()) {
      throw new Error("A workspace file changed during backup. Stop its writer and retry.");
    }
    return { size, mode, sha256: hash.digest("hex") };
  } finally {
    closeSync(input);
    if (output !== undefined) closeSync(output);
  }
}

/** Forces each file to disk, for many files written just before. On APFS (macOS 26) forcing a file right after creating it
 * takes about 4 ms every time; of files created together only the first one does. */
export function syncFiles(paths: readonly string[]): void {
  for (const path of paths) {
    const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}

export function hashFile(path: string, scratch?: Buffer): string {
  const fd = openSync(path, OPEN_READ_FLAGS);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("The workspace archive contains an unsafe file.");
    const hash = createHash("sha256");
    const chunk = scratch ?? Buffer.allocUnsafe(Math.max(1, Math.min(stat.size, 256 * 1024)));
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (!count) return hash.digest("hex");
      hash.update(chunk.subarray(0, count));
    }
  } finally { closeSync(fd); }
}

export function countRoster(dataDir: string, part: RegistryPart): number {
  const registry = readRegistryFolder(dataDir, { read: privateText }); if (!existsSync(registry.file(part))) return 0;
  const value = registry.records(part);
  if (!Array.isArray(value)) throw new Error("A workspace roster is not a valid JSON array.");
  const ids = new Set<string>();
  for (const item of value) {
    if (!record(item) || typeof item.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(item.id) || ids.has(item.id)) throw new Error("A workspace roster contains an invalid or duplicate identifier.");
    ids.add(item.id);
    if (item.threadId !== undefined && (typeof item.threadId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(item.threadId))) throw new Error("A workspace roster contains an invalid thread identifier.");
    if (item.tasks !== undefined && (!Array.isArray(item.tasks) || !item.tasks.every((task) => record(task) && typeof task.threadId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(task.threadId)))) throw new Error("A workspace roster contains invalid task records.");
  }
  return value.length;
}

export function databaseCounts(path: string): { threads: number; messages: number } {
  if (!existsSync(path)) return { threads: 0, messages: 0 };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const check = db.prepare("PRAGMA quick_check").all();
    if (check.length !== 1 || Object.values(check[0])[0] !== "ok") throw new Error("The message database failed its integrity check.");
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('messages', 'thread_state')").all();
    if (tables.length !== 2) throw new Error("The backup does not contain a supported message database.");
    const counts = db.prepare("SELECT COUNT(*) AS messages, COUNT(DISTINCT thread_id) AS threads FROM messages").get()!;
    return { threads: Number(counts.threads), messages: Number(counts.messages) };
  } finally { db.close(); }
}
