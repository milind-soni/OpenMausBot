// Reading the Git project a bot works in, so a move can take it along: its commit with the history behind it, what is
// staged, and what is edited or new. The project's folder is never written to and nothing of it is run: every command that
// touches its files works in a repository of the move's own (`scratch`), which borrows the project's objects and a copy of
// its index. The project's settings are read as data, and only those that say how files are spelled are used.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, open, readdir, readFile, realpath, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

import { IN_PROGRESS } from "../git/working-copy-state.ts";
import { git, gitState, GitFailed, parts, readConfig, text, TooMuch, type GitWhere } from "./git.ts";
import { CodeStays, collision, envPath, linkStaysInside, plainRemote, portablePath, projectName, safeRef } from "./rules.ts";

const MB = 1024 * 1024;
/** The most of one project a move takes along: its history packed, its edited and new files, everything checked out, and
 * its files by count (a workspace backup holds 100,000 files in all). */
export const CODE_LIMITS = Object.freeze({ pack: 500 * MB, changed: 500 * MB, unpacked: 2_048 * MB, files: 20_000 });
export type CodeLimits = { [key in keyof typeof CODE_LIMITS]: number };
const TIME_MS = 10 * 60_000;

const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const remote = z.string().regex(/^[A-Za-z0-9][\w.-]{0,63}$/u);
/** What arrives beside the pack: everything a checkout needs that is not an object. */
export const manifestSchema = z.object({
  v: z.literal(1), name: z.string().min(1).max(64), format: z.enum(["sha1", "sha256"]), tip: oid,
  /** Null: the project is at a commit and on no branch. */
  branch: z.string().max(200).nullable(),
  index: oid, work: oid,
  /** The commits whose parents stay behind, as in a shallow clone. */
  shallow: z.array(oid).max(50_000),
  remotes: z.array(z.object({ name: remote, url: z.string().max(2_000) })).max(20),
  tracked: z.array(z.object({ remote, branch: z.string().max(200), oid })).max(60),
  upstream: z.object({ remote, branch: z.string().max(200) }).nullable(),
  /** The bot's folder inside the project; empty for the project itself. */
  inside: z.string().max(4_096),
  files: z.number().int().min(0), bytes: z.number().int().min(0),
});
export type Manifest = z.infer<typeof manifestSchema>;

/** What the place the bot goes to says of itself, before anything is read for it. */
export const thereSchema = z.object({
  git: z.enum(["ok", "missing", "old"]), ignoresCase: z.boolean(),
  /** How long a file's path inside the project can be there. */
  pathRoom: z.number().int(), freeBytes: z.number().nullable(),
  /** The commit the bot's last checkout there is at, and the commits its history begins with. */
  tip: oid.nullable(), branch: z.string().max(200).nullable(), roots: z.array(oid).max(20),
});
export type There = z.infer<typeof thereSchema>;

export interface Project {
  manifest: Manifest;
  top: string;
  /** Where the project's own objects and refs are. */
  gitDir: string;
  /** Works in the scratch repository, over the project's files. */
  where: GitWhere & { workTree: string };
  /** The project's own settings, as data. */
  settings: Map<string, string[]>;
  /** Only part of its files is checked out. */
  partly: boolean;
  /** About how large its pack is. */
  weighs: number;
}

export const inside = (folder: string, path: string): boolean => { const at = relative(folder, path); return at === "" || (at !== ".." && !at.startsWith(`..${sep}`) && !isAbsolute(at)); };
const real = async (path: string) => realpath(path).catch(() => null);

/** A project's top folder and where its Git data is, found without running anything there. Null: not in a Git project. */
export async function locate(folder: string): Promise<{ top: string; gitDir: string; commonDir: string } | null> {
  const start = await real(folder);
  if (!start) return null;
  for (let top = start; ; top = dirname(top)) {
    const dot = join(top, ".git"), info = await lstat(dot).catch(() => null);
    if (!info) { if (dirname(top) === top) return null; continue; }
    let gitDir = dot, commonDir = dot;
    if (info.isFile() && info.size < 8_192) {
      // A worktree of another checkout, and nothing else a `.git` file can name: its data says it belongs to this folder,
      // and lies where that checkout keeps its worktrees.
      const named = /^gitdir: (.+?)\s*$/u.exec(await readFile(dot, "utf8"))?.[1];
      const kept = named ? await real(resolve(top, named)) : null;
      const back = kept ? await readFile(join(kept, "gitdir"), "utf8").catch(() => "") : "";
      const common = kept ? await readFile(join(kept, "commondir"), "utf8").catch(() => "") : "";
      if (!kept || !back.trim() || !common.trim() || await real(resolve(kept, back.trim())) !== dot) throw new CodeStays("layout");
      commonDir = (await real(resolve(kept, common.trim()))) ?? "";
      if (dirname(dirname(kept)) !== commonDir || basename(dirname(kept)) !== "worktrees") throw new CodeStays("layout");
      gitDir = kept;
    } else if (!info.isDirectory()) throw new CodeStays("layout");
    await ownData(gitDir, commonDir);
    return { top, gitDir, commonDir };
  }
}

