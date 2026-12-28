// The engines' usage limits and the automations that wait for them to reset. All four need admin scope
// (request-auth's default):
//   GET  /api/limit-resets              each engine's limit: how full, when it resets, whether it refuses work
//   POST /api/limit-resets/continue     {botId, threadId}: the stopped turn's "Continue when your limit resets"
//   POST /api/limit-resets/after-reset  {routineId, engine}: move only that automation's next run past the reset
//   POST /api/limit-resets/release      {engine}: "Try again now", end the engine's limit hold at once
import { AFTER_RESET_MS, type LimitResetSchedule } from "../../shared/limit-reset.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { LimitResetClock } from "../limit-resets.ts";
import { LIMIT_RECHECK_MS } from "../limit-poll.ts";
import type { RoutineRequestService } from "../routine-requests.ts";
import type { Routine, RoutineManager } from "../routines.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface LimitResetRouteDeps {
  workspaceRun?: string;
  clock: LimitResetClock;
  now?: () => number;
  routines: RoutineManager;
  requests: Pick<RoutineRequestService, "submit">;
  /** The conversation's title, or null when the bot has no such conversation. */
  threadTitle(botId: string, threadId: string): string | null;
  /** The engine this conversation runs on now. */
  threadEngine(botId: string, threadId: string): string | undefined;
  engineName(engine: string): string;
  /** The automation made, for whoever's it is (a Cloud home's authors); no auth when the setting made it. */
  created?(routineId: string, auth?: RequestAuth): void;
}

const MAX_TITLE = 60;

/** What the continuation is told: the previous turn stopped on the limit, so it picks up from there without redoing work. */
export function continueInstructions(title: string, engine: string): string {
  return `Continue the conversation “${title}” where it stopped. Your previous turn here was cut off because ${engine}'s usage limit ` +
    "was reached before you finished. Read the conversation, pick up exactly where you left off and finish the work; do not redo " +
    "what is already done. Then say in a sentence or two what you finished.";
}

function waitingIn(routines: readonly Routine[], botId: string, threadId: string, engine?: string): Routine | undefined {
  return routines.find((routine) => routine.enabled && routine.botId === botId && routine.sourceThreadId === threadId &&
    routine.schedule.type === "limit_reset" && routine.schedule.repeat === "once" && (engine === undefined || routine.schedule.engine === engine));
}

/** What a requester is told once the limit that stopped work it handed to `who` has reset. */
export function pickUpInstructions(title: string, who: string, engine: string): string {
  return `In the conversation “${title}”, ${who} stopped on ${engine}'s usage limit while working on what was handed to it, ` +
    "and that limit has now reset. Read the conversation: if that work is finished or another teammate took it over, say so in " +
    `one sentence and stop. Otherwise hand the rest back to ${who} with coordinate_bots, saying what is already done, and carry on.`;
}

/** Waits for another engine's limit than the conversation's own, with its own words: a requester waiting on its teammate. */
export interface ResetWait { engine: string; who: string }

const text = (value: unknown, max: number) => typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;
// Ids are taken exactly as sent: the visibility checks before this route (a team phone, the relay) look at the raw id,
// so a padded id that only matched after trimming would reach a conversation those checks never saw.
const exactId = (value: unknown) => typeof value === "string" && value && value.length <= 128 && value === value.trim() ? value : null;

export type ContinueAfterReset =
  | { ok: true; status: 200 | 201; routine: Routine | undefined; messageId?: string }
  | { ok: false; status: number; error: string };

/** Sets up the one-time automation that continues a conversation once its engine's limit resets, or with `wait` once a
 * teammate's engine's does; 200 with the one already waiting on that engine when there is one. */
