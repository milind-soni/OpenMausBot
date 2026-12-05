// Known open risks: a foreign write racing trustedWrite in the same moment cannot be told apart, and a
// guest-driven shell can still write after the pending window or edit this record (Full access owns the machine).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, opendirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";

export const WORKING_FOLDER_FILES = [".mcp.json", ".claude/settings.json", ".claude/settings.local.json", ".claude/CLAUDE.md"] as const;
export const WORKING_FOLDER_DIRS = [".claude/skills", ".claude/agents", ".claude/commands", ".agents/skills", ".grok/skills"] as const;
const WORKING_FOLDER_TOP = new Map<string, string[]>();
for (const path of [...WORKING_FOLDER_FILES, ...WORKING_FOLDER_DIRS]) {
  const [top, inner] = path.split("/") as [string, string?];
  WORKING_FOLDER_TOP.set(top, [...WORKING_FOLDER_TOP.get(top) ?? [], ...(inner ? [inner] : [])]);
}
/** Read from the working folder and every folder above it (Claude Code's project memory; Codex's AGENTS.md). */
export const ANCESTOR_FILES = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.override.md"] as const;
export const FOLDER_ENTRY_CAP = 200;
const ROOT_ENTRY_CAP = 5_000;

/** A filesystem's clock moves in ticks (about 16 ms on NTFS, a kernel tick on ext4, 2 s on FAT), so two changes inside
 * one tick leave the same mtime and ctime, and what was read at a stamp this recent may be the first of them. Such a
 * read is used but never remembered: the next look reads again, until the clock has moved well past the stamp. A stamp
 * ahead of this clock is never remembered either. */
const RACY_STAMP_MS = 2_000;
/** Each conversation's folder holds about seven listings: a cap below that times the conversations empties the cache before
 * a snapshot ends, and every snapshot reads every folder again. */
const CACHE_CAP = 1_000_000;
const settled = (stat: { mtimeNs: bigint; ctimeNs: bigint }, now: number) =>
  (stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) / 1_000_000n < BigInt(Math.floor(now) - RACY_STAMP_MS);

/** Cached by identity, size and ctime, which no process can set back. */
const contentCache = new Map<string, { key: string; hash: string }>();
function describe(file: string): string | undefined {
  let stat;
  try { stat = lstatSync(file, { bigint: true, throwIfNoEntry: false }); } catch { return undefined; }
  if (!stat) return undefined;
  const link = stat.isSymbolicLink();
  if (!link && !stat.isFile()) return `other:${stat.mode}`;
  const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const cached = contentCache.get(file);
  if (cached?.key === key) return cached.hash;
  const keep = settled(stat, Date.now());
  let hash: string;
  // A link's text is set when it is made and never edited in place.
  if (link) { try { hash = `link:${readlinkSync(file)}`; } catch { return "link:"; } }
  else { try { hash = `file:${createHash("sha256").update(readFileSync(file)).digest("hex")}`; } catch { hash = "file:unreadable"; } }
  if (!keep) { contentCache.delete(file); return hash; }
  if (contentCache.size > CACHE_CAP) contentCache.clear();
  contentCache.set(file, { key, hash });
  return hash;
}

