// A move's bot files: each bot's own folder (workspaces/<bot>/) and its conversations' folders (task-workspaces/<bot>/),
// by path, size and sha256, leaving out what the workspace backup leaves out and what a move carries otherwise (memory,
// skills, the engines' skill links). Both servers list theirs (GET /api/cloud-send/files, with My Cloud's free space);
// My Cloud takes a file in parts (POST, owner's session only), resumable from the bytes it holds, and never writes over
// a file it has: a file there that is not the one the move put there is a conflict, and the sender keeps both.
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, type Stats } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readdir, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { statfsSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import { z } from "zod";

import type { BotMovedTo } from "../shared/wire.ts";
import type { CloudOwner } from "./cloud-owner-lines.ts";
import { forgetLeft, movedOf, recordCame, recordLeft, recordRenamed } from "./move-files-came.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { RouteContext } from "./routes/table.ts";
import { omittedFromWorkspaceBackup } from "./workspace-backup.ts";
import { validRelative } from "./workspace-backup-paths.ts";

/** A part of a file, well under My Cloud's request limits. */
export const FILE_PART_BYTES = 8 * 1024 * 1024;
/** The most files one listing holds. */
export const MAX_BOT_FILES = 200_000;
const PARTIAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SHA = /^[a-f0-9]{64}$/u;
/** A bot's own folder or one of its conversations' folders, and a path below it. */
const PLACE = /^(?:workspaces\/[\w-]{1,128}|task-workspaces\/[\w-]{1,128}\/[\w-]{1,200})\/./u;
/** Carried otherwise: memory (merged), skills (by their own route), projects a move brought (move-code), and the skill
 * links engines read. */
const CARRIED_OTHERWISE = /^workspaces\/[\w-]{1,128}\/(?:MEMORY\.md$|memory(?:\/|$)|skills(?:\/|$)|moved-projects(?:\/|$))|^(?:workspaces\/[\w-]{1,128}|task-workspaces\/[\w-]{1,128}\/[\w-]{1,200})\/\.(?:claude|agents|grok)(?:\/|$)/u;

/** `came`: what a move last put at this path here, or the file itself where it is still the one the bot left here with
 * (move-files-came.ts), in a listing the sender plans from. `was`: the same name in another spelling (`src/button`, now
 * `src/Button`), which this file had here when a move last knew it. */
export interface BotFile { path: string; size: number; sha256: string; came?: string; was?: string }

export interface MoveFilesDeps {
  dataDir: string;
  /** `movedTo.back`: the bot is coming back here (bot-moves.ts), and a file it kept here that the sender names gives way. */
  bots(): ReadonlyArray<{ id: string; movedTo?: { at: number } }>;
  owner(auth: RequestAuth): CloudOwner | null;
}

const ownerOf = (path: string) => /^(?:workspaces|task-workspaces)\/([\w-]{1,128})\//u.exec(path)?.[1];

/** Whether a move carries the file at this data-folder path as a bot file. */
export function movedFilePath(path: string): boolean {
  return PLACE.test(path) && validRelative(path) && !CARRIED_OTHERWISE.test(path) && !omittedFromWorkspaceBackup(path) && !path.split("/").includes("node_modules");
}

/** Whether a listing of bot files looks inside the folder at this data-folder path. */
export const walksInto = (path: string): boolean => !CARRIED_OTHERWISE.test(`${path}/`) && !omittedFromWorkspaceBackup(path);

const hashes = new Map<string, string>();
async function fileSha256(full: string, info: Stats): Promise<string> {
  const key = `${full}\0${info.dev}\0${info.ino}\0${info.size}\0${info.mtimeMs}\0${info.ctimeMs}`;
  // A restored mtime does not restore ctime; recent writes can still share a coarse filesystem timestamp.
  const settled = Date.now() - Math.max(info.mtimeMs, info.ctimeMs) >= 2_000;
  const known = settled ? hashes.get(key) : undefined;
  if (known) return known;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(full)) hash.update(chunk as Buffer);
  const digest = hash.digest("hex");
  if (settled) {
    // As many as one listing holds, oldest out first: a listing never pushes out what it hashed itself.
    if (hashes.size >= MAX_BOT_FILES) hashes.delete(hashes.keys().next().value!);
    hashes.set(key, digest);
  }
  return digest;
}