/** Security: the Git data is in its own folder. Links in it, and object stores it borrows, could name another project's. */
async function ownData(gitDir: string, commonDir: string): Promise<void> {
  const plain = async (path: string, needed: boolean, folder = false) => {
    const info = await lstat(path).catch(() => null);
    if (info ? (folder ? !info.isDirectory() : !info.isFile()) : needed) throw new CodeStays("layout");
    return info !== null;
  };
  await plain(join(gitDir, "HEAD"), true);
  const objects = join(commonDir, "objects");
  await plain(objects, true, true);
  if (await lstat(join(objects, "info", "alternates")).catch(() => null)) throw new CodeStays("layout");
  for (const path of [join(gitDir, "index"), join(commonDir, "packed-refs"), join(commonDir, "shallow"), join(commonDir, "config")]) await plain(path, false);
  for (const folder of [objects, join(objects, "pack")]) {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) if (entry.isSymbolicLink()) throw new CodeStays("layout");
  }
}

const last = (settings: Map<string, string[]>, key: string) => settings.get(key)?.at(-1);
const yes = (value: string | undefined) => value !== undefined && /^(?:true|yes|on|1)$/iu.test(value);

/** The settings that say how this computer spells files, as overrides: line endings, the executable bit, links, names. */
export function spelling(settings: Map<string, string[]>): string[] {
  const kept = ["core.autocrlf", "core.eol", "core.filemode", "core.symlinks", "core.ignorecase", "core.precomposeunicode"];
  return kept.flatMap((key) => { const value = last(settings, key); return value === undefined ? [] : [`${key}=${value}`]; });
}
/** The person's own file of ignored names or attributes. */
export function personFile(settings: Map<string, string[]>, key: string, name: string): string {
  const set = last(settings, key);
  if (set) return set.replace(/^~(?=\/)/u, homedir());
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", name);
}

export const copyIfThere = async (from: string, to: string) => {
  const info = await lstat(from).catch(() => null);
  if (!info?.isFile()) return;
  await copyFile(from, to);
  await chmod(to, 0o600);
  // Git reads a file again when it may have changed in the moment its index was written, which it tells by the index's own
  // time. A copy's would be later, and such an edit unseen: the copy is older than the index, by whole seconds, as disks
  // and releases of Git differ in how finely they tell time.
  const old = Math.max(1, Math.floor(info.mtimeMs / 1_000) - 2);
  await utimes(to, old, old);
  if ((await lstat(to)).mtimeMs > info.mtimeMs) throw new Error("this disk does not keep the time of a file");
};

/** The object a file's bytes are, as they are; null when there is no plain file. */
async function bytesOf(path: string, format: string): Promise<string | null> {
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile()) return null;
  const hash = createHash(format).update(`blob ${info.size}\0`);
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** The files of `where` that are not what its index says. `kept`: those Git takes for edited, as it would write them
 * another way by now (a committed CRLF its attributes say is LF), while they are to the byte what was committed. */
export async function edits(where: GitWhere & { workTree: string }, format: string): Promise<{ edited: string[]; kept: Array<{ mode: string; id: string; path: string }> }> {
  await git(where, ["update-index", "-q", "--refresh"], { allow: [1] });
  const edited: string[] = [], kept: Array<{ mode: string; id: string; path: string }> = [];
  const listed = parts(await git(where, ["diff-files", "--no-abbrev", "-z"]));
  for (let at = 0; at + 1 < listed.length; at += 2) {
    const [was = "", now, id = ""] = listed[at]!.split(" "), mode = was.slice(1), path = listed[at + 1]!;
    if (mode === now && await bytesOf(join(where.workTree, path), format) === id) kept.push({ mode, id, path }); else edited.push(path);
  }
  return { edited, kept };
}

