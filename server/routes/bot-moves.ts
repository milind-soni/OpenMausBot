// POST /api/bot-moves/:bot { state, team } and DELETE /api/bot-moves/:bot: a server holding one of its bots while it moves
// to another home (a team, My Cloud, or one of the person's computers), letting it go on if the move stops, keeping it as
// the line that opens it there once it arrived, and having it back if My Cloud ended (server/bot-moves.ts). A bot coming
// back is held as "returning" where it comes to and made live there by "arrived"; GET says how the server keeps the bot
// and what its last arrival did. Admin scope: the person's own app runs the move.
//
// A move with a server of the person's own at either end asks both ends with states of its own: "place-moving",
// "place-returning", "place-moved" and "place-arrived" do what the four above do, between places of the person's own
// only, and "repoint" names where a line's bot lives now. They are the owner's alone. No place begins such a move
// ("place-moving", "place-returning", "repoint") while someone else can sign in there; the two switches finish a move
// that began, whoever can sign in by then, as a move past its first switch only goes forward. A server takes no other
// state, and the older states never take a server's id. DELETE with ?team=<the id the hold names>&state=moving|returning
// lets go of that hold alone: a move that cleans up never ends another one's. GET /api/bot-moves/:bot/size says how much
// a move of the bot would carry (server/bot-move-size.ts).
import { z } from "zod";

import { botMoveSize } from "../bot-move-size.ts";
import { personalTeam, serverTeam, type BotMoves } from "../bot-moves.ts";
import { leavingSchema } from "../bots-leaving.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";

const TEAM_ID = /^[\w-]{1,128}$/u;
const name = z.string().trim().min(1).max(80);
/** A team, My Cloud or a computer, as a place without the place states knows them. */
const team = z.object({ id: z.string().regex(TEAM_ID).refine((id) => !serverTeam(id)), name });
/** A place of the person's own. */
const place = z.object({ id: z.string().regex(TEAM_ID).refine(personalTeam), name });
const on = z.array(z.string().regex(/^(?:routine|call|webhook|app-event):[\w-]{1,128}$/u)).max(2_000);
// New states, not new fields on old ones: a server without them answers 400 rather than holding the bot the old way,
// where a place it does not know is a team, and a bot that went into a team loses its routines.
const bodySchema = z.discriminatedUnion("state", [
  z.object({ v: z.literal(1), state: z.literal("moving"), team, lapse: z.boolean().optional() }),
  z.object({ v: z.literal(1), state: z.literal("returning"), team }),
  z.object({ v: z.literal(1), state: z.literal("moved"), team }),
  z.object({ v: z.literal(1), state: z.literal("arrived"), team, on }),
  z.object({ v: z.literal(1), state: z.literal("back"), team: z.object({ id: z.string().regex(TEAM_ID), name }) }),
  z.object({ v: z.literal(1), state: z.literal("place-moving"), team: place, lapse: z.boolean().optional() }),
  z.object({ v: z.literal(1), state: z.literal("place-returning"), team: place }),
  z.object({ v: z.literal(1), state: z.literal("place-moved"), team: place }),
  z.object({ v: z.literal(1), state: z.literal("place-arrived"), team: place, on }),
  z.object({ v: z.literal(1), state: z.literal("repoint"), team: place, from: z.string().regex(TEAM_ID).refine(personalTeam) }),
]);
const PLACE_STATES = new Set(["place-moving", "place-returning", "place-moved", "place-arrived", "repoint"]);
const BEGINS = new Set(["place-moving", "place-returning", "repoint"]);
const SEND = "send { v: 1, state, team: { id, name } }: state \"moving\" | \"returning\" | \"moved\" | \"arrived\" | \"back\", or between places of your own "
  + "\"place-moving\" | \"place-returning\" | \"place-moved\" | \"place-arrived\" | \"repoint\" (with from: the id the line names)";
const NOT_OWNER = "Only this place's owner moves a bot to or from it.";

export interface BotMoveRouteDeps {
  moves: BotMoves | null;
  enabled: boolean;
  /** The request is the one person's whose place this is (index.ts cloudSendOwner). */
  owner(auth: RequestAuth): unknown;
  dataDir: string;
  store: { bot(id: string): BotRecord | null | undefined };
}

