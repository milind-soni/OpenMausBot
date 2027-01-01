// /api/bot-moves/:bot/code…: the Git project a bot works in, going along with its move (server/move-code). Asked by the
// person's own app, which carries it between the two places:
//
//   GET    there   what this place is, for a project that would come here
//   POST   look    whether the bot's project can go there, and if not why; `history`: an environment file in its older
//                  commits, which go along; `unchecked`: there are too many to tell
//   POST   pack    packs it, and says what the pack is, which folder it was read from, and what `look` says of its older
//                  commits; asked while the bot is held
//   GET    part    a part of that pack
//   POST   part    a part of a pack arriving here
//   POST   stage   unpacks and checks what arrived, beside everything else
//   POST   place   puts it in its place and points the bot at it, just before the bot is live here; with `ready`, says
//                  only whether it could
//   DELETE         removes what the move left unfinished here
//
// Reading and unpacking can take minutes: an answer that is not ready is 202, and asked again with the same `ask`.
// Security: the owner's alone on every kind of place, and only for a bot that is here. On this computer that is its own app
// and nobody else, not even a phone with full access: a pack is a project's whole code, with its history.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rm, stat, truncate } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { z } from "zod";

import { FILE_PART_BYTES, rawBody } from "../cloud-send-files.ts";
import type { BotMoves } from "../bot-moves.ts";
import { arrivingPack, dropArriving, place, PROJECTS_DIR, stage, staged, thereFacts } from "../move-code/place.ts";
import { CODE_LIMITS, inside, manifestSchema, packProject, readProject, secretInHistory, thereSchema, type Manifest, type Packed } from "../move-code/project.ts";
import { CodeStays } from "../move-code/rules.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const ID = z.string().regex(/^[\w-]{1,64}$/u);
const SHA = z.string().regex(/^[0-9a-f]{64}$/u);
const base = { v: z.literal(1), ask: ID };
/** `moving`: a move asks, so nobody waits for the answer. */
const lookSchema = z.object({ ...base, there: thereSchema, moving: z.boolean().optional() });
const packSchema = z.object({ ...base, id: ID, there: thereSchema });
const packed = z.object({ size: z.number().int().min(1).max(CODE_LIMITS.pack), sha256: SHA });
const stageSchema = z.object({ ...base, id: ID, manifest: manifestSchema, pack: packed });
/** `ready`: only whether it could be placed now. */
const placeSchema = z.object({ ...base, id: ID, ready: z.boolean().optional() });
const partSchema = z.object({ id: ID, offset: z.coerce.number().int().min(0).max(CODE_LIMITS.pack), length: z.coerce.number().int().min(1).max(FILE_PART_BYTES) });
const putSchema = z.object({ id: ID, sha256: SHA, offset: z.coerce.number().int().min(0).max(CODE_LIMITS.pack) });

const ANSWER_MS = 10_000;
const KEPT_MS = 60_000;
/** The most the older commits are read for while a move waits, and nobody at a step. */
const MOVING_MS = 60_000;
const LEFT_MS = 24 * 60 * 60_000;

interface Answer { status: number; body: Record<string, unknown> }
type Bot = Pick<BotRecord, "id" | "name" | "cwd" | "tasks" | "movedTo">;

export interface BotMoveCodeDeps {
  enabled: boolean;
  owner(auth: RequestAuth): unknown;
  dataDir: string;
  selfKind: BotMoves["selfKind"];
  store: { bot(id: string): BotRecord | null | undefined; bots: readonly Bot[]; groups: ReadonlyArray<Pick<GroupRecord, "name" | "cwd" | "pinnedCwd">>;
    patchBot(id: string, patch: Partial<BotRecord>): unknown; patchTask(botId: string, threadId: string, patch: { cwd: string; resumeCursors: Record<string, never> }): unknown };
  /** How long a request waits for its answer. */
  answerMs?: number;
  /** How long the older commits are read: for a step somebody waits at, and for a move. */
  historyMs?: { step?: number; moving?: number };
}

const olderSaid = (history: string | null | undefined) => (history === undefined ? { unchecked: true } : history ? { history } : {});

/** Folders a move left behind more than a day ago. */
async function tidy(folder: string): Promise<void> {
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    const info = await stat(join(folder, name)).catch(() => null);
    if (info && Date.now() - info.mtimeMs > LEFT_MS) await rm(join(folder, name), { recursive: true, force: true }).catch(() => {});
  }
}