/** Adding, removing or renaming an entry moves a folder's mtime and ctime; editing a file in place does not. */
type Listing = { key: string; names: ReadonlySet<string>; overflow: boolean; link?: true };
const listingCache = new Map<string, Listing>();
function listing(dir: string, cap: number, through = false): Listing | undefined {
  let stat;
  try { stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false }); } catch { return undefined; }
  if (through && stat?.isSymbolicLink()) {
    let real: string;
    try { real = realpathSync(dir); } catch { return undefined; }
    const target = listing(real, cap);
    return target && { ...target, link: true };
  }
  if (!stat?.isDirectory()) return undefined;
  const key = `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const cacheKey = `${cap}\u0000${dir}`;
  const cached = listingCache.get(cacheKey);
  if (cached?.key === key) return cached;
  const keep = settled(stat, Date.now());
  const names = new Set<string>();
  let overflow = false;
  try {
    const handle = opendirSync(dir);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (names.size >= cap) { overflow = true; break; }
        names.add(entry.name);
      }
    } finally {
      handle.closeSync();
    }
  } catch {
    return { key: `${key}:unreadable`, names: new Set(), overflow: true };
  }
  const listed = { key, names, overflow };
  if (!keep) { listingCache.delete(cacheKey); return listed; }
  if (listingCache.size > CACHE_CAP) listingCache.clear();
  listingCache.set(cacheKey, listed);
  return listed;
}

function isLink(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true; } catch { return false; }
}

function fullFolder(dir: string): string {
  const all = listing(dir, Infinity, true);
  if (!all) return "absent";
  const hash = createHash("sha256").update(all.key);
  const stamp = (file: string) => {
    let stat;
    try { stat = lstatSync(file, { bigint: true, throwIfNoEntry: false }); } catch { return "!"; }
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : "-";
  };
  for (const name of [...all.names].sort()) hash.update(`${name}\u0000${stamp(join(dir, name))}\u0000${stamp(join(dir, name, "SKILL.md"))}\n`);
  return hash.digest("hex");
}

/** The skills the harness itself links into a bot's folders, each with where its link points. A bot's turn can't write this
 * record, so a link matching it exactly is the harness's: it says nothing a bot chose, wherever and whenever it appears. */
export interface HarnessSkillLinks {
  /** The bot's own enabled skills. Their folders are the bot's to write, so each one's SKILL.md counts, once. */
  own: ReadonlyMap<string, string>;
  /** Skills brought from the person's computer, kept where no bot's turn can write. */
  imported: ReadonlyMap<string, string>;
}

/** MEMORY.md and memory/**: the only entries the harness writes for the owner (trustedWrite), named relative to the workspace. */
export const isMemoryEntry = (name: string) => name === "MEMORY.md" || name === "memory" || name.startsWith("memory/");

export function workspaceMemoryFiles(workspace: string): Record<string, string> {
  const files: Record<string, string> = {};
  const add = (name: string, file: string) => {
    const described = describe(file);
    if (described !== undefined) files[name] = described;
  };
  add("MEMORY.md", join(workspace, "MEMORY.md"));
  add("memory", join(workspace, "memory"));
  for (const name of [...listing(join(workspace, "memory"), Infinity)?.names ?? []].sort()) if (name !== "log" && name !== "threads") add(`memory/${name}`, join(workspace, "memory", name));
  for (const folder of ["log", "threads"]) {
    add(`memory/${folder}`, join(workspace, "memory", folder));
    for (const name of [...listing(join(workspace, "memory", folder), Infinity)?.names ?? []].sort()) add(`memory/${folder}/${name}`, join(workspace, "memory", folder, name));
  }
  for (const folder of ["memory", "memory/log", "memory/threads"]) if (files[folder]?.startsWith("other:")) delete files[folder];
  return files;
}

export function memoryFiles(workspace: string, workingFolders: readonly string[] = [], alsoAbove: readonly string[] = [], skillLinks?: HarnessSkillLinks): Record<string, string> {
  const files: Record<string, string> = workspaceMemoryFiles(workspace);
  const add = (name: string, file: string) => {
    const described = describe(file);
    if (described !== undefined) files[name] = described;
  };
  const present = (dir: string, wanted: readonly string[], listed = listing(dir, ROOT_ENTRY_CAP)) =>
    listed ? wanted.filter((name) => listed.overflow || listed.names.has(name)) : [];
  const harnessLink = (entry: string, path: string) =>
    [skillLinks?.own.get(entry), skillLinks?.imported.get(entry)].some((target) => target !== undefined && describe(path) === `link:${target}`);
  const capped = (dir: string) => {
    const listed = listing(dir, FOLDER_ENTRY_CAP + (skillLinks ? skillLinks.own.size + skillLinks.imported.size : 0), true);
    if (!listed || listed.link) add(dir, dir);
    if (!listed) return;
    if (listed.overflow) { files[dir] = `overflow:${fullFolder(dir)}`; return; }
    for (const entry of [...listed.names].sort()) {
      // The harness never links through a skills folder that is itself a link.
      if (!listed.link && harnessLink(entry, join(dir, entry))) continue;
      add(join(dir, entry), join(dir, entry));
      add(join(dir, entry, "SKILL.md"), join(dir, entry, "SKILL.md"));
    }
  };
  const listedRoots = new Map<string, Listing>();
  const ancestors = new Set<string>();
  for (const folder of new Set([workspace, ...workingFolders].map((dir) => resolve(dir)))) {
    const top = listing(folder, ROOT_ENTRY_CAP, true);
    if (top) {
      listedRoots.set(folder, top);
      for (const name of present(folder, [...WORKING_FOLDER_TOP.keys()], top)) {
        const path = join(folder, name);
        const wanted = WORKING_FOLDER_TOP.get(name)!;
        if (!wanted.length) { add(path, path); continue; }
        const inner = listing(path, ROOT_ENTRY_CAP);
        if (!inner) add(path, path);
        if (!inner && !isLink(path)) continue;
        for (const entry of inner ? present(path, wanted, inner) : wanted) {
          if ((WORKING_FOLDER_DIRS as readonly string[]).includes(`${name}/${entry}`)) capped(join(path, entry));
          else add(join(path, entry), join(path, entry));
        }
      }
    }
    for (let dir = folder; !ancestors.has(dir); dir = dirname(dir)) {
      ancestors.add(dir);
      if (dirname(dir) === dir) break;
    }
  }
  for (const folder of alsoAbove) {
    for (let dir = resolve(folder); !ancestors.has(dir); dir = dirname(dir)) {
      ancestors.add(dir);
      if (dirname(dir) === dir) break;
    }
  }
  for (const dir of ancestors) {
    const top = listedRoots.get(dir);
    for (const name of top ? present(dir, ANCESTOR_FILES, top) : ANCESTOR_FILES) add(join(dir, name), join(dir, name));
  }
  // Named as the link in the bot's own folder would name it, so a record from before these links stopped counting still
  // matches; under a name of its own if something else stands there, so neither hides the other.
  for (const [name, target] of skillLinks?.own ?? []) {
    const named = join(resolve(workspace), ".claude", "skills", name, "SKILL.md");
    add(files[named] === undefined ? named : `${named}, the skill`, join(target, "SKILL.md"));
  }
  return files;
}

export interface LendingBot {
  id: string;
  cwd?: string | null;
  tasks: readonly { threadId: string; cwd?: string | null }[];
}

/** What one snapshot of a bot's memory reads, as plain data a worker thread can take; null for a bot that is gone. */
export type MemoryInputs = {
  workspace: string;
  workingFolders: string[];
  alsoAbove: string[];
  skillLinks?: { own: [string, string][]; imported: [string, string][] };
} | null;

export function botMemoryInputs(bot: LendingBot | undefined, dirs: { workspace: (botId: string) => string; taskWorkspaces: string; skillLinks?: (botId: string) => HarnessSkillLinks }): MemoryInputs {
  if (!bot) return null;
  const folders = bot.tasks.flatMap((task) => typeof task.cwd === "string" ? [task.cwd] : []);
  const workspace = dirs.workspace(bot.id), workingFolders = [...new Set([...(bot.cwd ? [bot.cwd] : []), ...folders])];
  const links = dirs.skillLinks?.(bot.id);
  return { workspace, workingFolders, alsoAbove: [join(dirs.taskWorkspaces, bot.id)], ...(links ? { skillLinks: { own: [...links.own], imported: [...links.imported] } } : {}) };
}

export function memoryFilesOf(inputs: MemoryInputs): Record<string, string> {
  if (!inputs) return {};
  const links = inputs.skillLinks && { own: new Map(inputs.skillLinks.own), imported: new Map(inputs.skillLinks.imported) };
  return memoryFiles(inputs.workspace, inputs.workingFolders, inputs.alsoAbove, links);
}

export function botMemoryFiles(bot: LendingBot | undefined, dirs: Parameters<typeof botMemoryInputs>[1]): Record<string, string> {
  return memoryFilesOf(botMemoryInputs(bot, dirs));
}

export function fingerprintOf(files: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const name of Object.keys(files).sort()) hash.update(`${name}\u0000${files[name]}\u0000`);
  return hash.digest("hex");
}

function digests(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([name, described]) => [name, createHash("sha256").update(described).digest("hex").slice(0, 24)]));
}

/** `described`: what each entry was read as, kept when a trusted write builds the snapshot after it from this one. */
export type MemorySnapshot = { files: Record<string, string>; hash: string; described?: Record<string, string> };
export const snapshotOf = (files: Record<string, string>, keep = false): MemorySnapshot =>
  ({ files: digests(files), hash: fingerprintOf(files), ...(keep ? { described: files } : {}) });

/** A skill in a bot's own or a conversation's folder. Its going away plants nothing: the harness takes back a link it no
 * longer wants this way, a thread's folder goes with the thread, and older records list the harness's own links. */
const FOLDER_SKILL = /[\\/](?:workspaces[\\/][^\\/]+|task-workspaces[\\/][^\\/]+[\\/][^\\/]+)[\\/]\.(?:claude|agents|grok)[\\/]skills[\\/][^\\/]+(?:[\\/]SKILL\.md)?$/;

export function changedFiles(before: Record<string, string> | undefined, after: Record<string, string>): string[] {
  if (!before) return Object.keys(after).sort();
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((name) => before[name] !== after[name] && !(after[name] === undefined && FOLDER_SKILL.test(name))).sort();
}

const record = z.object({
  trusted: z.string().regex(/^[a-f0-9]{64}$/),
  files: z.record(z.string().max(4096), z.string().regex(/^[a-f0-9]{24}$/)).optional(),
  flagged: z.literal(true).optional(),
  pending: z.literal(true).optional(),
}).strict();
const recordsFile = z.object({
  version: z.literal(1),
  bots: z.record(z.string().max(128), record),
  unknownFlagged: z.union([z.literal(true), z.array(z.string().max(128)).max(100_000)]).optional(),
}).strict();
type Record_ = z.infer<typeof record>;

export type LendingMemoryDeps = {
  file: string;
  knownBots: () => readonly string[];
  log?: (line: string) => void;
  /** A bot just became locked: the owner hears about it, with a way to allow it, instead of finding out when something fails. */
  onLocked?: (botId: string) => void;
} & (
  | { files: (botId: string) => Record<string, string>; inputs?: never; scan?: never }
  /** `scan`: the same snapshot taken off this thread (lending-memory-worker.ts), for the calls that may wait for it. */
  | { inputs: (botId: string) => MemoryInputs; scan?: (inputs: MemoryInputs, opts: { described: boolean }) => Promise<MemorySnapshot>; files?: never }
);

/** One step of a call: what it answers once given each snapshot it asks for, `cached` when one taken this tick will do.
 * `optional`: the call is done without it rather than read it on the calling thread. */
type Ask = { cached: boolean; optional?: true; described?: true };
type Step<R> = Generator<Ask, R, MemorySnapshot>;

export function createLendingMemory(deps: LendingMemoryDeps) {
  const { file, knownBots, log = () => {}, onLocked } = deps;
  const read = (botId: string) => deps.files ? deps.files(botId) : memoryFilesOf(deps.inputs(botId));
  let bots: { [botId: string]: Record_ } = {};
  // Fail closed: a damaged, linked or oversized record flags every bot that existed when it was found.
  let unknownFlagged = new Set<string>();
  // Read on first use, when the fleet it may need to name exists.
  let loaded = false;
  const load = () => {
    if (loaded) return;
    loaded = true;
    if (!existsSync(file)) return;
    let damaged = false;
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32_000_000) throw new Error("unsafe record");
      const parsed = recordsFile.parse(JSON.parse(readFileSync(file, "utf8")));
      bots = parsed.bots;
      if (parsed.unknownFlagged === true) damaged = true;
      else unknownFlagged = new Set(parsed.unknownFlagged ?? []);
    } catch {
      bots = {};
      damaged = true;
    }
    if (damaged) {
      unknownFlagged = new Set(knownBots().filter((botId) => !bots[botId]));
      log("lending: the record of bots' memory could not be read; every bot's memory needs the owner's review before it can use the lent Mac");
      try { save(); } catch {}
    }
  };
  const save = () => writeFileAtomic(file, JSON.stringify({ version: 1, bots, ...(unknownFlagged.size ? { unknownFlagged: [...unknownFlagged] } : {}) }), { mode: 0o600 });
  const set = (botId: string, next: Record_) => {
    const before = JSON.stringify(bots[botId] ?? null);
    bots = { ...bots, [botId]: next };
    const known = unknownFlagged.delete(botId);
    if (known || JSON.stringify(next) !== before) save();
  };
  let readHere = 0;
  const memo = new Map<string, MemorySnapshot>();
  /** Bots whose latest snapshot this tick is the one prime() read for the checks that follow it. */
  const primed = new Set<string>();
  const remember = (botId: string, snap: MemorySnapshot) => {
    if (!memo.size) setImmediate(() => { memo.clear(); primed.clear(); });
    memo.set(botId, snap);
    primed.delete(botId);
    return snap;
  };
  const fresh = (botId: string) => { readHere++; return remember(botId, snapshotOf(read(botId), true)); };
  /** The snapshot after a trusted write: MEMORY.md and memory/** read again here, at once, and every other entry as it was
   * before the write, which writes nothing else. Security invariant: whatever someone else changes outside memory while
   * the write runs, or while a snapshot after it would have waited for the worker, is never adopted as the owner's. */
  const writtenOver = (botId: string, before: Record<string, string>) => {
    const inputs = deps.files ? undefined : deps.inputs(botId);
    const memory = deps.files ? deps.files(botId) : inputs ? workspaceMemoryFiles(inputs.workspace) : {};
    const files = Object.fromEntries([
      ...Object.entries(before).filter(([name]) => !isMemoryEntry(name)),
      ...Object.entries(memory).filter(([name]) => isMemoryEntry(name)),
    ]);
    memo.delete(botId);
    primed.delete(botId);
    return snapshotOf(files);
  };
  const now = (botId: string, cached = false) => (cached && memo.get(botId)) || fresh(botId);
  const first = (botId: string, current: MemorySnapshot, pending: boolean): Record_ =>
    ({ trusted: current.hash, files: current.files, ...(unknownFlagged.has(botId) ? { flagged: true as const } : {}), ...(pending ? { pending: true as const } : {}) });
  const needs = (botId: string) => bots[botId]?.flagged === true || (!bots[botId] && unknownFlagged.has(botId));
  /** What was trusted is still what's there, whichever way either side was fingerprinted. */
  const unchanged = (current: Record_, snap: MemorySnapshot) =>
    snap.hash === current.trusted || (current.files !== undefined && changedFiles(current.files, snap.files).length === 0);

  function* noteForeignTurn(botId: string): Step<void> {
    load();
    const current = bots[botId];
    if (!current) { set(botId, first(botId, yield { cached: false }, true)); return; }
    if (current.flagged || current.pending) { if (!current.pending) set(botId, { ...current, pending: true }); return; }
    const snap = yield { cached: false };
    set(botId, { trusted: snap.hash, files: snap.files, pending: true });
  }
  function* reconcile(botId: string, foreignRunning: boolean, cached: boolean): Step<{ changedBySomeoneElse: boolean }> {
    load();
    const current = bots[botId];
    // A locked bot stays locked whatever is there now: the snapshot prime() just read stands for the one this would read.
    if (current?.flagged && primed.has(botId)) return { changedBySomeoneElse: true };
    // Clearing "pending" ends a judgement: never on a reused snapshot.
    const snap = yield { cached: cached && !(current?.pending && !foreignRunning) };
    if (!current) { const created = first(botId, snap, foreignRunning); set(botId, created); return { changedBySomeoneElse: created.flagged === true }; }
    if (current.flagged) return { changedBySomeoneElse: true };
    if (current.pending && !unchanged(current, snap)) {
      log(`lending: memory of bot ${botId} changed while a conversation the owner did not write was running; its turns cannot use the lent Mac until the owner reviews it`);
      set(botId, { ...current, flagged: true });
      if (onLocked) queueMicrotask(() => onLocked(botId));
      return { changedBySomeoneElse: true };
    }
    if (snap.hash !== current.trusted || (current.pending && !foreignRunning)) {
      set(botId, { trusted: snap.hash, files: snap.files, ...(current.pending && foreignRunning ? { pending: true as const } : {}) });
    }
    return { changedBySomeoneElse: false };
  }
  function* reviewInfo(botId: string): Step<{ needed: boolean; token: string; changed: string[] }> {
    load();
    const snap = yield { cached: true };
    return { needed: needs(botId), token: snap.hash, changed: changedFiles(bots[botId]?.files, snap.files) };
  }
  function* review(botId: string, foreignRunning: boolean, token: string): Step<{ ok: boolean }> {
    load();
    const snap = yield { cached: false };
    if (token !== snap.hash) return { ok: false };
    set(botId, { trusted: snap.hash, files: snap.files, ...(foreignRunning ? { pending: true as const } : {}) });
    return { ok: true };
  }
  function* trustedWrite<T>(botId: string, write: () => T): Step<T> {
    load();
    const current = bots[botId];
    const before = yield { cached: false, described: true };
    const result = write();
    const after = writtenOver(botId, before.described ?? read(botId));
    if (!current) set(botId, first(botId, after, false));
    else if (!current.flagged && unchanged(current, before)) set(botId, { ...current, trusted: after.hash, files: after.files });
    return result;
  }

  // Every call on a bot takes effect in the order it was made. One that waits for its snapshots holds back the bot's later
  // calls; a call that answers at once first finishes those still waiting, reading their snapshots here.
  // A call made from inside one still running (a write it makes for the owner) answers in the middle of it, as it always did.
  const waiting = new Map<string, { start: () => void; finish: () => void; running: () => boolean }[]>();
  const settle = (botId: string) => { for (let queue = waiting.get(botId); queue?.length && !queue[0]!.running();) queue[0]!.finish(); };
  const at = <R>(botId: string, step: Step<R>): R => {
    settle(botId);
    let next = step.next();
    while (!next.done) next = step.next(now(botId, next.value.cached));
    return next.value;
  };
  const later = <R>(botId: string, step: Step<R>): Promise<R> => new Promise<R>((resolve, reject) => {
    const scan = deps.scan;
    let started = false, ended = false, running = false, ticket = 0;
    const queue = waiting.get(botId) ?? [];
    waiting.set(botId, queue);
    const end = () => {
      ended = true;
      queue.shift();
      if (!queue.length) { waiting.delete(botId); return; }
      const following = queue[0]!;
      queueMicrotask(() => following.start());
    };
    const run = (resume: () => IteratorResult<Ask, R>, here: boolean) => {
      started = true;
      running = true;
      ticket++;
      let next: IteratorResult<Ask, R> | undefined, failure: { error: unknown } | undefined;
      try {
        next = resume();
        while (!next.done) {
          const memoed = next.value.cached ? memo.get(botId) : undefined;
          if (!memoed && (here || !scan) && next.value.optional) { next = step.return(undefined as R); continue; }
          if (memoed || here || !scan) { next = step.next(memoed ?? fresh(botId)); continue; }
          const mine = ticket, inputs = deps.inputs!(botId), { optional, described } = next.value;
          const resumeWith = (resume: () => IteratorResult<Ask, R>) => { if (!ended && mine === ticket) run(resume, false); };
          // A scan that fails is read here instead: never taken as nothing having changed.
          scan(inputs, { described: described === true }).then((snap) => resumeWith(() => step.next(remember(botId, snap))), (error: Error) => {
            log(`lending: a memory snapshot could not be read in its worker (${error.message})${optional ? "" : "; reading it on the server's thread"}`);
            resumeWith(optional ? () => step.return(undefined as R) : () => step.next(fresh(botId)));
          });
          return;
        }
      } catch (error) {
        failure = { error };
      } finally {
        running = false;
      }
      end();
      if (failure || !next?.done) reject(failure?.error);
      else resolve(next.value);
    };
    queue.push({
      start: () => { if (!started && !ended) run(() => step.next(), false); },
      finish: () => { if (!ended) run(started ? () => step.next(fresh(botId)) : () => step.next(), true); },
      running: () => running,
    });
    if (queue.length === 1) queue[0]!.start();
  });

  return {
    noteForeignTurn(botId: string): void { at(botId, noteForeignTurn(botId)); },
    /** The same, its snapshot read off this thread when a `scan` is given: settled before a turn it notes may act. */
    noteForeignTurnLater(botId: string): Promise<void> { return later(botId, noteForeignTurn(botId)); },
    reconcile(botId: string, foreignRunning: boolean, opts: { cached?: boolean } = {}): { changedBySomeoneElse: boolean } {
      return at(botId, reconcile(botId, foreignRunning, opts.cached === true));
    },
    reconcileLater(botId: string, foreignRunning: boolean): Promise<{ changedBySomeoneElse: boolean }> {
      return later(botId, reconcile(botId, foreignRunning, false));
    },
    /** Waits for this bot's calls, then takes a snapshot off this thread that a cached reconcile in the same tick reuses. */
    prime(botId: string): Promise<void> {
      return later(botId, (function* (): Step<void> { yield { cached: false, optional: true }; primed.add(botId); })());
    },
    reviewInfo(botId: string): { needed: boolean; token: string; changed: string[] } { return at(botId, reviewInfo(botId)); },
    needsReview(botId: string): boolean { settle(botId); load(); return needs(botId); },
    review(botId: string, foreignRunning: boolean, token: string): { ok: boolean } { return at(botId, review(botId, foreignRunning, token)); },
    trustedWrite<T>(botId: string, write: () => T): T { return at(botId, trustedWrite(botId, write)); },
    /** The same, the write made once the snapshot before it is read off this thread. */
    trustedWriteLater<T>(botId: string, write: () => T): Promise<T> { return later(botId, trustedWrite(botId, write)); },
    forget(botId: string) {
      settle(botId);
      load();
      memo.delete(botId);
      const known = unknownFlagged.delete(botId);
      if (bots[botId]) { const next = { ...bots }; delete next[botId]; bots = next; save(); } else if (known) save();
    },
    /** Snapshots read on the calling thread so far. */
    readHere: () => readHere,
  };
}
