import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { keptConverted } from "./checkpoints-attributes.ts";
import {
  CHECKPOINTS_DIR, COMMIT_HASH, GitTimeoutError, KEPT_REFS, commitAll, disableFolder, excludedAt, gitAvailable, gitEnv, prepare, resumeYieldedCollections, runGit, serialize,
  serializeWorktree, usableFolder, yieldCollection,
} from "./checkpoints.ts";
import { MAX_FILES, MAX_PATH_BYTES } from "./digest.ts";
import { KEPT_FILES_MS, type DigestFiles } from "../shared/digest.ts";

export const KEEP_PER_FOLDER = 30;
export const KEEP_MS = KEPT_FILES_MS;
const KEEP_WAIT_MS = 3_000;
const FOLDER_FILE = "folder";
const PATHS_DIR = "kept-paths";
const UNNAMEABLE = /[\r\n\0]/;
function keptKey(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/** The paths a put-back changed, kept beside the version saved before it, so putting that version back touches only them. */
function recordedPaths(shadow: string, key: string): string[] | null {
  try {
    const paths: unknown = JSON.parse(readFileSync(join(shadow, PATHS_DIR, keptKey(key)), "utf8"));
    return Array.isArray(paths) && paths.every((path) => typeof path === "string") ? paths : null;
  } catch {
    return null;
  }
}
function recordPaths(shadow: string, key: string, paths: string[]): void {
  mkdirSync(join(shadow, PATHS_DIR), { recursive: true, mode: 0o700 });
  writeFileSync(join(shadow, PATHS_DIR, keptKey(key)), JSON.stringify(paths), { mode: 0o600 });
}
function forgetPaths(shadow: string, keys: string[]): void {
  for (const key of keys) rmSync(join(shadow, PATHS_DIR, key), { force: true });
}

type KeptVersion = { ref: string; at: number; key: string; hash: string };
async function keptVersions(cwd: string, env: NodeJS.ProcessEnv): Promise<KeptVersion[]> {
  const out = await runGit(["for-each-ref", "--format=%(refname) %(objectname)", KEPT_REFS], cwd, env);
  return out.split("\n").flatMap((line) => {
    const [ref, hash] = line.split(" ");
    const name = /^refs\/omb-keep\/(\d{13})-([0-9a-f]{16})$/.exec(ref ?? "");
    return name && hash && COMMIT_HASH.test(hash) ? [{ ref: ref!, at: Number(name[1]), key: name[2]!, hash }] : [];
  });
}

/** Must run inside the shadow's queue. */
async function keepInQueue(cwd: string, shadow: string, env: NodeJS.ProcessEnv, key: string, hash: string, at: number, signal?: AbortSignal, spare?: string): Promise<void> {
  const ref = `${KEPT_REFS}${at}-${keptKey(key)}`;
  await runGit(["update-ref", ref, hash], cwd, env, signal);
  const versions = (await keptVersions(cwd, env)).filter((version) => version.ref !== ref).sort((a, b) => b.at - a.at);
  const room = KEEP_PER_FOLDER - 1 - (versions.some((version) => version.ref === spare) ? 1 : 0);
  const mine = keptKey(key);
  const rest = versions.filter((version) => version.ref !== spare);
  const dropped = [
    ...rest.filter((version) => version.key === mine),
    ...rest.filter((version) => version.key !== mine).filter((version, index) => index >= room || at - version.at > KEEP_MS),
  ];
  if (dropped.length === 0) return;
  await runGit(["update-ref", "--stdin"], cwd, env, undefined, dropped.map((version) => `delete ${version.ref}\n`).join(""));
  forgetPaths(shadow, dropped.filter((version) => version.key !== mine).map((version) => version.key));
}

/** Whether a turn's file list can be put back whole: it lists at most MAX_FILES paths, each one the digest shows in full
 * and git can name, and no other turn worked in the same folder while it ran (`shared`), whose files are not its own. */
export function keepable(files: Pick<DigestFiles, "changed" | "added" | "deleted"> & { truncated?: number }, shared: boolean): boolean {
  const paths = [...files.changed, ...files.added, ...files.deleted];
  return !files.truncated && !shared && paths.length > 0 && paths.length <= MAX_FILES && paths.every((path) => !UNNAMEABLE.test(path) && Buffer.byteLength(path) <= MAX_PATH_BYTES);
}

/** Never throws. Keeps `hash` (a pre-turn snapshot) under `key` (the turn) past the turn's pin, so its files can be put
 * back later; queued ahead of the pin's release when called first, so the commit is never unreachable in between.
 * False when it is not kept within KEEP_WAIT_MS, so a slow shadow never holds up the end of the turn. */
export async function keep(botId: string, cwd: string, key: string, hash: string, now: () => number = Date.now, waitMs = KEEP_WAIT_MS): Promise<boolean> {
  if (!COMMIT_HASH.test(hash) || !(await gitAvailable())) return false;
  const folder = usableFolder(botId, cwd);
  if (folder === null || !existsSync(join(folder.shadow, ".git", "HEAD"))) return false;
  const { worktree, shadow } = folder;
  const kept = serialize(shadow, async () => {
    await keepInQueue(worktree, shadow, gitEnv(shadow, worktree), key, hash, now());
    forgetPaths(shadow, [keptKey(key)]);
    writeFileSync(join(shadow, FOLDER_FILE), worktree, { mode: 0o600 });
    dropConverting(shadow);
    return true;
  }).catch((e: unknown) => {
    console.warn(`checkpoint not kept for bot ${botId}: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([kept, new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** The bot's folder that keeps a version under `key` no older than KEEP_MS, and that version. Only a folder whose shadow
 * its path names, and that checkpoints may still use, counts. */
async function findKept(botId: string, key: string, now: number): Promise<{ worktree: string; shadow: string; env: NodeJS.ProcessEnv; target: KeptVersion } | null> {
  const names = await readdir(join(CHECKPOINTS_DIR, botId)).catch(() => [] as string[]);
  for (const name of names) {
    let recorded: string;
    try {
      recorded = readFileSync(join(CHECKPOINTS_DIR, botId, name, FOLDER_FILE), "utf8");
    } catch {
      continue;
    }
    const folder = usableFolder(botId, recorded);
    if (folder === null || folder.shadow !== join(CHECKPOINTS_DIR, botId, name)) continue;
    const env = gitEnv(folder.shadow, folder.worktree);
    const versions = await serialize(folder.shadow, () => keptVersions(folder.worktree, env)).catch(() => []);
    const target = versions.find((version) => version.key === keptKey(key) && now - version.at <= KEEP_MS);
    if (target) return { ...folder, env, target };
  }
  return null;
}

/** Whether a version kept under `key` can still be put back. Never throws. */
export async function isKept(botId: string, key: string, now: () => number = Date.now): Promise<boolean> {
  return (await gitAvailable()) && (await findKept(botId, key, now())) !== null;
}

/** `git check-ignore` exits 1 when none of its paths is ignored. */
function noneIgnored(e: unknown): string {
  if ((e as { exitCode?: unknown }).exitCode === 1) return "";
  throw e;
}

function entryAt(worktree: string, path: string): Stats | undefined {
  try {
    return lstatSync(join(worktree, path));
  } catch {
    return undefined;
  }
}

/** Of `paths` (relative to the folder), those a put-back from `source` may write: each path the snapshot just taken
 * carries (so the undo has it), and each path `source` carries that is not in the folder at all and not ignored now. A
 * file the snapshot leaves out (excluded, ignored, too big) is never overwritten, nothing inside a nested repo or under a
 * link or file is touched, and a file swapped with a folder (or the other way) stays as it is, with everything under it. */
async function restorable(worktree: string, env: NodeJS.ProcessEnv, source: string, paths: string[], signal?: AbortSignal): Promise<string[]> {
  const asked = [...new Set(paths)].filter((path) => path !== "" && !UNNAMEABLE.test(path));
  if (asked.length === 0) return [];
  const staged = await runGit(["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...asked], worktree, env, signal);
  const indexed = new Map(staged.split("\0").filter(Boolean).map((entry) => {
    const tab = entry.indexOf("\t");
    return [entry.slice(tab + 1), entry.slice(0, tab).split(" ")[0]!] as const;
  }));
  const kinds = (await runGit(["cat-file", "--batch-check=%(objecttype)"], worktree, env, signal, asked.map((path) => `${source}:${path}\n`).join(""))).split("\n");
  const kind = new Map(asked.map((path, index) => [path, kinds[index]]));
  const blocked = (path: string) => {
    const parts = path.split("/");
    return parts.slice(0, -1).some((_, index) => {
      const ancestor = parts.slice(0, index + 1).join("/");
      const entry = entryAt(worktree, ancestor);
      return entry !== undefined && (!entry.isDirectory() || existsSync(join(worktree, ancestor, ".git")));
    });
  };
  const fits = (path: string) => {
    if (indexed.get(path) === "160000" || kind.get(path) === "commit" || kind.get(path) === "tree" || blocked(path)) return false;
    return indexed.has(path) || (kind.get(path) === "blob" && entryAt(worktree, path) === undefined);
  };
  const candidates = asked.filter(fits);
  const absent = candidates.filter((path) => !indexed.has(path));
  const ignored = new Set(absent.length === 0 ? [] : (await runGit(["check-ignore", "--no-index", "-z", "--stdin"], worktree, env, signal, absent.join("\0")).catch(noneIgnored)).split("\0"));
  const restore = candidates.filter((path) => !ignored.has(path));
  const left = asked.filter((path) => !restore.includes(path));
  return restore.filter((path) => !left.some((other) => path.startsWith(`${other}/`)));
}

const CONVERTING = "converting";

/** Must run inside the shadow's queue. Windows can hold a file git just closed: a folder that stays is unused, and the
 * next kept version or put-back tries again. */
function dropConverting(shadow: string): void {
  let names: string[] = [];
  try {
    names = readdirSync(shadow);
  } catch {}
  for (const name of names.filter((entry) => entry.startsWith(CONVERTING))) {
    try {
      rmSync(join(shadow, name), { recursive: true, force: true });
    } catch {}
  }
}

/** Runs `work` on the shadow's objects through a git folder of its own without the shadow's info/attributes, so git converts as the
 * project's own attributes say. */
async function withConversions<T>(shadow: string, env: NodeJS.ProcessEnv, work: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(shadow, `${CONVERTING}-`));
  try {
    mkdirSync(join(dir, "refs"), { mode: 0o700 });
    writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
    copyFileSync(join(env.GIT_DIR!, "config"), join(dir, "config"));
    return await work({ ...env, GIT_DIR: dir, GIT_OBJECT_DIRECTORY: join(env.GIT_DIR!, "objects") });
  } finally {
    dropConverting(shadow);
  }
}

/** Of `paths`, those whose file differs from `source` by more than git's conversions, and those `source` does not carry. */
async function changedBeyondConversion(worktree: string, env: NodeJS.ProcessEnv, source: string, paths: string[], signal?: AbortSignal): Promise<string[]> {
  if (paths.length === 0) return [];
  const own = { ...env, GIT_INDEX_FILE: join(env.GIT_DIR!, "index") };
  await runGit(["read-tree", source], worktree, own, signal);
  const list = async (...which: string[]) => new Set((await runGit(["--literal-pathspecs", "ls-files", ...which, "-z", "--", ...paths], worktree, own, signal)).split("\0"));
  const [carried, modified] = [await list("--cached"), await list("--modified", "--deleted")];
  return paths.filter((path) => !carried.has(path) || modified.has(path));
}

export type PutBack = { ok: true } | { ok: false; reason: "gone" | "failed" | "busy" };
export type PutBackOptions = {
  signal?: AbortSignal;
  now?: () => number;
  /** Checked under the folder's lock before any file changes; false answers "busy". */
  idle?: () => boolean;
  /** Replace a version already kept under `undoKey`. Otherwise one kept there stays, so a retry after a failure that left
   * some files changed never replaces the files as they were before the first try. */
  replaceUndo?: boolean;
  /** Drop the version kept under `key` once its files are back. */
  dropSource?: boolean;
};

/** Puts `paths` (relative to the folder) back as they were in the version kept under `key`: changed and deleted files
 * come back, added ones go; paths `restorable` leaves out stay as they are. The files as they are now are kept first,
 * under `undoKey` with the paths this changes, so this can itself be put back. A version kept by a put-back only ever
 * puts back the paths that put-back changed. Never throws. */
export async function putBack(botId: string, key: string, undoKey: string, paths: string[], options: PutBackOptions = {}): Promise<PutBack> {
  const { signal, now = Date.now } = options;
  if (!(await gitAvailable())) return { ok: false, reason: "failed" };
  const found = await findKept(botId, key, now());
  if (found === null) return { ok: false, reason: "gone" };
  const { worktree, shadow, env, target } = found;
  try {
    yieldCollection(shadow, worktree);
    return await serialize(shadow, () => serializeWorktree(worktree, signal, async (): Promise<PutBack> => {
      if (options.idle && !options.idle()) return { ok: false, reason: "busy" };
      const at = now();
      const versions = await keptVersions(worktree, env);
      if (at - target.at > KEEP_MS || !versions.some((version) => version.ref === target.ref)) return { ok: false, reason: "gone" };
      const changed = recordedPaths(shadow, key);
      const excluded = new Set((await excludedAt(worktree, env, target.hash, signal)).map(({ path }) => path.toString("hex")));
      const requested = (changed === null ? paths : paths.filter((path) => changed.includes(path))).filter((path) => !excluded.has(Buffer.from(path).toString("hex")));
      const current = await commitAll(worktree, env, shadow, await prepare(worktree, env, shadow, signal, requested), `before putting back ${key.slice(0, 8)}`, undefined, signal);
      if (!current) return { ok: false, reason: "failed" };
      const converted = keptConverted(env, target.ref);
      const allowed = await restorable(worktree, env, target.hash, requested, signal);
      const restore = converted ? await withConversions(shadow, env, (converting) => changedBeyondConversion(worktree, converting, target.hash, allowed, signal)) : allowed;
      const saved = !options.replaceUndo && versions.some((version) => version.key === keptKey(undoKey) && at - version.at <= KEEP_MS);
      if (!saved) await keepInQueue(worktree, shadow, env, undoKey, current.hash, at, signal, target.ref);
      recordPaths(shadow, undoKey, [...new Set([...(saved ? recordedPaths(shadow, undoKey) ?? [] : []), ...restore])]);
      // Worktree only: the index holds the snapshot just taken, so a path in it but not in the target goes.
      if (restore.length > 0) {
        const write = (using: NodeJS.ProcessEnv) => runGit(["--literal-pathspecs", "restore", `--source=${target.hash}`, "--worktree", "--no-overlay", "--pathspec-from-file=-", "--pathspec-file-nul"],
          worktree, using, signal, restore.join("\0"));
        await (converted ? withConversions(shadow, env, write) : write(env));
      }
      if (options.dropSource) {
        await runGit(["update-ref", "-d", target.ref], worktree, env, signal);
        forgetPaths(shadow, [target.key]);
      }
      return { ok: true };
    }));
  } catch (e) {
    if (e instanceof GitTimeoutError && !signal?.aborted) disableFolder(shadow, botId, worktree, e.message);
    console.warn(`files not put back for bot ${botId}: ${e instanceof Error ? e.message : String(e)}`);
    return { ok: false, reason: "failed" };
  } finally {
    resumeYieldedCollections(worktree);
  }
}
