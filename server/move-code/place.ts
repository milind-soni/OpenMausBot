// Where a moving bot's code lands: `workspaces/<bot>/moved-projects/<name>`, in the bot's own area. It is unpacked and
// checked under `.arriving/<id>/` first, so a checkout that stands in its place is always whole: placing it is one rename.
// Nothing already there is written to, with one exception, on a computer a bot comes back to: the folder it worked in
// there before is brought forward when that loses nothing (`forward`).
import { chmod, copyFile, lstat, mkdir, readFile, rm, rmdir, stat, utimes, writeFile } from "node:fs/promises";
import { statfsSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { z } from "zod";

import { renameWithRetry, writeFileAtomic } from "../atomic.ts";
import { driverOverrides } from "../git/working-copy-state.ts";
import { git, gitState, parts, readConfig, text, type GitAnswer, type GitCall, type GitWhere } from "./git.ts";
import { assertTree, CODE_LIMITS, copyIfThere, edits, inside, listTree, locate, manifestSchema, readProject, spelling, type Manifest, type Project, type ReadProject, type There } from "./project.ts";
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
  /** The commit the folder a bot worked in here was at, written down before anything in it is changed. */
  bringing: z.string().optional(),
  placed: z.object({ how: z.enum(["own", "forward", "same"]), folder: z.string(), left: z.string().optional(), partly: z.literal(true).optional() }).optional() });
type Arrival = z.infer<typeof recordSchema>;

const projects = (dataDir: string, botId: string) => join(dataDir, "workspaces", botId, PROJECTS_DIR);
export const arrivingDir = (dataDir: string, botId: string, id: string) => {
  if (!ID.test(id) || !/^[\w-]{1,128}$/u.test(botId)) throw new Error("not a move's name");
  return join(projects(dataDir, botId), ARRIVING, id);
};
const exists = async (path: string) => (await lstat(path).catch(() => null)) !== null;

