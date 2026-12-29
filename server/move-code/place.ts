// Where a moving bot's code lands: `workspaces/<bot>/moved-projects/<name>`, in the bot's own area. It is unpacked and
// checked under `.arriving/<id>/` first, so a checkout that stands in its place is always whole: placing it is one rename.
// Nothing already there is written to, with one exception, on a computer a bot comes back to: the folder it worked in
// there before is brought forward when that loses nothing (`forward`).
import { lstat, mkdir, readFile, rm, rmdir, stat } from "node:fs/promises";
import { statfsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { z } from "zod";

import { renameWithRetry, writeFileAtomic } from "../atomic.ts";
import { driverOverrides } from "../git/working-copy-state.ts";
import { git, gitState, parts, readConfig, text, type GitWhere } from "./git.ts";
import { assertTree, CODE_LIMITS, inside, listTree, manifestSchema, readProject, spelling, type Manifest, type There } from "./project.ts";
import { CodeStays, plainRemote, portablePath, projectName, safeRef } from "./rules.ts";

export const PROJECTS_DIR = "moved-projects";
const ARRIVING = ".arriving";
const ID = /^[\w-]{1,64}$/u;
const TIME_MS = 10 * 60_000;

/** What became of the code: a checkout of the bot's own, or its folder here, brought forward or as good as it was. */
export type PlacedHow = "own" | "forward" | "same";
const recordSchema = z.object({ v: z.literal(1), manifest: manifestSchema, sha256: z.string(), as: z.string().optional(),
  /** Where an earlier try of this move put it: no bot has worked there. */
  before: z.string().optional(),
  placed: z.object({ how: z.enum(["own", "forward", "same"]), folder: z.string(), left: z.string().optional() }).optional() });
type Arrival = z.infer<typeof recordSchema>;

const projects = (dataDir: string, botId: string) => join(dataDir, "workspaces", botId, PROJECTS_DIR);
export const arrivingDir = (dataDir: string, botId: string, id: string) => {
  if (!ID.test(id) || !/^[\w-]{1,128}$/u.test(botId)) throw new Error("not a move's name");
  return join(projects(dataDir, botId), ARRIVING, id);
};
const exists = async (path: string) => (await lstat(path).catch(() => null)) !== null;

/** Each folder from the data folder down is a real one, made when missing: a link there could lead anywhere. */
async function ownFolders(dataDir: string, ...names: string[]): Promise<string> {
  let at = dataDir;
  for (const name of names) {
    at = join(at, name);
    await mkdir(at, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(at)).isDirectory()) throw new Error("a folder of the bot's own area is a link");
  }
  return at;
}

/** Whether the data folder's disk takes `a` and `A` for one name: asked of a folder that is always there. */
async function ignoresCase(dataDir: string): Promise<boolean> {
  try {
    const [one, other] = await Promise.all([stat(join(dataDir, "workspaces")), stat(join(dataDir, "WORKSPACES"))]);
    return one.ino === other.ino;
  } catch { return false; }
}

const LONGEST = process.platform === "win32" ? 259 : process.platform === "darwin" ? 1_023 : 4_095;

