// A project's environment files never move (rules.ts), so a checkout that comes home from My Cloud has none. The one that
// stood here has: they go into My Cloud's at the same path, so the bot can work in it. Only where nothing is, and only one
// Git ignores there, so none is ever committed, shown as a change or taken along by a later move.
import { constants } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { git, parts, readConfig, text, type GitWhere } from "./git.ts";
import { locate, personFile } from "./project.ts";
import { envPath } from "./rules.ts";

const TIME_MS = 60_000;

/** The checkout whose top is `folder` itself, with the person's own ignored names in effect. */
async function checkout(folder: string, until: number): Promise<GitWhere | null> {
  const at = await locate(folder);
  // A link, or a folder inside another project, is not this one.
  if (!at || !(await lstat(folder)).isDirectory() || !(await lstat(join(folder, ".git")).catch(() => null))) return null;
  const where = { cwd: at.top, gitDir: at.gitDir, workTree: at.top, until };
  return { ...where, config: [`core.excludesFile=${personFile(await readConfig(where), "core.excludesfile", "ignore")}`] };
}

/** One begins with a commit the other has, or is at one: a name alone may be another project's. */
async function sameProject(one: GitWhere, other: GitWhere): Promise<boolean> {
  const known = async (from: GitWhere, to: GitWhere) => {
    const ids = `${text(await git(from, ["rev-parse", "--verify", "HEAD^{commit}"]))}\n${text(await git(from, ["rev-list", "--max-parents=0", "HEAD"]))}\n`;
    return text(await git(to, ["cat-file", "--batch-check"], { input: ids })).split("\n").some((line) => / commit \d+$/u.test(line));
  };
  return await known(one, other) || await known(other, one);
}

/** Each folder on the way to `path` is a real one, never a link, and no repository of its own: that one's Git would show the
 * file, whatever the project around it ignores. */
async function plainWay(top: string, path: string): Promise<boolean> {
  let at = top;
  for (const part of path.split("/").slice(0, -1)) {
    at = join(at, part);
    if (!(await lstat(at).catch(() => null))?.isDirectory()) return false;
    if (await lstat(join(at, ".git")).catch(() => null)) return false;
  }
  return true;
}

/** Copies the environment files of `mine` that `theirs` has none of. `scratch`: a folder of this call's own, on the same
 * disk; each file is whole there before it gets its name. One that can't be copied stops no other, and is thrown at the end. */
export async function bringEnvironment(mine: string, theirs: string, scratch: string): Promise<void> {
  const until = Date.now() + TIME_MS, from = await checkout(mine, until), to = await checkout(theirs, until);
  if (!from || !to || !(await sameProject(from, to))) return;
  // A folder Git ignores as a whole is named with a slash, never walked: installed packages, or an environment's own.
  const held = parts(await git(from, ["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"])).filter((path) => !path.endsWith("/") && envPath(path));
  const free: string[] = [];
  for (const path of held) {
    if (!(await plainWay(from.cwd, path)) || !(await lstat(join(from.cwd, path)).catch(() => null))?.isFile()) continue;
    if (await plainWay(to.cwd, path) && !(await lstat(join(to.cwd, path)).catch(() => null))) free.push(path);
  }
  if (!free.length) return;
  // Answers 1 when it ignores none. A path in its index is never named, so one it tracks is left as it is.
  const ignored = parts(await git(to, ["check-ignore", "-z", "--stdin"], { input: `${free.join("\0")}\0`, allow: [1] }));
  // What a try cut short left there.
  await rm(scratch, { recursive: true, force: true });
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  let failed: unknown = null;
  for (const path of ignored) {
    const copy = join(scratch, "env");
    try {
      const { mode } = await lstat(join(from.cwd, path));
      await copyFile(join(from.cwd, path), copy, constants.COPYFILE_EXCL);
      await chmod(copy, mode & 0o777);
      // Never over a file that got there meanwhile.
      await link(copy, join(to.cwd, path)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    } catch (error) { failed ??= error; } finally { await rm(copy, { force: true }); }
  }
  if (failed) throw failed;
}