export function createBotMoveCodeRoutes(deps: BotMoveCodeDeps): RouteHandler {
  const { dataDir, store, answerMs = ANSWER_MS, historyMs = {} } = deps, movingMs = historyMs.moving ?? MOVING_MS;
  const arriving = (bot: string) => join(dataDir, "workspaces", bot, PROJECTS_DIR, ".arriving");
  const reading = join(dataDir, "tmp", "move-code");
  const jobs = new Map<string, Promise<Answer>>(), last = new Map<string, Promise<unknown>>();

  /** One piece of work of this bot's at a time; the same `ask` again waits for the same one. */
  async function job(bot: string, ask: string, work: () => Promise<Answer>): Promise<Answer> {
    const key = `${bot}\0${ask}`;
    let going = jobs.get(key);
    if (!going) {
      going = (last.get(bot) ?? Promise.resolve()).then(work).catch((error: unknown): Answer => (error instanceof CodeStays
        ? { status: 200, body: { v: 1, goes: false, why: error.why, params: error.params, ...(error.detail ? { detail: error.detail.slice(0, 300) } : {}) } }
        : { status: 500, body: { error: `The project's code could not be moved: ${(error as Error)?.message ?? error}`.slice(0, 300) } }));
      jobs.set(key, going);
      last.set(bot, going);
      void going.then(() => { if (last.get(bot) === going) last.delete(bot); setTimeout(() => jobs.delete(key), KEPT_MS).unref(); });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([going, new Promise<Answer>((resolve) => { timer = setTimeout(() => resolve({ status: 202, body: { v: 1, working: true } }), answerMs); })]); }
    finally { clearTimeout(timer); }
  }

  const others = (bot: Bot) => [
    ...store.bots.filter((other) => other.id !== bot.id && other.cwd && other.movedTo?.state !== "moved").map((other) => ({ name: other.name, folder: other.cwd! })),
    ...store.groups.flatMap((room) => [room.cwd, room.pinnedCwd].filter((folder): folder is string => Boolean(folder)).map((folder) => ({ name: room.name, folder }))),
  ];
  const readingDir = (bot: string, id: string) => join(reading, `${bot}-${id}`);

  async function look(bot: Bot, { ask, there, moving }: z.infer<typeof lookSchema>): Promise<Answer> {
    if (!bot.cwd) return { status: 200, body: { v: 1, goes: null } };
    await tidy(reading);
    const scratch = readingDir(bot.id, `look-${ask}`);
    try {
      const project = await readProject({ folder: bot.cwd, scratch, there, others: others(bot) }), { manifest, weighs } = project, history = await secretInHistory(project, moving ? movingMs : historyMs.step);
      return { status: 200, body: { v: 1, goes: true, name: manifest.name, branch: manifest.branch, files: manifest.files, bytes: weighs + manifest.bytes, ...olderSaid(history) } };
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }

  async function pack(bot: Bot, { id, there }: z.infer<typeof packSchema>): Promise<Answer> {
    const { cwd } = bot;
    if (!cwd) return { status: 200, body: { v: 1, goes: null } };
    const folder = readingDir(bot.id, id), scratch = join(folder, "read");
    // Read again each time: the bot may have worked since a pack was made for an earlier try.
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true, mode: 0o700 });
    try {
      const project = await readProject({ folder: cwd, scratch, there, others: others(bot) }), history = await secretInHistory(project, movingMs);
      const made: Packed = await packProject(project, join(folder, "pack"));
      return { status: 200, body: { v: 1, goes: true, folder: cwd, manifest: project.manifest, pack: made, ...olderSaid(history) } };
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }

  async function unpack(bot: Bot, { id, manifest, pack: said }: { id: string; manifest: Manifest; pack: Packed }): Promise<Answer> {
    if (await staged(dataDir, bot.id, id, manifest)) return { status: 200, body: { v: 1, staged: true } };
    const file = await arrivingPack(dataDir, bot.id, id, said.sha256), received = (await stat(file).catch(() => null))?.size ?? 0;
    if (received < said.size) return { status: 200, body: { v: 1, staged: false, received } };
    if (received > said.size || await sha256(file) !== said.sha256) { await rm(file, { force: true }); return { status: 200, body: { v: 1, staged: false, received: 0 } }; }
    await stage(dataDir, bot.id, id, manifest, said);
    return { status: 200, body: { v: 1, staged: true } };
  }

  const GONE: Answer = { status: 409, body: { error: "None of the project's code is here for this move.", gone: true } };
  async function put(bot: Bot, { id, ready }: z.infer<typeof placeSchema>): Promise<Answer> {
    if (ready) return await staged(dataDir, bot.id, id) ? { status: 200, body: { v: 1, ready: true } } : GONE;
    const placed = await place(dataDir, bot.id, id, deps.selfKind === "computer" ? bot.cwd ?? null : null, others(bot));
    if (!placed) return GONE;
    if (placed.how === "own") {
      const mine = join(dataDir, "workspaces", bot.id, PROJECTS_DIR), before = bot.cwd;
      if (before !== placed.folder) store.patchBot(bot.id, { cwd: placed.folder });
      // A conversation that worked in the bot's folder goes on in the new one, with a session that starts there.
      for (const task of bot.tasks ?? []) {
        if (typeof task.cwd === "string" && task.cwd !== placed.folder && ((before && inside(before, task.cwd)) || inside(mine, task.cwd))) store.patchTask(bot.id, task.threadId, { cwd: placed.folder, resumeCursors: {} });
      }
    }
    return { status: 200, body: { v: 1, placed } };
  }

  async function receive(req: IncomingMessage, bot: Bot, { id, sha256: sha, offset }: z.infer<typeof putSchema>): Promise<Answer> {
    const file = await arrivingPack(dataDir, bot.id, id, sha), held = (await stat(file).catch(() => null))?.size ?? 0;
    if (offset !== held) { await rawBody(req, 0); return { status: 409, body: { received: held } }; }
    const bytes = await rawBody(req, Math.min(FILE_PART_BYTES, CODE_LIMITS.pack - held));
    if (!bytes) return { status: 413, body: { error: "the part is larger than a move carries", received: held } };
    const handle = await open(file, "a", 0o600);
    try { await handle.writeFile(bytes); } catch (error) { await truncate(file, held).catch(() => {}); throw error; } finally { await handle.close(); }
    return { status: 200, body: { received: held + bytes.length } };
  }

  return async ({ req, res, path, method, url, auth, json, readBody }) => {
    const [, botId, what = ""] = /^\/api\/bot-moves\/([\w-]{1,128})\/code(?:\/(there|look|pack|part|stage|place))?$/u.exec(path) ?? [];
    if (!botId) return PASS;
    const refuse = (status: number, error: string) => { req.resume(); return json(res, status, { error }); };
    if (!deps.enabled) return refuse(404, "Bots don't move to or from this place.");
    if (!deps.owner(auth) || (deps.selfKind === "computer" && !(auth.kind === "loopback" && auth.desktopMain === true))) return refuse(403, "Only this place's owner moves a bot's code.");
    res.setHeader("cache-control", "no-store");
    const bot = store.bot(botId);
    if (method === "DELETE" && !what) {
      req.resume();
      await last.get(botId);
      const id = url.searchParams.get("id");
      if (!ID.safeParse(id).success) return json(res, 400, { error: "send ?id" });
      await dropArriving(dataDir, botId, id!);
      await rm(readingDir(botId, id!), { recursive: true, force: true });
      return json(res, 200, { v: 1 });
    }
    // Asked before the bot is here at all: what this place is does not depend on it.
    if (method === "GET" && what === "there") await tidy(arriving(botId));
    if (method === "GET" && what === "there") return json(res, 200, { v: 1, there: await thereFacts(dataDir, botId, bot?.cwd) });
    if (!bot) return refuse(404, "This bot is no longer here.");
    if (method === "GET" && what === "part") {
      const part = partSchema.safeParse(Object.fromEntries(url.searchParams));
      const handle = part.success ? await open(join(readingDir(bot.id, part.data.id), "pack"), "r").catch(() => null) : null;
      if (!part.success || !handle) return json(res, 404, { error: "no such pack" });
      try {
        const buffer = Buffer.alloc(part.data.length), { bytesRead } = await handle.read(buffer, 0, part.data.length, part.data.offset);
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(bytesRead) });
        res.end(buffer.subarray(0, bytesRead));
      } finally { await handle.close(); }
      return;
    }
    if (method !== "POST" || !what || what === "there") return refuse(405, "method not allowed");
    if (what === "part") {
      const query = putSchema.safeParse(Object.fromEntries(url.searchParams));
      if (!query.success) return refuse(400, "send ?id, sha256 and offset");
      const answer = await receive(req, bot, query.data);
      return json(res, answer.status, answer.body);
    }
    const schema = { look: lookSchema, pack: packSchema, stage: stageSchema, place: placeSchema }[what as "look" | "pack" | "stage" | "place"];
    const body = schema.safeParse(await readBody(req, 4 * 1024 * 1024));
    if (!body.success) return json(res, 400, { error: `send { v: 1, ask, … } as ${what} takes it` });
    const held = bot.movedTo as { back?: true; state?: string } | undefined;
    if (what === "place" && deps.selfKind !== "cloud" && !held?.back) return json(res, 409, { error: "This bot is not coming here.", held: false });
    const answer = await job(bot.id, `${what}-${body.data.ask}`, () => (what === "look" ? look(bot, body.data as z.infer<typeof lookSchema>) : what === "pack" ? pack(bot, body.data as z.infer<typeof packSchema>)
      : what === "stage" ? unpack(bot, body.data as z.infer<typeof stageSchema>) : put(bot, body.data as z.infer<typeof placeSchema>)));
    return json(res, answer.status, answer.body);
  };
}

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