/** Every bot file on this server, links never followed. */
export async function listBotFiles(dataDir: string, botIds: readonly string[]): Promise<BotFile[]> {
  const out: BotFile[] = [];
  const walk = async (relative: string): Promise<void> => {
    let names: string[];
    try { names = (await readdir(join(dataDir, relative))).sort(); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const name of names) {
      if (out.length >= MAX_BOT_FILES) return;
      if (name === "node_modules") continue;
      const path = `${relative}/${name}`;
      const info = await lstat(join(dataDir, path)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!info) continue;
      if (info.isDirectory()) { if (walksInto(path)) await walk(path); continue; }
      if (info.isFile() && movedFilePath(path)) out.push({ path, size: info.size, sha256: await fileSha256(join(dataDir, path), info) });
    }
  };
  for (const id of botIds) {
    if (!/^[\w-]{1,128}$/u.test(id)) continue;
    await walk(`workspaces/${id}`);
    await walk(`task-workspaces/${id}`);
  }
  return out;
}

function space(dataDir: string): { freeBytes: number; volumeBytes: number } | null {
  try {
    const disk = statfsSync(dataDir, { bigint: true });
    const clamp = (value: bigint) => (value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value));
    return { freeBytes: clamp(disk.bavail * disk.bsize), volumeBytes: clamp(disk.blocks * disk.bsize) };
  } catch { return null; }
}

const staging = (dataDir: string) => join(dataDir, "tmp", "move-files");
const partialPath = (dataDir: string, sha256: string, size: number) => join(staging(dataDir), `${sha256}-${size}.partial`);

/** What the data folder's disk takes for one name: `case`, `Notes` and `notes`; `accents`, an accent written as part of its
 * letter and as a mark after it. A file renamed in only that is under its old name there. */
export interface Folds { case?: true; accents?: true }
const folding = new Map<string, Promise<Folds>>();
/** `{ folds }`, or nothing on a disk that tells every name apart; asked of the disk once. */
export async function foldsNames(dataDir: string): Promise<{ folds?: Folds }> {
  const ask = async (): Promise<Folds> => {
    const folder = staging(dataDir), name = `${randomUUID()}-A\u00e9`;
    const there = async (other: string) => (await lstat(join(folder, other)).catch(() => null)) !== null;
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(join(folder, name), "", { mode: 0o600, flag: "wx" });
      return { ...(await there(name.replace("A", "a")) ? { case: true as const } : {}), ...(await there(name.normalize("NFD")) ? { accents: true as const } : {}) };
    } catch { folding.delete(dataDir); return {}; } finally { await unlink(join(folder, name)).catch(() => {}); }
  };
  if (!folding.has(dataDir)) folding.set(dataDir, ask());
  const folds = (await folding.get(dataDir))!;
  return folds.case || folds.accents ? { folds } : {};
}

/** Partial files a move left more than a day ago. */
async function tidyPartials(dataDir: string, now = Date.now()): Promise<void> {
  const folder = staging(dataDir);
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    if (!name.endsWith(".partial")) continue;
    const info = await stat(join(folder, name)).catch(() => null);
    if (info && now - info.mtimeMs > PARTIAL_MAX_AGE_MS) await unlink(join(folder, name)).catch(() => {});
  }
}

/** The request's bytes, or null past `limit` (read to the end either way, so the answer still reaches the sender). */
export function rawBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes <= limit) chunks.push(chunk); });
    req.on("end", () => resolve(bytes > limit ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Each folder from the data folder down to the file's is a real folder, made when missing: never a link. */
async function realFolders(dataDir: string, path: string): Promise<boolean> {
  let at = dataDir;
  for (const part of dirname(path).split("/")) {
    at = join(at, part);
    const info = await lstat(at).catch(() => null);
    if (!info) await mkdir(at, { mode: 0o700 }).catch(() => {});
    else if (!info.isDirectory() || info.isSymbolicLink()) return false;
  }
  return (await lstat(at).catch(() => null))?.isDirectory() === true;
}

async function sha256Of(full: string): Promise<string | null> {
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(full)) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } catch { return null; }
}

const putSchema = z.object({ path: z.string().max(4096), size: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER), sha256: z.string().regex(SHA),
  offset: z.coerce.number().int().min(0), mode: z.enum(["new", "replace"]), expect: z.string().regex(SHA).optional() });

const renameSchema = z.object({ path: z.string().max(4096), was: z.string().max(4096), sha256: z.string().regex(SHA) });
/** One spelling for names that differ only in case, or in how an accent is written. */
const oneSpelling = (path: string) => path.normalize("NFC").toLowerCase();

const partSchema = z.object({ path: z.string().max(4096), offset: z.coerce.number().int().min(0), length: z.coerce.number().int().min(1).max(FILE_PART_BYTES) });