/** What this place says of itself to the place a bot's code comes from. `cwd`: the bot's working folder here, if any. */
export async function thereFacts(dataDir: string, botId: string, cwd: string | undefined): Promise<There> {
  await ownFolders(dataDir, "workspaces");
  const state = await gitState(), root = projects(dataDir, botId);
  let freeBytes: number | null = null;
  try { const disk = statfsSync(dataDir); freeBytes = disk.bavail * disk.bsize; } catch {}
  const facts: There = { git: state, ignoresCase: await ignoresCase(dataDir), pathRoom: LONGEST - Buffer.byteLength(root) - 90, freeBytes, tip: null, branch: null };
  if (state !== "ok" || !cwd || !inside(root, cwd)) return facts;
  // Its last checkout here, by its own word: read as data, and missing when it can't be.
  const gitDir = join(root, relative(root, cwd).split(sep)[0]!, ".git");
  const where: GitWhere = { cwd: dataDir, gitDir, until: Date.now() + 15_000 };
  try {
    const branch = await git(where, ["symbolic-ref", "-q", "HEAD"], { allow: [1] });
    facts.tip = text(await git(where, ["rev-parse", "--verify", "HEAD^{commit}"]));
    facts.branch = branch.exit === 0 ? text(branch).replace(/^refs\/heads\//u, "") : null;
  } catch {}
  return facts;
}

async function readRecord(folder: string): Promise<Arrival | null> {
  try { return recordSchema.parse(JSON.parse(await readFile(join(folder, "arrival.json"), "utf8"))); } catch { return null; }
}
const writeRecord = (folder: string, record: Arrival) => writeFileAtomic(join(folder, "arrival.json"), JSON.stringify(record), { mode: 0o600 });
const same = (a: Manifest, b: Manifest) => JSON.stringify(manifestSchema.parse(a)) === JSON.stringify(manifestSchema.parse(b));

/** The whole checkout this move brought is here, unpacked and checked, or placed already. */
export async function staged(dataDir: string, botId: string, id: string, manifest?: Manifest): Promise<Arrival | null> {
  const record = await readRecord(arrivingDir(dataDir, botId, id));
  return record && (!manifest || same(record.manifest, manifest)) ? record : null;
}

/** Makes the folder a pack arrives in, and names the file for it. */
export async function arrivingPack(dataDir: string, botId: string, id: string, sha256: string): Promise<string> {
  arrivingDir(dataDir, botId, id);
  return join(await ownFolders(dataDir, "workspaces", botId, PROJECTS_DIR, ARRIVING, id), `${sha256}.pack`);
}

/** Unpacks what arrived into a checkout of its own and checks it whole. Nothing outside `.arriving/<id>` changes. */
export async function stage(dataDir: string, botId: string, id: string, manifest: Manifest, pack: { sha256: string }): Promise<void> {
  if (await staged(dataDir, botId, id, manifest)) return;
  const earlier = (await readRecord(arrivingDir(dataDir, botId, id)))?.placed;
  const packFile = await arrivingPack(dataDir, botId, id, pack.sha256), folder = arrivingDir(dataDir, botId, id), top = join(folder, "work");
  await rm(join(folder, "arrival.json"), { force: true });
  await rm(top, { recursive: true, force: true });
  const { branch, tip, index, work, upstream } = manifest;
  if ((branch !== null && !safeRef(branch)) || projectName(manifest.name) !== manifest.name || (manifest.inside && !portablePath(manifest.inside))) throw new CodeStays("names", { file: branch ?? manifest.name });
  await ownFolders(dataDir, "workspaces", botId, PROJECTS_DIR, ARRIVING, id, "work");
  const until = Date.now() + TIME_MS;
  await git({ cwd: top, until }, ["init", "-q", "--template=", `--object-format=${manifest.format}`, ...(branch === null ? [] : ["-b", branch])]);
  const gitDir = join(top, ".git");
  if (manifest.shallow.length) writeFileAtomic(join(gitDir, "shallow"), `${manifest.shallow.join("\n")}\n`);
  const plain: GitWhere = { cwd: top, gitDir, workTree: top, until };
  const where: GitWhere = { ...plain, config: spelling(await readConfig(plain)) };
  await git(where, ["index-pack", "--stdin"], { input: { file: packFile } });
  // Every object the commit, the index and the files need is here, not only the ones named.
  await git(where, ["rev-list", "--objects", "--quiet", tip, index, work]);
  const files = await listTree(where, work);
  if (files.length > CODE_LIMITS.files || files.reduce((sum, entry) => sum + entry.size, 0) > CODE_LIMITS.unpacked) throw new Error("the project is larger than a move carries");
  await assertTree(where, [...await listTree(where, index), ...files], await thereFacts(dataDir, botId, undefined));

  for (const { name, url } of manifest.remotes) {
    const address = plainRemote(url);
    if (!address) continue;
    await git(where, ["config", `remote.${name}.url`, address]);
    await git(where, ["config", `remote.${name}.fetch`, `+refs/heads/*:refs/remotes/${name}/*`]);
  }
  for (const entry of manifest.tracked) if (safeRef(entry.branch)) await git(where, ["update-ref", `refs/remotes/${entry.remote}/${entry.branch}`, entry.oid]);
  if (branch !== null && upstream && safeRef(upstream.branch)) {
    await git(where, ["config", `branch.${branch}.remote`, upstream.remote]);
    await git(where, ["config", `branch.${branch}.merge`, `refs/heads/${upstream.branch}`]);
  }
  await git(where, branch === null ? ["update-ref", "--no-deref", "HEAD", tip] : ["update-ref", `refs/heads/${branch}`, tip]);
  await git(where, ["read-tree", work]);
  await git(where, ["checkout-index", "-a", "-f", "-q"]);
  await git(where, ["update-index", "-q", "--refresh"], { allow: [1] });
  if (parts(await git(where, ["diff-files", "--name-only", "-z"])).length) throw new Error("the files did not arrive as they were");
  await git(where, ["read-tree", index]);
  await git(where, ["update-index", "-q", "--refresh"], { allow: [1] });
  writeRecord(folder, { v: 1, manifest, sha256: pack.sha256, ...(earlier?.how === "own" ? { before: join(projects(dataDir, botId), relative(projects(dataDir, botId), earlier.folder).split(sep)[0]!) } : {}) });
  await rm(packFile, { force: true });
}

/** Nothing is at this path of the project, and nothing but folders and the project's own files on the way to it. */
async function free(top: string, path: string, had: ReadonlySet<string>): Promise<boolean> {
  const names = path.split("/");
  for (let n = 1; n <= names.length; n++) {
    const at = names.slice(0, n).join("/"), info = await lstat(join(top, at)).catch(() => null);
    if (!info || had.has(at)) return true;
    if (n === names.length || !info.isDirectory()) return false;
  }
  return true;
}

/** Brings the folder a bot worked in here before to what arrived, when it is exactly as the bot left it, or as anyone could
 * fast-forward it: on the same branch, nothing edited, only behind. Null leaves it untouched. */
export async function forward(previous: string, top: string, manifest: Manifest, scratch: string): Promise<"forward" | "same" | null> {
  const there: There = { git: "ok", ignoresCase: false, pathRoom: LONGEST, freeBytes: null, tip: null, branch: null };
  let mine;
  try { mine = await readProject({ folder: previous, scratch, there, compare: true }); } catch { return null; }
  const { tip, branch, index, work } = manifest, old = mine.manifest;
  if (branch === null || old.branch !== branch || old.format !== manifest.format || mine.partly || mine.gitDir !== join(mine.top, ".git")) return null;
  const until = Date.now() + TIME_MS, came: GitWhere = { cwd: top, gitDir: join(top, ".git"), until };
  const treeOf = async (where: GitWhere, commit: string) => text(await git(where, ["rev-parse", `${commit}^{tree}`]));
  if (old.tip === tip && old.index === index && old.work === work) return "same";
  const clean = await treeOf(mine.where, old.tip);
  if (old.index !== clean || old.work !== clean) return null;
  if ((await git(came, ["merge-base", "--is-ancestor", old.tip, tip], { allow: [1, 128] })).exit !== 0) return null;

  // Their own repository from here on: its settings for spelling, none of its programs.
  const listing = [...mine.settings].flatMap(([key, values]) => values.map((value) => `${key}\n${value}`)).join("\0");
  const theirs: GitWhere = { cwd: mine.top, gitDir: mine.gitDir, workTree: mine.top, until, config: spelling(mine.settings), env: driverOverrides(listing) };
  const pack = join(scratch, "forward.pack");
  await git(came, ["pack-objects", "--revs", "--stdout", "-q", "--delta-base-offset"], { input: `${tip}\n${index}\n${work}\n^${old.tip}\n`, into: { file: pack, max: CODE_LIMITS.pack } });
  await git(theirs, ["index-pack", "--stdin"], { input: { file: pack } });
  // A history cut where a remote had it may name commits this folder does not have.
  if ((await git(theirs, ["rev-list", "--objects", "--quiet", tip, index, work, `^${old.tip}`], { allow: [1, 128] })).exit !== 0) return null;
  await git(theirs, ["update-index", "-q", "--refresh"], { allow: [1] });
  const move = ["read-tree", "-m", "-u"];
  // Git writes over an ignored file where one arrives: anything here that is not the project's stops it instead.
  const had = new Set((await listTree(theirs, old.tip)).map((entry) => entry.path));
  for (const { path } of await listTree(theirs, work)) if (!had.has(path) && !(await free(mine.top, path, had))) return null;
  if ((await git(theirs, [...move, "-n", old.tip, work], { allow: [1, 128] })).exit !== 0) return null;
  await git(theirs, [...move, old.tip, work]);
  await git(theirs, ["update-ref", "-m", "moved back with its bot", `refs/heads/${branch}`, tip, old.tip]);
  if (index !== work) await git(theirs, ["read-tree", index]);
  await git(theirs, ["update-index", "-q", "--refresh"], { allow: [1] });
  return "forward";
}

/** `left`: the folder it worked in here before, which could not be brought forward and is as it was. */
export interface Placed { how: PlacedHow; folder: string; left?: string }

/** Puts the checkout this move brought in its place, once: asked again, the same answer. Null: none is here whole.
 * `previous`: the folder to bring forward instead, when that loses nothing. */
export async function place(dataDir: string, botId: string, id: string, previous: string | null): Promise<Placed | null> {
  const folder = arrivingDir(dataDir, botId, id), record = await staged(dataDir, botId, id);
  if (!record) return null;
  if (record.placed) return record.placed;
  const top = join(folder, "work"), root = await ownFolders(dataDir, "workspaces", botId, PROJECTS_DIR);
  const done = (placed: Placed) => { writeRecord(folder, { ...record, placed }); return placed; };
  const at = async (path: string) => { const below = join(path, ...record.manifest.inside.split("/")); return record.manifest.inside && (await stat(below).catch(() => null))?.isDirectory() ? below : path; };
  const left = previous !== null && await exists(previous) ? { left: previous } : {};
  previous ??= record.before ?? null;
  if (previous && !record.as) {
    const scratch = await ownFolders(dataDir, "workspaces", botId, PROJECTS_DIR, ARRIVING, id, "compare");
    const how = await forward(previous, top, record.manifest, scratch).catch(() => null);
    await rm(scratch, { recursive: true, force: true });
    if (how) return done(previous === record.before ? { how: "own", folder: await at(previous) } : { how, folder: previous });
  }
  // The name is written down before the rename, so a server stopped in between knows its own folder from another's.
  if (!record.as || (await exists(top) && await exists(join(root, record.as)))) {
    let name = record.manifest.name;
    for (let n = 2; await exists(join(root, name)); n++) name = `${record.manifest.name}-${n}`;
    record.as = name;
    writeRecord(folder, record);
  }
  if (await exists(top)) renameWithRetry(top, join(root, record.as));
  else if (!(await exists(join(root, record.as)))) return null;
  return done({ how: "own", folder: await at(join(root, record.as)), ...left });
}

/** Removes what this move left unfinished here, or every move of the bot; a placed checkout stays. */
export async function dropArriving(dataDir: string, botId: string, id?: string): Promise<void> {
  const mine = projects(dataDir, botId), folder = join(mine, ARRIVING);
  await rm(id ? arrivingDir(dataDir, botId, id) : folder, { recursive: true, force: true });
  // Only when nothing else is in them.
  for (const empty of [folder, mine]) await rmdir(empty).catch(() => {});
}
