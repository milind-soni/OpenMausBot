// Where a copied bot came from. A copy of a computer's bots (electron/cloud-copy.mjs) leaves the same bot, under the
// same id, in two places; this server keeps, for each bot a copy brought or updated, the place it was copied from (its
// environment id and name) and when, in <data folder>/cloud-copied.json. Only a bot a copy brought is kept: one this
// server already had under the same id is not that computer's copy. POST /api/cloud-send/copied records it, over
// the owner's own session; GET answers what is kept. Nothing reads it to decide anything yet: it is there so the two
// can later be shown as one bot in two places, and so a bot that only shares an id with another computer's is never
// taken for its copy.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { RouteContext } from "./routes/table.ts";

/** `first`: when a copy first brought the bot from that place; `at`: the latest copy from it. */
export interface CopiedFrom { environmentId: string; label: string; first: number; at: number }

const FILE = "cloud-copied.json";
const BODY_MAX = 512 * 1024;
const ID = /^[\w-]{1,128}$/u;
const bodySchema = z.object({ v: z.literal(1), from: z.object({ environmentId: z.string().regex(/^[\w.:-]{1,200}$/u), label: z.string().max(120) }), bots: z.array(z.string().regex(ID)).max(10_000),
  seen: z.array(z.string().regex(ID)).max(10_000).optional() });
const keptSchema = z.object({ v: z.literal(1), bots: z.record(z.string(), z.array(z.object({ environmentId: z.string(), label: z.string(), first: z.number().int(), at: z.number().int() }))) });

/** Each copied bot's sources, by bot id; empty when nothing was copied here. */
export function copiedBots(dataDir: string): Record<string, CopiedFrom[]> {
  try {
    const parsed = keptSchema.safeParse(JSON.parse(readFileSync(join(dataDir, FILE), "utf8")));
    return parsed.success ? parsed.data.bots : {};
  } catch { return {}; }
}

/** Records that a copy from that place brought these bots now (`bots`: the ones this place lacked until then); a bot
 * copied from two places keeps both. `seen`: bots this place had before that copy, which are noted only when they are
 * already known as that place's, so a bot that merely shares an id with one of another computer's is never marked. */
export function recordCopied(dataDir: string, from: { environmentId: string; label: string }, bots: readonly string[], seen: readonly string[] = [], now = Date.now()): number {
  const kept = copiedBots(dataDir);
  let recorded = 0;
  const note = (id: string, known: boolean) => {
    const sources = kept[id] ?? [];
    const held = sources.find((source) => source.environmentId === from.environmentId);
    if (held) Object.assign(held, { label: from.label, at: now });
    else if (known) return;
    else sources.push({ environmentId: from.environmentId, label: from.label, first: now, at: now });
    kept[id] = sources;
    recorded++;
  };
  for (const id of bots) note(id, false);
  for (const id of seen) note(id, true);
  if (recorded) writeFileAtomic(join(dataDir, FILE), `${JSON.stringify({ v: 1, bots: kept }, null, 2)}\n`);
  return recorded;
}

export interface CopiedDeps {
  dataDir: string;
  hasBot(id: string): boolean;
  /** My Cloud's owner, when the request is the owner's own session on a Cloud home; null otherwise. */
  owner(auth: RequestAuth): unknown;
}

/** False when the path is not this route. */
export async function copiedRoute(deps: CopiedDeps, { req, res, path, method, auth, json, readBody }: RouteContext): Promise<boolean> {
  if (path !== "/api/cloud-send/copied") return false;
  res.setHeader("cache-control", "no-store");
  if (method === "GET") { json(res, 200, { v: 1, bots: copiedBots(deps.dataDir) }); return true; }
  if (method !== "POST") { json(res, 405, { error: "method not allowed" }); return true; }
  if (!deps.owner(auth)) { req.resume(); json(res, 403, { error: "Only My Cloud's owner can copy things into it." }); return true; }
  const body = bodySchema.safeParse(await readBody(req, BODY_MAX));
  if (!body.success) { json(res, 400, { error: "send { v: 1, from: { environmentId, label }, bots }" }); return true; }
  json(res, 200, { v: 1, recorded: recordCopied(deps.dataDir, body.data.from, body.data.bots.filter((id) => deps.hasBot(id)), (body.data.seen ?? []).filter((id) => deps.hasBot(id))) });
  return true;
}