/** The file at this path as the disk has it, or null where a link leads to it or nothing is there. */
async function unlinked(dataDir: string, path: string): Promise<string | null> {
  let at = dataDir;
  for (const part of path.split("/")) {
    at = join(at, part);
    const info = await lstat(at).catch(() => null);
    if (!info || info.isSymbolicLink()) return null;
  }
  return at;
}

/** Up to `length` bytes of a bot file from `offset`, never through a link. */
async function readPart(dataDir: string, { path, offset, length }: z.infer<typeof partSchema>): Promise<Buffer | null> {
  const at = await unlinked(dataDir, path);
  const handle = at && await open(at, "r").catch(() => null);
  if (!handle) return null;
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

/** Where a bot coming back keeps the files it had here that a newer one took the place of. */
export const SET_ASIDE_DIR = "move-back-kept";
const PLACES_ASIDE = 1_000;

/** The file at `path` moved to `<dataDir>/move-back-kept/<hold>/<path>`, or beside that hold's folder under the next number
 * when an earlier pass of the same move took the place (`again`); null when that could not be done. */
async function setAside(dataDir: string, path: string, hold: string): Promise<{ aside: string; again: boolean } | null> {
  for (let nth = 1; nth <= PLACES_ASIDE; nth++) {
    const place = `${SET_ASIDE_DIR}/${nth > 1 ? `${hold}-${nth}` : hold}/${path}`, aside = join(dataDir, place);
    if (!(await realFolders(dataDir, place))) return null;
    if (await lstat(aside).catch(() => null)) continue;
    try { await rename(join(dataDir, path), aside); } catch { return null; }
    return { aside, again: nth > 1 };
  }
  return null;
}

async function restoreHeld(held: string, target: string): Promise<void> {
  try {
    await link(held, target);
  } catch {
    if (!(await lstat(held).catch(() => null))?.isFile()) return;
    try { await copyFile(held, target, constants.COPYFILE_EXCL); } catch { return; }
  }
  await unlink(held).catch(() => {});
}

export async function moveKnownFile(dataDir: string, from: string, to: string, sha256: string): Promise<boolean> {
  const place = `${SET_ASIDE_DIR}/${randomUUID()}.held`, held = join(dataDir, place);
  if (!(await realFolders(dataDir, place))) return false;
  try { await rename(from, held); } catch { return false; }
  if ((await lstat(held).catch(() => null))?.isFile() && await sha256Of(held) === sha256) {
    try {
      await link(held, to);
      await unlink(held).catch(() => {});
      return true;
    } catch {}
  }
  await restoreHeld(held, from);
  return false;
}

/** Gives the file at `was` the spelling its name has where the bot comes from, so a folder renamed there only in case stays
 * one folder on a disk that tells the two apart. Only the very file the sender knows (`sha256`), and never over another:
 * false, and both names stay as they are. A folder it leaves empty goes. */
async function respell(dataDir: string, botId: string, { path, was, sha256 }: z.infer<typeof renameSchema>): Promise<boolean> {
  const from = await unlinked(dataDir, was), to = join(dataDir, path);
  if (!from || await lstat(to).catch(() => null)) return false;
  if (!(await lstat(from).catch(() => null))?.isFile() || !(await realFolders(dataDir, path))) return false;
  if (!(await moveKnownFile(dataDir, from, to, sha256))) return false;
  recordRenamed(dataDir, botId, was, path);
  const own = was.startsWith("workspaces/") ? 2 : 3;
  for (let folder = dirname(was); folder.split("/").length > own; folder = dirname(folder)) {
    try { await rmdir(join(dataDir, folder)); } catch { break; }
  }
  return true;
}

/** Whether what the sender's check read of these files (`digest`) is what is here, so each it does not name (`but`, by the
 * start of its path's hash) stands at its own path where the bot goes: written down as what the bot leaves with. */
async function leaves(dataDir: string, bot: { id: string; movedTo?: { at: number } } | undefined, digest: string, but: ReadonlySet<string>): Promise<boolean> {
  const held = bot?.movedTo as (BotMovedTo & { back?: true }) | undefined;
  if (!bot || held?.state !== "moving" || held.back) return false;
  const listed = await listBotFiles(dataDir, [bot.id]);
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  if (listed.length >= MAX_BOT_FILES || sha(listed.map((file) => `${file.path}\0${file.sha256}\n`).join("")) !== digest) return false;
  recordLeft(dataDir, bot.id, listed.filter((file) => !but.has(sha(file.path).slice(0, 16))), new Set(listed.map((file) => file.path)));
  return true;
}

/** The last part of a file, stored: said to the sender, and kept for when the bot goes back (move-files-came.ts). */
function stored(dataDir: string, botId: string, { path, sha256 }: { path: string; sha256: string }, more: { setAside?: true } = {}) {
  recordCame(dataDir, botId, path, sha256);
  return { status: 201, body: { stored: true, ...more } };
}

/** One part of a file: 200 `{ received }` until the last, then 201 `{ stored }`, or 409 `{ conflict }` when the path holds a
 * file the move may not replace; 409 `{ received }` when the part does not start where My Cloud's copy ends. */
async function takePart(deps: MoveFilesDeps, req: IncomingMessage, query: z.infer<typeof putSchema>): Promise<{ status: number; body: Record<string, unknown> }> {
  const { path, size, sha256, offset, mode, expect } = query;
  const botId = ownerOf(path);
  if (!movedFilePath(path) || !botId) return { status: 400, body: { error: "not a bot file a move carries" } };
  const bot = deps.bots().find((candidate) => candidate.id === botId);
  if (!bot) return { status: 409, body: { error: "This file's bot is not on My Cloud yet." } };
  const returning = (bot.movedTo as { back?: true; at: number } | undefined)?.back === true ? bot.movedTo!.at : null;
  const partial = partialPath(deps.dataDir, sha256, size);
  await mkdir(staging(deps.dataDir), { recursive: true, mode: 0o700 });
  const held = (await stat(partial).catch(() => null))?.size ?? 0;
  if (offset !== held) { await rawBody(req, 0); return { status: 409, body: { received: held } }; }
  const bytes = await rawBody(req, Math.min(FILE_PART_BYTES, size - held));
  if (!bytes) return { status: 413, body: { error: "the part runs past the file's size", received: held } };
  if (bytes.length || size === 0) {
    const handle = await open(partial, "a", 0o600);
    try {
      let written = 0;
      while (written < bytes.length) {
        const { bytesWritten } = await handle.write(bytes, written, bytes.length - written);
        if (bytesWritten <= 0) throw new Error("file write made no progress");
        written += bytesWritten;
      }
    } finally { await handle.close(); }
  }
  const received = held + bytes.length;
  if (received < size) return { status: 200, body: { received } };
  if (await sha256Of(partial) !== sha256) { await unlink(partial).catch(() => {}); return { status: 422, body: { error: "the file arrived different from what was sent" } }; }
  const target = join(deps.dataDir, path);
  if (!(await realFolders(deps.dataDir, path))) return { status: 409, body: { conflict: true } };
  const there = await lstat(target).catch(() => null);
  if (there && !there.isFile()) return { status: 409, body: { conflict: true } };
  if (there && await sha256Of(target) === sha256) { await unlink(partial).catch(() => {}); return { status: 201, body: { stored: false } }; }
  const named = mode === "replace" && Boolean(there && expect) && await sha256Of(target) === expect;
  // The bot is coming back, and the file it kept here is the one the sender knows is older than what arrives (planFiles):
  // that takes its place, and the kept one is set aside under the data folder, never deleted. Any other file here may be
  // the person's own work since, so it is a conflict like any.
  if (named && returning !== null) {
    // Never written over instead: it may have been changed since it was read.
    const kept = await setAside(deps.dataDir, path, `${botId}-${returning}`);
    if (!kept) return { status: 409, body: { conflict: true } };
    try { await link(partial, target); }
    catch (error) {
      await restoreHeld(kept.aside, target);
      throw error;
    }
    // An earlier pass's own file is not kept once a newer one arrives, unless it was changed in that moment.
    if (kept.again && await sha256Of(kept.aside) === movedOf(deps.dataDir, botId).came.get(path)) await unlink(kept.aside).catch(() => {});
    await unlink(partial).catch(() => {});
    return stored(deps.dataDir, botId, query, { setAside: true });
  }
  if (named) {
    const placed = join(staging(deps.dataDir), `${randomUUID()}.placing`);
    await link(partial, placed);
    await rename(placed, target);
    await unlink(partial).catch(() => {});
    return stored(deps.dataDir, botId, query);
  }
  if (there) return { status: 409, body: { conflict: true } };
  try { await link(partial, target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return { status: 409, body: { conflict: true } };
    throw error;
  }
  await unlink(partial).catch(() => {});
  return stored(deps.dataDir, botId, query);
}

/** False when the path is not this route. */
export async function moveFilesRoute(deps: MoveFilesDeps, { req, res, path, method, url, auth, json }: RouteContext): Promise<boolean> {
  if (path !== "/api/cloud-send/files") return false;
  res.setHeader("cache-control", "no-store");
  if (method === "GET" && url.searchParams.has("path")) {
    const part = partSchema.safeParse(Object.fromEntries(url.searchParams));
    const bytes = part.success && movedFilePath(part.data.path) ? await readPart(deps.dataDir, part.data) : null;
    if (!bytes) { json(res, 404, { error: "no such bot file" }); return true; }
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(bytes.length) });
    res.end(bytes);
    return true;
  }
  if (method === "GET" && url.searchParams.has("left")) {
    const bots = deps.bots();
    json(res, 200, { v: 1, left: await leaves(deps.dataDir, bots.length === 1 ? bots[0] : undefined, url.searchParams.get("left")!, new Set(url.searchParams.get("but")?.split("."))) });
    return true;
  }
  if (method === "GET") {
    await tidyPartials(deps.dataDir);
    const files: BotFile[] = [];
    for (const { id, movedTo } of deps.bots()) {
      if (files.length >= MAX_BOT_FILES || !/^[\w-]{1,128}$/u.test(id)) continue;
      const listed = await listBotFiles(deps.dataDir, [id]);
      const all = listed.length < MAX_BOT_FILES, held = movedTo as (BotMovedTo & { back?: true }) | undefined;
      const present = new Set(listed.map((file) => file.path));
      const { came, left, gone } = movedOf(deps.dataDir, id, all ? present : undefined);
      // Null for two that were one name but for its spelling, or two here now: which of them it was nobody knows.
      const single = (paths: string[]) => { const out = new Map<string, string | null>(); for (const path of paths) out.set(oneSpelling(path), out.has(oneSpelling(path)) ? null : path); return out; };
      const before = single(gone), now = single(gone.length ? listed.map((file) => file.path).filter((path) => !came.has(path) && !left.has(path)) : []);
      // On its way back, or living elsewhere: a file that is still what the bot left with is older than what it brings.
      const away = held !== undefined && (held.state === "moved" || held.back === true);
      for (const file of listed) {
        const brought = away && left.get(file.path) === file.sha256 ? file.sha256 : came.get(file.path);
        // Renamed here only in case: no move knows it by this name, and the one it knew is gone.
        const was = now.get(oneSpelling(file.path)) === file.path ? before.get(oneSpelling(file.path)) : null;
        files.push({ ...file, ...(brought ? { came: brought } : {}), ...(was ? { was } : {}) });
      }
      // Held to leave: what it leaves with now is said once the check has passed (`left`, above).
      if (held?.state === "moving" && !held.back) forgetLeft(deps.dataDir, id, present);
    }
    const { folds } = await foldsNames(deps.dataDir);
    json(res, 200, { v: 1, files: files.slice(0, MAX_BOT_FILES), space: space(deps.dataDir), ...(folds ? { folds } : {}),
      // A disk that takes every spelling for one name has none to give (respell).
      ...(folds?.case && folds.accents ? {} : { respells: true }) });
    return true;
  }
  if (method !== "POST") { json(res, 405, { error: "method not allowed" }); return true; }
  if (!deps.owner(auth)) { await rawBody(req, 0); json(res, 403, { error: "Only My Cloud's owner can move files into it." }); return true; }
  if (url.searchParams.has("was")) {
    await rawBody(req, 0);
    const asked = renameSchema.safeParse(Object.fromEntries(url.searchParams));
    const [botId, wasOf] = asked.success ? [ownerOf(asked.data.path), ownerOf(asked.data.was)] : [];
    if (!asked.success || !botId || botId !== wasOf || !movedFilePath(asked.data.path) || !movedFilePath(asked.data.was) || asked.data.path === asked.data.was
      || oneSpelling(asked.data.path) !== oneSpelling(asked.data.was) || !deps.bots().some((bot) => bot.id === botId)) { json(res, 400, { error: "not another spelling of one of this bot's files" }); return true; }
    const respelled = await respell(deps.dataDir, botId, asked.data);
    json(res, respelled ? 200 : 409, { respelled });
    return true;
  }
  const query = putSchema.safeParse(Object.fromEntries(url.searchParams));
  if (!query.success) { await rawBody(req, 0); json(res, 400, { error: "send ?path, size, sha256, offset and mode" }); return true; }
  const answer = await takePart(deps, req, query.data);
  json(res, answer.status, answer.body);
  return true;
}