export async function continueAfterReset(deps: LimitResetRouteDeps, botId: string, threadId: string, auth?: RequestAuth, wait?: ResetWait): Promise<ContinueAfterReset> {
  const title = deps.threadTitle(botId, threadId);
  if (title === null) return { ok: false, status: 404, error: "no such conversation" };
  const engine = wait?.engine ?? deps.threadEngine(botId, threadId);
  const existing = waitingIn(deps.routines.listRoutines(), botId, threadId, engine);
  if (existing) return { ok: true, status: 200, routine: existing };
  if (!engine) return { ok: false, status: 409, error: "This conversation has no engine to wait for." };
  const short = title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1).trimEnd()}…` : title;
  const schedule: Omit<LimitResetSchedule, "at"> = { type: "limit_reset", engine, repeat: "once" };
  const routine = wait
    ? { name: `Pick up “${short}”`.slice(0, 80), instructions: pickUpInstructions(short, wait.who, deps.engineName(engine)) }
    : { name: `Continue “${short}”`.slice(0, 80), instructions: continueInstructions(short, deps.engineName(engine)) };
  try {
    const submitted = await deps.requests.submit({ botId, threadId, proposal: { action: "create", routine: { ...routine, schedule } } });
    const routineId = submitted.result?.resultId;
    const made = routineId ? deps.routines.listRoutines().find((candidate) => candidate.id === routineId) : undefined;
    if (made) deps.created?.(made.id, auth);
    return { ok: true, status: 201, routine: made, messageId: submitted.messageId };
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    return { ok: false, status: typeof status === "number" ? status : 400, error: error instanceof Error ? error.message : String(error) };
  }
}

export function createLimitResetRoutes(deps: LimitResetRouteDeps): RouteHandler {
  const report = (rail: boolean) => rail ? { ...deps.clock.report(), workspaceRun: deps.workspaceRun } : deps.clock.report();
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path === "/api/limit-resets" && method === "GET") {
      res.setHeader("cache-control", "no-store");
      // Check again reads usage again unless it was read moments ago; a background look keeps to the five-minute read.
      const refresh = url.searchParams.get("refresh") === "1";
      const rail = url.searchParams.get("rail") === "1";
      if (rail && refresh && url.searchParams.get("run") !== deps.workspaceRun) return json(res, 409, { error: "Workspace changed" });
      const fresh = deps.clock.ensureFresh(refresh ? LIMIT_RECHECK_MS : undefined, { refresh });
      if (refresh || deps.clock.report().checkedAt === 0) await fresh;
      return json(res, 200, report(rail));
    }
    if (path === "/api/limit-resets/release" && method === "POST") {
      const body = await readBody(req, 4096) as Record<string, unknown> | null;
      const engine = exactId(body?.engine);
      if (!engine) return json(res, 400, { error: "engine is required" });
      const rail = url.searchParams.get("rail") === "1";
      if (rail && (!deps.workspaceRun || body?.workspaceRun !== deps.workspaceRun)) return json(res, 409, { error: "Workspace changed" });
      deps.clock.release(engine);
      return json(res, 200, report(rail));
    }
    if (path === "/api/limit-resets/continue" && method === "POST") {
      const body = await readBody(req, 4096) as Record<string, unknown> | null;
      const botId = exactId(body?.botId), threadId = exactId(body?.threadId);
      if (!botId || !threadId) return json(res, 400, { error: "botId and threadId are required" });
      const made = await continueAfterReset(deps, botId, threadId, auth);
      return json(res, made.status, made.ok ? { routine: made.routine, ...(made.messageId ? { messageId: made.messageId } : {}) } : { error: made.error });
    }
    if (path === "/api/limit-resets/after-reset" && method === "POST") {
      const body = await readBody(req, 4096) as Record<string, unknown> | null;
      const routineId = text(body?.routineId, 200), engine = text(body?.engine, 128);
      if (!routineId || !engine) return json(res, 400, { error: "routineId and engine are required" });
      const reset = deps.clock.resetAt(engine);
      if (reset === null) return json(res, 409, { error: "That limit's reset time is not known yet." });
      const routine = deps.routines.deferNextRun(routineId, Math.max(reset + AFTER_RESET_MS, (deps.now ?? Date.now)()));
      return routine ? json(res, 200, { routine }) : json(res, 404, { error: "no such automation" });
    }
    return PASS;
  };
}