export interface ReadProject {
  /** The bot's working folder. */
  folder: string;
  /** An empty folder of the move's own. */
  scratch: string;
  there: There;
  /** The working folders of everyone else here, by name. */
  others?: ReadonlyArray<{ name: string; folder: string }>;
  limits?: CodeLimits;
  home?: string;
  /** Reads what is there and nothing more: for a project that is compared, not carried. */
  compare?: boolean;
}

/** The project the bot works in, read whole, or why its code stays (`CodeStays`). */
export async function readProject(input: ReadProject): Promise<Project> {
  try { return await read(input); }
  catch (error) {
    if (error instanceof CodeStays) throw error;
    if (error instanceof TypeError && (error as NodeJS.ErrnoException).code === "ERR_ENCODING_INVALID_ENCODED_DATA") throw new CodeStays("names", { file: "?" });
    throw new CodeStays("unread", {}, error instanceof Error ? error.message : String(error));
  }
}

async function read({ folder, scratch, there, others = [], limits = CODE_LIMITS, home = homedir(), compare = false }: ReadProject): Promise<Project> {
  const found = await locate(folder);
  if (!found) throw new CodeStays("none");
  const { top, gitDir, commonDir } = found;
  if (inside(top, (await real(home)) ?? home)) throw new CodeStays("home");
  for (const other of others) {
    const at = await real(other.folder);
    if (at && inside(top, at)) throw new CodeStays("shared", { other: other.name });
  }
  const here = await gitState();
  if (here !== "ok") throw new CodeStays("git");
  if (there.git !== "ok") throw new CodeStays("gitThere");
  for (const [file] of IN_PROGRESS) if (await lstat(join(gitDir, file)).catch(() => null)) throw new CodeStays("busy");

  const until = Date.now() + TIME_MS;
  const source: GitWhere = { cwd: top, gitDir, until };
  const tipOf = await git(source, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { allow: [1, 128] });
  if (tipOf.exit !== 0) throw new CodeStays("none");
  const tip = text(tipOf), settings = await readConfig(source);
  if (yes(last(settings, "core.bare")) || settings.has("core.worktree")) throw new CodeStays("layout");
  const format = text(await git(source, ["rev-parse", "--show-object-format"]));
  const onBranch = await git(source, ["symbolic-ref", "-q", "HEAD"], { allow: [1] });
  const branch = onBranch.exit === 0 ? text(onBranch).replace(/^refs\/heads\//u, "") : null;
  if (branch !== null && !safeRef(branch)) throw new CodeStays("names", { file: branch });

  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const own = join(scratch, "git");
  await git({ cwd: scratch, until }, ["init", "-q", "--bare", "--template=", `--object-format=${format}`, own]);
  await mkdir(join(own, "objects", "info"), { recursive: true });
  await mkdir(join(own, "info"), { recursive: true });
  const objects = join(commonDir, "objects");
  if (/[\n"]/u.test(objects)) throw new CodeStays("layout");
  const made = join(own, "made");
  await mkdir(join(made, "pack"), { recursive: true });
  await writeFile(join(own, "objects", "info", "alternates"), `${[objects, made].map((path) => `${path.replaceAll("\\", "/")}\n`).join("")}`);
  await copyIfThere(join(gitDir, "index"), join(own, "index"));
  for (const name of await readdir(gitDir)) if (/^sharedindex\.[0-9a-f]+$/u.test(name)) await copyIfThere(join(gitDir, name), join(own, name));
  for (const name of ["exclude", "attributes"]) await copyIfThere(join(commonDir, "info", name), join(own, "info", name));
  await copyIfThere(join(commonDir, "shallow"), join(own, "shallow"));
  const where = { cwd: top, gitDir: own, workTree: top, until,
    config: [...spelling(settings), `core.excludesFile=${personFile(settings, "core.excludesfile", "ignore")}`, `core.attributesFile=${personFile(settings, "core.attributesfile", "attributes")}`] };

  const entries = parts(await git(where, ["ls-files", "-s", "-v", "-z"])).map((line) => {
    const match = /^(\S) (\d{6}) ([0-9a-f]+) (\d)\t(.+)$/su.exec(line);
    if (!match) throw new Error("unexpected index listing");
    return { tag: match[1]!, mode: match[2]!, id: match[3]!, stage: match[4]!, path: match[5]! };
  });
  if (entries.some((entry) => entry.stage !== "0")) throw new CodeStays("busy");
  if (entries.some((entry) => entry.mode === "160000")) throw new CodeStays("submodules");
  const fresh = parts(await git(where, ["ls-files", "-o", "--exclude-standard", "-z"]));
  // An untracked repository is listed as a folder, never by its files.
  if (fresh.some((path) => path.endsWith("/"))) throw new CodeStays("submodules");
  if (entries.length + fresh.length > limits.files) throw new CodeStays("tooMany", { count: String(entries.length + fresh.length), limit: String(limits.files) });

  // What Git was told not to look at is looked at here: a file it hides may hold the bot's work.
  const hidden: string[] = [];
  let partly = yes(last(settings, "core.sparsecheckout"));
  for (const entry of entries) {
    if (!/^[a-zS]$/u.test(entry.tag)) continue;
    if (entry.tag.toUpperCase() === "S" && !(await lstat(join(top, entry.path)).catch(() => null))) partly = true;
    else hidden.push(entry.path);
  }
  if (hidden.length) for (const flag of ["--no-skip-worktree", "--no-assume-unchanged"]) await git(where, ["update-index", flag, "-z", "--stdin"], { input: hidden.join("\0") });

  const committed = parts(await git(source, ["ls-tree", "-r", "-z", "--name-only", tip]));
  if (!compare && committed.some(envPath)) throw new CodeStays("env", { file: committed.find(envPath)! });
  const everything = [...new Set([...entries.map((entry) => entry.path), ...fresh])];
  const filtered = everything.length ? parts(await git(where, ["check-attr", "-z", "--stdin", "filter"], { input: `${everything.join("\0")}\0` })) : [];
  for (let at = 2; at < filtered.length; at += 3) if (!["unspecified", "unset"].includes(filtered[at]!)) throw new CodeStays("filters");

  const { edited, kept } = await edits(where, format);
  let changed = 0;
  for (const path of new Set([...edited, ...fresh])) if (!envPath(path)) changed += (await lstat(join(top, path)).catch(() => null))?.size ?? 0;
  if (changed > limits.changed) throw new CodeStays("tooMuch", sizes(changed, limits.changed));

  // Never hashed into the scratch, which holds only what may travel. A comparison leaves them out the same way.
  const secret = everything.filter((path) => envPath(path) && !committed.includes(path));
  if (secret.length > 1_000) throw new CodeStays("env", { file: secret[0]! });
  const staged = new Set(entries.map((entry) => entry.path));
  const unstage = secret.filter((path) => staged.has(path));
  if (unstage.length) await git(where, ["update-index", "--force-remove", "-z", "--stdin"], { input: unstage.join("\0") });
  // Git marks an object it would write again as used just now, in the project's own store too. So what is written is written
  // where only this move's objects are, beside the few it reads for it: how an edited file ended its lines before.
  const writes: GitWhere = { ...where, env: { GIT_OBJECT_DIRECTORY: made } }, read = new Set(edited);
  const olds = entries.filter((entry) => read.has(entry.path) || entry.path.split("/").at(-1) === ".gitattributes").map((entry) => entry.id);
  if (olds.length) await git(where, ["pack-objects", "-q", join(made, "pack", "pack")], { input: `${[...new Set(olds)].join("\n")}\n` });
  const index = text(await git(writes, ["write-tree", "--missing-ok"]));
  await git(writes, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: [":(top)", ...secret.map((path) => `:(top,exclude,literal)${path}`)].join("\0") });
  const still = kept.filter((entry) => !secret.includes(entry.path));
  if (still.length) await git(writes, ["update-index", "-z", "--index-info"], { input: still.map(({ mode, id, path }) => `${mode} ${id}\t${path}\0`).join("") });
  const work = text(await git(writes, ["write-tree", "--missing-ok"]));

  const files = await listTree(where, work), unpacked = files.reduce((sum, entry) => sum + entry.size, 0);
  if (!compare) {
    await assertTree(where, [...await listTree(where, index), ...files], there);
    if (unpacked > limits.unpacked) throw new CodeStays("tooMuch", sizes(unpacked, limits.unpacked));
    if (there.freeBytes !== null && there.freeBytes < unpacked * 2) throw new CodeStays("noRoom");
    if (there.tip && there.branch === branch && there.roots.length) {
      // Commits this side lacks count only in the same project: one that begins with a commit this one has.
      const [at, ...roots] = text(await git(where, ["cat-file", "--batch-check"], { input: [there.tip, ...there.roots].map((id) => `${id}\n`).join("") })).split("\n").map((line) => !line.endsWith(" missing"));
      if (!at && roots.some(Boolean)) throw new CodeStays("ahead", { branch: branch ?? "" });
    }
  }

  const remotes = remotesIn(settings), tracked: Manifest["tracked"] = [];
  const follows = branch === null ? null : { remote: last(settings, `branch.${branch}.remote`) ?? "", branch: (last(settings, `branch.${branch}.merge`) ?? "").replace(/^refs\/heads\//u, "") };
  const upstream = follows && remotes.some((entry) => entry.name === follows.remote) && safeRef(follows.branch) ? follows : null;
  const refs = compare ? [] : text(await git(source, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"])).split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string]);
  const { shallow, weighs } = compare ? { shallow: [], weighs: 0 } : await cut({ where, own, tip, refs: refs.map(([, at]) => at), limits });
  for (const entry of remotes) {
    for (const name of new Set([upstream?.remote === entry.name ? upstream.branch : "", branch ?? "", "main", "master"])) {
      const at = name ? refs.find(([ref]) => ref === `refs/remotes/${entry.name}/${name}`)?.[1] : undefined;
      if (at && tracked.length < 60 && safeRef(name) && (await git(where, ["merge-base", "--is-ancestor", at, tip], { allow: [1, 128] })).exit === 0) tracked.push({ remote: entry.name, branch: name, oid: at });
    }
  }
  const at = relative(top, (await real(folder))!).split(sep).join("/");
  return { top, gitDir, where, settings, partly, weighs: weighs + changed, manifest: { v: 1, name: projectName(basename(top)), format: format === "sha256" ? "sha256" : "sha1", tip, branch, index, work, shallow, remotes, tracked, upstream, inside: at,
    files: files.length, bytes: unpacked } };
}

const HISTORY_MS = 5_000;

/** What a step's one line has room for, of names in older commits. */
const NAMES_ROOM = 160;
const shorter = (path: string) => (path.length > 80 ? `${path.slice(0, 30)}\u2026${path.slice(-49)}` : path);
/** These names in one line, always in the same order: one that joins them later changes the line, though it may only count
 * those there is no room for. */
function namesLine(paths: Iterable<string>): string {
  const [first = "", ...rest] = [...paths].sort();
  let said = shorter(first), more = rest.length;
  for (const path of rest) {
    if (said.length + path.length + 2 > NAMES_ROOM) break;
    said += `, ${path}`;
    more--;
  }
  return more ? `${said} +${more}` : said;
}

/** The environment files in the older commits that go along, which leave with them; null when there is none, and undefined
 * when there are too many commits to tell in this time. */
export async function secretInHistory({ manifest, where }: Project, limitMs = HISTORY_MS): Promise<string | null | undefined> {
  try {
    // Every name it ever added: asking Git for the few that matter takes it several times as long.
    const named = await git({ ...where, until: Math.min(where.until, Date.now() + limitMs) }, ["log", "--format=", "--name-only", "-z", "--no-renames", "--diff-filter=AT", "--diff-merges=first-parent", manifest.tip]);
    // As text, whatever it was written in: these names go nowhere.
    const found = new Set(named.out.toString("utf8").split("\0").filter((path) => path && envPath(path)));
    return found.size ? namesLine(found) : null;
  } catch { return undefined; }
}

export const sizes = (size: number, limit: number) => ({ size: `${Math.max(1, Math.round(size / MB))} MB`, limit: `${Math.round(limit / MB)} MB` });

function remotesIn(settings: Map<string, string[]>): Manifest["remotes"] {
  const found: Manifest["remotes"] = [];
  for (const [key, values] of settings) {
    const name = /^remote\.(.+)\.url$/su.exec(key)?.[1], url = plainRemote(values[0] ?? "");
    if (name && url && remote.safeParse(name).success && !found.some((entry) => entry.name.toLowerCase() === name.toLowerCase()) && found.length < 20) found.push({ name, url });
  }
  return found;
}

export interface TreeEntry { mode: string; id: string; size: number; path: string }

export async function listTree(where: GitWhere, tree: string): Promise<TreeEntry[]> {
  return parts(await git(where, ["ls-tree", "-r", "-l", "-z", tree])).map((line) => {
    const match = /^(\d{6}) \w+ ([0-9a-f]+) +(\d+|-)\t(.+)$/su.exec(line);
    if (!match) throw new Error("unexpected tree listing");
    return { mode: match[1]!, id: match[2]!, size: match[3] === "-" ? 0 : Number(match[3]), path: match[4]! };
  });
}

/** Every name, kind of file and link of these files is one the place they go to can hold, and none leads out of the project. */
export async function assertTree(where: GitWhere, entries: readonly TreeEntry[], there: Pick<There, "ignoresCase" | "pathRoom">): Promise<void> {
  for (const { mode, path } of entries) {
    if (mode === "160000") throw new CodeStays("submodules");
    if (!["100644", "100755", "120000"].includes(mode)) throw new CodeStays("unread", {}, `a file of kind ${mode}`);
    if (!portablePath(path) || Buffer.byteLength(path) > there.pathRoom) throw new CodeStays("names", { file: path });
  }
  const mixed = there.ignoresCase ? collision(new Set(entries.map((entry) => entry.path))) : null;
  if (mixed) throw new CodeStays("names", { file: mixed });
  const links = new Map(entries.filter((entry) => entry.mode === "120000").map((entry) => [`${entry.id}\0${entry.path}`, entry]));
  if (!links.size) return;
  const listed = [...links.values()], read = (await git(where, ["cat-file", "--batch"], { input: listed.map((entry) => `${entry.id}\n`).join("") })).out;
  let at = 0;
  for (const { path } of listed) {
    const line = read.indexOf(10, at), size = Number(read.subarray(at, line).toString("utf8").split(" ")[2]);
    if (!Number.isSafeInteger(size)) throw new Error("a link could not be read");
    if (!linkStaysInside(path, read.subarray(line + 1, line + 1 + size).toString("utf8"))) throw new CodeStays("links", { file: path });
    at = line + 1 + size + 1;
  }
}

/** Where the history is cut so it fits: nowhere, or at the commits a remote already has. The scratch's own `shallow` file
 * says the same from then on, so everything read after it stops there too. */
async function cut({ where, own, tip, refs, limits }: { where: GitWhere; own: string; tip: string; refs: string[]; limits: CodeLimits }): Promise<{ shallow: string[]; weighs: number }> {
  const size = async () => Number(text(await git(where, ["rev-list", "--objects", "--disk-usage", tip])));
  const ends = async () => {
    const kept = await readFile(join(own, "shallow"), "utf8").then((said) => said.split("\n").filter(Boolean), () => [] as string[]);
    if (!kept.length) return [];
    const commits = new Set(text(await git(where, ["rev-list", tip])).split("\n"));
    return kept.filter((commit) => commits.has(commit));
  };
  const whole = await size();
  if (whole <= limits.pack) return { shallow: await ends(), weighs: whole };
  const listed = text(await git(where, ["rev-list", "--boundary", "--stdin"], { input: `${tip}\n${[...new Set(refs)].map((ref) => `^${ref}\n`).join("")}` })).split("\n").filter(Boolean);
  // Nothing listed: a remote has the current commit itself.
  const boundary = listed.length ? listed.filter((line) => line.startsWith("-")).map((line) => line.slice(1)) : [tip];
  if (!boundary.length) throw new CodeStays("tooLarge", sizes(whole, limits.pack));
  await writeFile(join(own, "shallow"), `${[...new Set([...await ends(), ...boundary])].join("\n")}\n`);
  const left = await size();
  if (left > limits.pack) throw new CodeStays("tooLarge", sizes(left, limits.pack));
  return { shallow: await ends(), weighs: left };
}

export interface Packed { size: number; sha256: string }

/** Writes what the manifest names, and nothing else, as one pack. */
export async function packProject({ manifest, where }: Project, file: string, limits: CodeLimits = CODE_LIMITS): Promise<Packed> {
  try {
    const { size, sha256 } = await git(where, ["pack-objects", "--revs", "--stdout", "-q", "--delta-base-offset"], { input: `${manifest.tip}\n${manifest.index}\n${manifest.work}\n`, into: { file, max: limits.pack } });
    const handle = await open(file, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
    return { size, sha256 };
  } catch (error) {
    if (error instanceof TooMuch) throw new CodeStays("tooLarge", sizes(limits.pack * 1.01, limits.pack));
    throw error instanceof GitFailed ? new CodeStays("unread", {}, error.message) : error;
  }
}