export function createBotMoveRoutes({ moves, enabled, owner, dataDir, store }: BotMoveRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    // This computer's own app says which bots it moves away (server/bots-leaving.ts); nobody else may.
    if (path === "/api/move/leaving") {
      if (moves?.selfKind !== "computer" || auth.kind !== "loopback" || !owner(auth)) { req.resume(); return json(res, 403, { error: NOT_OWNER }); }
      if (method !== "POST") { req.resume(); return json(res, 405, { error: "method not allowed" }); }
      const said = leavingSchema.safeParse(await readBody(req, 128 * 1024));
      if (!said.success) return json(res, 400, { error: 'send { who: "cloud" | "server" | "bots", to, bots: "all" | [ids] }' });
      const left = moves.leave(said.data);
      return "busy" in left ? json(res, 409, { error: "Another computer is moving one of these bots.", busy: left.busy }) : json(res, 200, { v: 1 });
    }
    const [, bot, size] = /^\/api\/bot-moves\/([\w-]{1,128})(\/size)?$/u.exec(path) ?? [];
    if (!bot) return PASS;
    if (!enabled || !moves) { req.resume(); return json(res, 404, { error: "Bots move into a team from My Cloud." }); }
    const onServer = moves.selfKind === "server";
    if ((onServer || size) && !owner(auth)) { req.resume(); return json(res, 403, { error: NOT_OWNER }); }
    if (size) {
      if (method !== "GET") { req.resume(); return json(res, 405, { error: "method not allowed" }); }
      const record = store.bot(bot);
      return record ? json(res, 200, { v: 1, ...await botMoveSize(dataDir, record) }) : json(res, 404, { error: "This bot is no longer here." });
    }
    if (method === "GET") {
      const state = moves.state(bot), away = auth.kind === "session" ? moves.leaving(bot) : null, leaving = away ? { leaving: away } : {};
      return state ? json(res, 200, { v: 1, ...state, ...leaving }) : json(res, 404, { error: "This bot is no longer here.", ...leaving });
    }
    if (method === "DELETE") {
      const asked = url.searchParams, holder = asked.get("team"), state = asked.get("state");
      if (holder !== null && (!TEAM_ID.test(holder) || (state !== "moving" && state !== "returning"))) return json(res, 400, { error: "send ?team=<id>&state=moving|returning, or neither" });
      const released = await moves.release(bot, holder === null ? null : { team: holder, back: state === "returning" }, { elsewhere: auth.kind === "session" });
      return "refused" in released ? json(res, 409, { error: released.refused }) : json(res, 200, { v: 1, released: true });
    }
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    const parsed = bodySchema.safeParse(await readBody(req, 512 * 1024));
    if (!parsed.success) return json(res, 400, { error: SEND });
    const body = parsed.data;
    if (body.state === "back") {
      const back = moves.back(bot, body.team);
      return "refused" in back ? json(res, 409, { error: back.refused }) : json(res, 200, { v: 1, released: true });
    }
    if (PLACE_STATES.has(body.state)) {
      if (!owner(auth)) return json(res, 403, { error: NOT_OWNER });
      const refusal = BEGINS.has(body.state) ? moves.refusal() : null;
      if (refusal) return json(res, 409, { error: refusal, shared: true });
    } else if (onServer) return json(res, 400, { error: SEND });
    if (body.state === "repoint") {
      const pointed = moves.repoint(bot, body.from, body.team);
      return "refused" in pointed ? json(res, 409, { error: pointed.refused }) : json(res, 200, { v: 1, movedTo: pointed.movedTo });
    }
    // `held: false`: no hold holds the bot any more (it lapsed, or was let go of); the move holds it again from the copy.
    const notHeld = () => (moves.state(bot)?.holding ? {} : { held: false });
    if (body.state === "arrived" || body.state === "place-arrived") {
      const arrived = await moves.arrived(bot, body.team, body.on);
      return "refused" in arrived ? json(res, 409, { error: arrived.refused, ...notHeld() }) : json(res, 200, { v: 1, ...arrived });
    }
    if (body.state === "moved" || body.state === "place-moved") {
      const moved = moves.moved(bot, body.team);
      return "refused" in moved ? json(res, 409, { error: moved.refused, ...notHeld() }) : json(res, 200, { v: 1, ...moved });
    }
    const answer = await moves.hold(bot, body.team, body.state === "returning" || body.state === "place-returning" ? { back: true, elsewhere: auth.kind === "session" }
      // Asked by a computer's own app, a hold never lapses there: the place it moves the bot to switches first.
      : { lapse: body.lapse === true && (moves.selfKind !== "computer" || auth.kind === "session") });
    if ("busy" in answer) return json(res, 409, { error: `${answer.busy} is answering. The move goes on once it is done.`, busy: answer.busy });
    if ("refused" in answer) return json(res, 409, { error: answer.refused, ...(answer.here ? { here: true } : {}), ...(answer.leaving ? { leaving: answer.leaving } : {}) });
    return json(res, 200, { v: 1, movedTo: answer.movedTo });
  };
}
