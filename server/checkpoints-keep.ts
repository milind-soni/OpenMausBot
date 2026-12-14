// Turns' pre-turn versions, kept in the checkpoint shadows past their pins so their files can be put back.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import {
  CHECKPOINTS_DIR, COMMIT_HASH, GitTimeoutError, KEPT_REFS, commitAll, disableFolder, gitAvailable, gitEnv, prepare, resumeYieldedCollections, runGit, serialize,
  serializeWorktree, usableFolder, yieldCollection,
} from "./checkpoints.ts";

// A turn's pre-turn version, kept after the turn so its files can be put back. Named by when it was kept and by the turn,
// so the bounds below need no other record; a version past them is gone, and its files can no longer be put back.
export const KEEP_PER_FOLDER = 30;
export const KEEP_MS = 7 * 24 * 60 * 60_000;
/** In a shadow that keeps versions: the folder it snapshots, so a kept version is found from its key alone. */
const FOLDER_FILE = "folder";
function keptKey(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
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

/** Records `hash` under `key`, replacing what `key` kept before, then drops kept versions older than KEEP_MS and all but
 * the newest KEEP_PER_FOLDER, never `spare`. Runs inside the shadow's queue. */
async function keepInQueue(cwd: string, env: NodeJS.ProcessEnv, key: string, hash: string, at: number, signal?: AbortSignal, spare?: string): Promise<void> {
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
  if (dropped.length > 0) await runGit(["update-ref", "--stdin"], cwd, env, undefined, dropped.map((version) => `delete ${version.ref}\n`).join(""));
}

/** Never throws. Keeps `hash` (a pre-turn snapshot) under `key` (the turn) past the turn's pin, so its files can be put
 * back later; queued ahead of the pin's release when called first, so the commit is never unreachable in between. */
export async function keep(botId: string, cwd: string, key: string, hash: string, now: () => number = Date.now): Promise<boolean> {
  if (!COMMIT_HASH.test(hash) || !(await gitAvailable())) return false;
  const folder = usableFolder(botId, cwd);
  if (folder === null || !existsSync(join(folder.shadow, ".git", "HEAD"))) return false;
  const { worktree, shadow } = folder;
  try {
    await serialize(shadow, async () => {
      await keepInQueue(worktree, gitEnv(shadow, worktree), key, hash, now());
      writeFileSync(join(shadow, FOLDER_FILE), worktree, { mode: 0o600 });
    });
    return true;
  } catch (e) {
    console.warn(`checkpoint not kept for bot ${botId}: ${e instanceof Error ? e.message : String(e)}`);
    return false;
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

/** Of `paths` (relative to the folder), those a put-back from `source` may write: each path the snapshot just taken
 * carries (so the undo has it), and each path `source` carries that is not in the folder at all. A file the snapshot
 * leaves out (excluded, ignored, too big) is never overwritten, and a nested repo is never touched. */
async function restorable(worktree: string, env: NodeJS.ProcessEnv, source: string, paths: string[], signal?: AbortSignal): Promise<string[]> {
  const asked = [...new Set(paths)].filter((path) => path !== "" && !/[\n\0]/.test(path));
  if (asked.length === 0) return [];
  const staged = await runGit(["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...asked], worktree, env, signal);
  const indexed = new Map(staged.split("\0").filter(Boolean).map((entry) => {
    const [meta, path] = entry.split("\t");
    return [path!, meta!.split(" ")[0]!] as const;
  }));
  const kinds = (await runGit(["cat-file", "--batch-check=%(objecttype)"], worktree, env, signal, asked.map((path) => `${source}:${path}\n`).join(""))).split("\n");
  return asked.filter((path, index) => {
    if (indexed.get(path) === "160000" || kinds[index] === "commit") return false;
    if (indexed.has(path)) return true;
    return kinds[index] === "blob" && lstatSync(join(worktree, path), { throwIfNoEntry: false }) === undefined;
  });
}

export type PutBack = { ok: true } | { ok: false; reason: "gone" | "failed" };

/** Puts `paths` (relative to the folder) back as they were in the version kept under `key`: changed and deleted files
 * come back, added ones go; paths `restorable` leaves out stay as they are. The files as they are now are kept first,
 * under `undoKey`, so this can itself be put back. Never throws. */
export async function putBack(botId: string, key: string, undoKey: string, paths: string[], signal?: AbortSignal, now: () => number = Date.now): Promise<PutBack> {
  if (!(await gitAvailable())) return { ok: false, reason: "failed" };
  const found = await findKept(botId, key, now());
  if (found === null) return { ok: false, reason: "gone" };
  const { worktree, shadow, env, target } = found;
  try {
    yieldCollection(shadow, worktree);
    // The folder's lock, held to the end: a turn starting meanwhile takes its pre-turn snapshot after the files are back.
    return await serialize(shadow, () => serializeWorktree(worktree, signal, async (): Promise<PutBack> => {
      if (!(await keptVersions(worktree, env)).some((version) => version.ref === target.ref)) return { ok: false, reason: "gone" };
      const current = await commitAll(worktree, env, shadow, await prepare(worktree, env, shadow, signal), `before putting back ${key.slice(0, 8)}`, undefined, signal);
      if (!current) return { ok: false, reason: "failed" };
      await keepInQueue(worktree, env, undoKey, current.hash, now(), signal, target.ref);
      const restore = await restorable(worktree, env, target.hash, paths, signal);
      // Worktree only: the index holds the snapshot just taken, so a path in it but not in the target goes.
      if (restore.length > 0) {
        await runGit(["--literal-pathspecs", "restore", `--source=${target.hash}`, "--worktree", "--no-overlay", "--pathspec-from-file=-", "--pathspec-file-nul"],
          worktree, env, signal, restore.join("\0"));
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
