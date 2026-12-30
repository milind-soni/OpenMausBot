// All of this computer's bots came home: My Cloud's data stands where this computer's stood, which lies in the restore's
// safety copy. A checkout of a bot's own there can hold work My Cloud never had, as Move everything leaves code where it
// is. Such a one comes back beside My Cloud's, under a free name; one My Cloud has all of stays in the safety copy.
import { readFileSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { renameWithRetry, writeFileAtomic } from "../atomic.ts";
import { readLastWorkspaceRestore } from "../workspace-backup.ts";
import { bringEnvironment } from "./env-back.ts";
import { git, parts, text } from "./git.ts";
import { ownFolders, PROJECTS_DIR } from "./place.ts";
import { locate, readProject, type There } from "./project.ts";

/** A bot's checkout from before, and My Cloud's, which the bot works in. */
export interface KeptCheckout { bot: string; left: string; folder: string }
const recordSchema = z.object({ v: z.literal(1), kept: z.array(z.object({ bot: z.string(), name: z.string(), as: z.string() })) });
const TIME_MS = 5 * 60_000;
const ANY: There = { git: "ok", ignoresCase: false, pathRoom: 4_095, freeBytes: null, tip: null, branch: null, roots: [] };

const folderAt = async (path: string) => (await lstat(path).catch(() => null))?.isDirectory() === true;
const taken = async (path: string) => (await lstat(path).catch(() => null)) !== null;

/** A tag's commit, also of one with a message of its own: My Cloud's checkouts are brought no tags. */
const TAGGED = "%(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)";
const lines = (said: string) => said.split("\n").filter(Boolean);

/** Whether `mine` holds a commit that a branch, a linked worktree or a tag names, a stash, or a staged or other edit that
 * `theirs` never had. A tag's commit that a remote's branch has too is not lost with it. One that can't be read, or not all
 * of it, counts as if it did. */
async function lacks(theirs: string, mine: string, scratch: string): Promise<boolean> {
  try {
    const here = await readProject({ folder: mine, scratch, there: ANY, compare: true }), there = await locate(theirs);
    if (!there || here.partly) return true;
    const until = Date.now() + TIME_MS, { tip, index, work } = here.manifest;
    const own = { cwd: here.top, gitDir: here.gitDir, until };
    // Git leaves out a folder it can't open, and only says so beside its answer.
    if ((await git({ ...own, workTree: here.top }, ["ls-files", "-o", "--exclude-standard", "-z"])).said) return true;
    const refs = lines(text(await git(own, ["for-each-ref", "--format=%(objectname)", "refs/heads", "refs/stash"])));
    const heads = parts(await git(own, ["worktree", "list", "--porcelain", "-z"])).flatMap((line) => /^HEAD ([0-9a-f]+)$/u.exec(line)?.[1] ?? []).filter((id) => !/^0+$/u.test(id));
    const tags = lines(text(await git(own, ["for-each-ref", `--format=${TAGGED}`, "refs/tags"])));
    const missing = async (ids: string[]) => (ids.length ? lines(text(await git({ cwd: there.top, gitDir: there.gitDir, until }, ["cat-file", "--batch-check"], { input: [...new Set(ids)].map((id) => `${id}\n`).join("") }))) : [])
      .flatMap((line) => /^([0-9a-f]+) missing$/u.exec(line)?.[1] ?? []);
    if ((await missing([tip, index, work, ...refs, ...heads])).length) return true;
    const tagged = await missing(tags);
    return tagged.length > 0 && text(await git(own, ["rev-list", "--max-count=1", "--stdin", "--not", "--remotes"], { input: `${tagged.join("\n")}\n` })) !== "";
  } catch { return true; }
}

/**
 * Brings back what My Cloud's checkouts lack, for `bots` of this computer, after the restore `id`. Asked again, the same
 * answer: each name is written down before its rename. Those that stand beside one of My Cloud's.
 */
export async function keepCheckouts(dataDir: string, id: string, bots: readonly string[], log: (line: string) => void = console.warn): Promise<KeptCheckout[]> {
  const last = readLastWorkspaceRestore(dataDir);
  if (!last?.safetyCopyPath || last.id !== id) return [];
  const safety = last.safetyCopyPath, file = join(safety, "checkouts.json"), out: KeptCheckout[] = [];
  let kept: z.infer<typeof recordSchema>["kept"] = [];
  try { kept = recordSchema.parse(JSON.parse(readFileSync(file, "utf8"))).kept; } catch {}
  for (const bot of bots) {
    const mine = join(safety, "data", "workspaces", bot, PROJECTS_DIR);
    const own = await folderAt(join(safety, "data", "workspaces", bot)) && await folderAt(mine)
      ? await readdir(mine).catch((error: unknown) => { log(`[server] a bot's checkouts from before it came home stay in the safety copy: ${String(error)}`); return []; }) : [];
    /** Named already for another one of these, or another one's own name. */
    const another = (as: string, name: string) => [...own, ...kept.filter((entry) => entry.bot === bot).map((entry) => entry.as)].some((one) => one !== name && one.toLowerCase() === as.toLowerCase());
    const names = new Set([...kept.filter((entry) => entry.bot === bot).map((entry) => entry.name), ...own.filter((name) => !name.startsWith("."))]);
    for (const name of [...names].sort()) {
      const from = join(mine, name);
      try {
        const root = await ownFolders(dataDir, "workspaces", bot, PROJECTS_DIR), theirs = join(root, name);
        let as = kept.find((entry) => entry.bot === bot && entry.name === name)?.as;
        if (!as) {
          if (!(await folderAt(from))) continue;
          const scratch = join(safety, "compare");
          // Its environment files first, while it still lies there: they go into My Cloud's either way.
          if (await folderAt(theirs)) await bringEnvironment(from, theirs, scratch).catch((error: unknown) => log(`[server] some of a project's environment files stay in the safety copy (${(error as NodeJS.ErrnoException | null)?.code ?? "not read"})`)).finally(() => rm(scratch, { recursive: true, force: true }));
          const needed = !(await taken(theirs)) || await lacks(theirs, from, scratch).finally(() => rm(scratch, { recursive: true, force: true }));
          if (!needed) continue;
          as = name;
          for (let n = 2; await taken(join(root, as)) || (as !== name && another(as, name)); n++) as = `${name}-${n}`;
          writeFileAtomic(file, JSON.stringify({ v: 1, kept: kept = [...kept, { bot, name, as }] }), { mode: 0o600 });
        }
        if (await folderAt(from) && !(await taken(join(root, as)))) renameWithRetry(from, join(root, as));
        if (as !== name && await folderAt(join(root, as))) out.push({ bot, left: join(root, as), folder: theirs });
      } catch (error) {
        log(`[server] a checkout from before the bots came home stays in the safety copy: ${error instanceof Error ? error.message : String(error)}`);
        if (await folderAt(from) && await taken(join(dataDir, "workspaces", bot, PROJECTS_DIR, name))) out.push({ bot, left: from, folder: join(dataDir, "workspaces", bot, PROJECTS_DIR, name) });
      }
    }
  }
  return out;
}