/** Each folder from the data folder down is a real one, made when missing: a link there could lead anywhere. */
export async function ownFolders(dataDir: string, ...names: string[]): Promise<string> {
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
  const facts: There = { git: state, ignoresCase: await ignoresCase(dataDir), pathRoom: LONGEST - Buffer.byteLength(root) - 90, freeBytes, tip: null, branch: null, roots: [] };
  if (state !== "ok" || !cwd || !inside(root, cwd)) return facts;
  // Its last checkout here, by its own word: read as data, and missing when it can't be.
  const gitDir = join(root, relative(root, cwd).split(sep)[0]!, ".git");
  const where: GitWhere = { cwd: dataDir, gitDir, until: Date.now() + 15_000 };
  try {
    const branch = await git(where, ["symbolic-ref", "-q", "HEAD"], { allow: [1] });
    const tip = text(await git(where, ["rev-parse", "--verify", "HEAD^{commit}"]));
    const roots = text(await git(where, ["rev-list", "--max-parents=0", tip])).split("\n").slice(0, 20);
    Object.assign(facts, { tip, roots, branch: branch.exit === 0 ? text(branch).replace(/^refs\/heads\//u, "") : null });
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
  const where = { ...plain, workTree: top, config: spelling(await readConfig(plain)) };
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
  // A file Git would now write another way than it was committed is written as it was committed.
  const other = (await edits(where, manifest.format)).edited;
  if (other.length) {
    const attributes = join(await ownFolders(gitDir, "info"), "attributes");
    await writeFile(attributes, "* -text -ident !working-tree-encoding -filter\n", { mode: 0o600 });
    await git(where, ["checkout-index", "-f", "-q", "-z", "--stdin"], { input: other.join("\0") });
    await rm(attributes);
    if ((await edits(where, manifest.format)).edited.length) throw new Error("the files did not arrive as they were");
  }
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

/** A person's own repository, written to. `scratch`: a folder of the move's own; `id`: the move's name. */
type Theirs = GitWhere & { workTree: string; gitDir: string; scratch: string; id: string };

const markOf = (id: string) => `openmausbot move ${id}\n`;
/** A Git command that writes a person's index. It writes a copy in the move's own folder, and what it wrote is put in place
 * by one rename. Theirs is locked meanwhile, as Git locks it, by a file that says whose it is: one that an app stopped
 * half-way left is known by it (`unlocked`). */
async function onIndex(theirs: Theirs, args: readonly string[], call: GitCall = {}): Promise<GitAnswer> {
  const index = join(theirs.gitDir, "index"), lock = `${index}.lock`, copy = join(theirs.scratch, "index"), next = `${index}.${theirs.id}`;
  await writeFile(lock, markOf(theirs.id), { flag: "wx" });
  try {
    await rm(`${copy}.lock`, { force: true });
    await copyIfThere(index, copy);
    const before = await stat(copy);
    const answer = await git({ ...theirs, env: { ...theirs.env, GIT_INDEX_FILE: copy } }, args, { ...call, started: (pid) => writeFileSync(join(theirs.scratch, "pid"), String(pid)) });
    const after = await stat(copy);
    if (after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) {
      await copyFile(copy, next);
      await chmod(next, (await stat(index)).mode & 0o777);
      // As old as when Git wrote it: a file changed since is then looked at again, not taken for what it was.
      const written = Math.floor(after.mtimeMs) / 1_000;
      await utimes(next, written, written);
      renameWithRetry(next, index);
    }
    return answer;
  } finally { await rm(lock, { force: true }); }
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };
/** Removes the lock this move left on a person's index when the app was stopped, once the Git it had started is over; false
 * while it is not. Any other lock is someone else's, and stays. */
async function unlocked(gitDir: string, scratch: string, id: string): Promise<boolean> {
  const lock = join(gitDir, "index.lock");
  if (await readFile(lock, "utf8").catch(() => null) !== markOf(id)) return true;
  const pid = Number(await readFile(join(scratch, "pid"), "utf8").catch(() => ""));
  for (let tries = 0; pid > 0 && alive(pid); tries++) { if (tries >= 300) return false; await new Promise((resolve) => { setTimeout(resolve, 100); }); }
  await rm(join(gitDir, `index.${id}`), { force: true });
  await rm(lock, { force: true });
  return true;
}

const treeOf = async (where: GitWhere, commit: string) => text(await git(where, ["rev-parse", `${commit}^{tree}`]));

/** Puts back what a bringing forward that stopped half-way did to a folder: the files that are now exactly what was to
 * arrive, or gone. Anything else in it is someone's own, and is left. */
async function putBack(theirs: Theirs, format: string, was: string, work: string, scratch: string): Promise<void> {
  const against = async (tree: string): Promise<{ where: Theirs; unlike: Set<string>; has: Set<string> }> => {
    const where = { ...theirs, env: { ...theirs.env, GIT_INDEX_FILE: join(scratch, `${tree}.index`) } };
    await git(where, ["read-tree", tree]);
    return { where, unlike: new Set((await edits(where, format)).edited), has: new Set((await listTree(where, tree)).map((entry) => entry.path)) };
  };
  const before = await against(was), after = await against(work), gone: string[] = [], back: string[] = [];
  for (const path of parts(await git(theirs, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", was, work]))) {
    const there = await lstat(join(theirs.workTree, path)).catch(() => null), arrived = there !== null && after.has.has(path) && !after.unlike.has(path);
    if (!before.has.has(path)) { if (arrived) gone.push(path); } else if (before.unlike.has(path) && (!there || arrived || there.isDirectory())) back.push(path);
  }
  for (const path of gone) {
    await rm(join(theirs.workTree, path), { force: true });
    // A folder that stands where a file was goes too, once it is empty.
    for (let names = path.split("/").slice(0, -1); names.some((_, n) => before.has.has(names.slice(0, n + 1).join("/"))); names = names.slice(0, -1)) await rmdir(join(theirs.workTree, ...names)).catch(() => {});
  }
  const free = [];
  for (const path of back) if (!(await lstat(join(theirs.workTree, path)).catch(() => null))?.isDirectory()) free.push(path);
  if (free.length) await git(before.where, ["checkout-index", "-f", "-q", "-z", "--stdin"], { input: free.join("\0") });
  // Whichever of the two the index is at; what else is staged there stays staged.
  await onIndex(theirs, ["read-tree", "-m", "-i", work, was]);
  await onIndex(theirs, ["update-index", "-q", "--refresh"], { allow: [1] });
}

export interface Bringing {
  /** The folder the bot worked in here before. */
  previous: string;
  /** The checkout that arrived. */
  top: string;
  manifest: Manifest;
  /** A folder of the move's own, the same at each try, and the move's name. */
  scratch: string;
  id: string;
  others?: ReadProject["others"];
  /** The commit it was at when an earlier try began to change it. */
  begun?: string | undefined;
  /** Called with that commit before anything in it is changed. */
  begin(was: string): void;
}

/** Brings the folder a bot worked in here before to what arrived, when it is exactly as the bot left it, or as anyone could
 * fast-forward it: on the same branch, nothing edited, only behind. Null leaves it as it was; "partly": it could be neither
 * brought forward nor put back whole. */
export async function forward({ previous, top, manifest, scratch, id, others = [], begun, begin }: Bringing): Promise<"forward" | "same" | "partly" | null> {
  const there: There = { git: "ok", ignoresCase: false, pathRoom: LONGEST, freeBytes: null, tip: null, branch: null, roots: [] };
  const { tip, branch, index, work } = manifest, until = Date.now() + TIME_MS;
  let reads = 0;
  const read = async () => { try { return await readProject({ folder: previous, scratch: join(scratch, `read-${++reads}`), there, others, compare: true }); } catch { return null; } };
  /** Their own repository, written to: its settings for spelling, none of its programs. */
  const theirsOf = (mine: Project): Theirs => ({ cwd: mine.top, gitDir: mine.gitDir, workTree: mine.top, scratch, id, until, config: spelling(mine.settings),
    env: driverOverrides([...mine.settings].flatMap(([key, values]) => values.map((value) => `${key}\n${value}`)).join("\0")) });
  const isAt = async (mine: Project, commit: string) => { const clean = await treeOf(mine.where, mine.manifest.tip); return mine.manifest.tip === commit && mine.manifest.index === clean && mine.manifest.work === clean; };
  const restored = async (mine: Project, was: string) => {
    try { await putBack(theirsOf(mine), manifest.format, was, work, scratch); const now = await read(); return now && await isAt(now, was) ? now : null; } catch { return null; }
  };

  const found = await locate(previous).catch(() => null);
  if (found && !(await unlocked(found.gitDir, scratch, id))) return begun ? "partly" : null;
  let mine = await read();
  if (begun) {
    if (!mine || mine.manifest.branch !== branch) return "partly";
    // Its files are all in place before its branch is moved: only what is staged can still be missing.
    if (mine.manifest.tip === tip) { await staging(theirsOf(mine)); return "forward"; }
    if (mine.manifest.tip !== begun) return "partly";
    if (!(await isAt(mine, begun))) mine = await restored(mine, begun);
    if (!mine) return "partly";
  }
  if (!mine) return null;
  const old = mine.manifest;
  if (branch === null || old.branch !== branch || old.format !== manifest.format || mine.partly || mine.gitDir !== join(mine.top, ".git")) return null;
  const came: GitWhere = { cwd: top, gitDir: join(top, ".git"), until };
  if (old.tip === tip && old.index === index && old.work === work) return "same";
  if (!(await isAt(mine, old.tip))) return null;
  if ((await git(came, ["merge-base", "--is-ancestor", old.tip, tip], { allow: [1, 128] })).exit !== 0) return null;

  const theirs = theirsOf(mine);
  const pack = join(scratch, "forward.pack");
  await git(came, ["pack-objects", "--revs", "--stdout", "-q", "--delta-base-offset"], { input: `${tip}\n${index}\n${work}\n^${old.tip}\n`, into: { file: pack, max: CODE_LIMITS.pack } });
  await git(theirs, ["index-pack", "--stdin"], { input: { file: pack } });
  // A history cut where a remote had it may name commits this folder does not have.
  if ((await git(theirs, ["rev-list", "--objects", "--quiet", tip, index, work, `^${old.tip}`], { allow: [1, 128] })).exit !== 0) return null;
  await onIndex(theirs, ["update-index", "-q", "--refresh"], { allow: [1] });
  const move = ["read-tree", "-m", "-u"];
  // Git writes over an ignored file where one arrives: anything here that is not the project's stops it instead.
  const had = new Set((await listTree(theirs, old.tip)).map((entry) => entry.path));
  for (const { path } of await listTree(theirs, work)) if (!had.has(path) && !(await free(mine.top, path, had))) return null;
  if ((await onIndex(theirs, [...move, "-n", old.tip, work], { allow: [1, 128] })).exit !== 0) return null;
  begin(old.tip);
  try {
    await onIndex(theirs, [...move, old.tip, work]);
    await git(theirs, ["update-ref", "-m", "moved back with its bot", `refs/heads/${branch}`, tip, old.tip]);
  } catch { return await restored(mine, old.tip) ? null : "partly"; }
  await staging(theirs);
  return "forward";

  /** What was staged is staged; without it the files and the commit are right all the same. */
  async function staging(where: Theirs) {
    try {
      if (index !== work) await onIndex(where, ["read-tree", "-m", "-i", work, index]);
      await onIndex(where, ["update-index", "-q", "--refresh"], { allow: [1] });
    } catch {}
  }
}

/** `left`: the folder it worked in here before, which could not be brought forward and is as it was, or, with `partly`, may
 * not be. */
export interface Placed { how: PlacedHow; folder: string; left?: string; partly?: true }

/** Puts the checkout this move brought in its place, once: asked again, the same answer. Null: none is here whole.
 * `previous`: the folder to bring forward instead, when that loses nothing and none of the `others` works in it. */
export async function place(dataDir: string, botId: string, id: string, previous: string | null, others: ReadProject["others"] = []): Promise<Placed | null> {
  const folder = arrivingDir(dataDir, botId, id), record = await staged(dataDir, botId, id);
  if (!record) return null;
  if (record.placed) return record.placed;
  const top = join(folder, "work"), root = await ownFolders(dataDir, "workspaces", botId, PROJECTS_DIR);
  const done = (placed: Placed) => { writeRecord(folder, { ...record, placed }); return placed; };
  const at = async (path: string) => { const below = join(path, ...record.manifest.inside.split("/")); return record.manifest.inside && (await stat(below).catch(() => null))?.isDirectory() ? below : path; };
  const left: Pick<Placed, "left" | "partly"> = previous !== null && await exists(previous) ? { left: previous } : {};
  previous ??= record.before ?? null;
  if (previous && !record.as) {
    const scratch = await ownFolders(dataDir, "workspaces", botId, PROJECTS_DIR, ARRIVING, id, "compare");
    const how = await forward({ previous, top, manifest: record.manifest, scratch, id, others, begun: record.bringing, begin: (was) => { record.bringing = was; writeRecord(folder, record); } })
      .catch(() => (record.bringing ? "partly" as const : null));
    await rm(scratch, { recursive: true, force: true });
    if (how === "partly") { if (left.left) left.partly = true; }
    else if (how) return done(previous === record.before ? { how: "own", folder: await at(previous) } : { how, folder: previous });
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
