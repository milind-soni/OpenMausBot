import type { IncomingMessage } from "node:http";
import { hasHiddenRoutineBots, routineForViewer, routineRunVisible, routineVisible, type VisibleSet } from "../bot-visibility.ts";
import { standInAmong } from "../host/stand-in-guard.ts";
import type { RequestAuth } from "../request-auth.ts";
import { routineModelRefusal, type RoutineModelChecks } from "../routine-input.ts";
import { routineLendRefusal } from "../routine-lending.ts";
import { runArgsOf } from "../routine-run-args.ts";
import { simulateAutomation } from "../simulate-automation.ts";
import { routineRunLimits } from "../routine-run-limits.ts";
import { routineHistoryFor, routineRunsFor } from "../routine-run-window.ts";
import type { Routine, RoutineManager, RoutineRequestCommit } from "../routines.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

interface RoutineAuthors {
  record(id: string, routine: Routine): void;
  authored(id: string, routine: Routine): boolean;
  remove(id: string): void;
}

interface CloudRoutineAuthors extends RoutineAuthors {
  wrote(id: string, writer: string): void;
  writer(id: string): string | undefined;
  recorded(id: string): boolean;
  forget(id: string): void;
}

export interface RoutineRouteDeps {
  weeklyChange?(auth:RequestAuth,id:string,revision:number,enabled:boolean):Routine|403|404|409|503;
  routines(): RoutineManager;
  visibleFor(auth: RequestAuth): VisibleSet;
  hiddenRoutineTarget(body: unknown, visible: VisibleSet): string | null;
  teamRoutines: {
    bodyRefusal(auth: RequestAuth, body: unknown): { status: number; error: string } | null;
    justMe(auth: RequestAuth, body: unknown, existingId?: string): unknown;
  };
  /** Whether a routine's author may no longer use its bot. */
  authorBarred?(routineId: string): boolean;
  standIns(): ReadonlyMap<string, { name: string }>;
  ownHomeOwner(auth: RequestAuth): boolean;
  routineLending(): { enabled: boolean; computers: readonly { id: string; owner?: string }[] } | boolean;
  routineModelChecks: RoutineModelChecks;
  withRoutineWriter<T>(writer: string, work: () => T): T;
  actorKey(auth: Extract<RequestAuth, { kind: "session" }>): string;
  cloudHome: boolean;
  cloudTeam: boolean;
  cloudOwnerKey: string | null;
  cloudOutsideKey: string;
  cloudNobodyKey: string;
  cloudOwnerSession(auth: RequestAuth): boolean;
  cloudOwnerPerson(writer: string): boolean;
  ownerOrAdmin(auth: RequestAuth): boolean;
  cloudRoutineAuthors: CloudRoutineAuthors | null;
  phonesRoutineAuthors: RoutineAuthors | null;
  phonesRoutineEdited(auth: RequestAuth, routine: Routine, ownerPrompt: boolean): void;
  moveFrozen(): boolean;
  /** Bots of this place are at work now (server/bots-working.ts). */
  botsWorking(): boolean;
  recordOwnerStartedRun(runId: string): void;
}

export function routineEdits(deps: RoutineRouteDeps, auth: RequestAuth, visible: VisibleSet, routines: RoutineManager) {
  const routineBodyRefusal = (body: unknown, existing?: Routine): { status: number; error: string } | null => {
    // Every bot a routine runs for passes the checks its first bot does.
    const named = (body as { botIds?: unknown } | null)?.botIds;
    // Trimmed as cleanRoutineBots stores them; a hidden extra bot is refused before any stand-in detail.
    const others = (Array.isArray(named) ? named : []).map((botId: unknown) => ({ botId: typeof botId === "string" ? botId.trim() : botId }));
    const hiddenOther = others.map((one) => deps.hiddenRoutineTarget(one, visible)).find(Boolean);
    if (hiddenOther) return { status: 404, error: hiddenOther };
    const hidden = deps.hiddenRoutineTarget(body, visible);
    const notYours = [body, ...others].map((one) => deps.teamRoutines.bodyRefusal(auth, one)).find(Boolean);
    const elsewhere = standInAmong(deps.standIns(), [(body as { botId?: unknown } | null)?.botId, ...others.map((one) => one.botId)]);
    if (elsewhere) return { status: 409, error: elsewhere.error };
    return hidden ? { status: 404, error: hidden } : notYours ?? routineLendRefusal(body, existing, deps.ownHomeOwner(auth), deps.routineLending() as never) ?? routineModelRefusal(body, deps.routineModelChecks, existing);
  };
  function create(body: unknown, reservedId?: string) {
    const writer = auth.kind === "session" ? deps.actorKey(auth) : deps.cloudNobodyKey;
    const routine = deps.withRoutineWriter(writer, () => routines.create(deps.teamRoutines.justMe(auth, body) as never, undefined, reservedId));
    if (deps.cloudRoutineAuthors && deps.cloudOwnerSession(auth)) deps.cloudRoutineAuthors.record(routine.id, routine);
    deps.cloudRoutineAuthors?.wrote(routine.id, writer);
    if (deps.ownerOrAdmin(auth)) deps.phonesRoutineAuthors?.record(routine.id, routine);
    return routine;
  }
  function update(id: string, body: unknown, before?: Routine, request?: RoutineRequestCommit & {action:"pause"|"resume"|"update"}) {
    const authors = deps.cloudRoutineAuthors ?? deps.phonesRoutineAuthors;
    const wasOwners = Boolean(before && authors?.authored(before.id, before));
    const previous = deps.cloudRoutineAuthors?.writer(id);
    const ownerWriterOnly = deps.cloudOwnerKey !== null && previous === deps.cloudOwnerKey && !deps.cloudRoutineAuthors?.recorded(id);
    const ownerAuthors = deps.cloudOwnerSession(auth) && (wasOwners || ownerWriterOnly ||
      (body && typeof body === "object" && "prompt" in body));
    const change = body && typeof body === "object" ? body as { prompt?: unknown; enabled?: unknown } : {};
    // Security invariant: turning on what someone who lost the bot wrote lends those words nobody's rights.
    const barred = deps.cloudTeam && deps.authorBarred?.(id) === true;
    const nobodys = deps.cloudTeam && (!previous || previous === deps.cloudNobodyKey || barred);
    const writer = ownerAuthors && deps.cloudOwnerKey ? deps.cloudOwnerKey
      : nobodys && auth.kind === "session" && "prompt" in change ? deps.actorKey(auth)
      : barred && change.enabled === true ? deps.cloudNobodyKey
      : previous === deps.cloudOutsideKey && !(body && typeof body === "object" && "prompt" in body) ? previous
      : auth.kind === "session" && (!deps.cloudOwnerSession(auth) || (deps.cloudTeam && previous === deps.cloudOutsideKey)) ? deps.actorKey(auth)
        : previous && !deps.cloudOwnerPerson(previous) ? previous : deps.cloudNobodyKey;
    const routine = deps.withRoutineWriter(writer, () => routines.update(id, deps.teamRoutines.justMe(auth, body, id) as never, request));
    if (routine) deps.phonesRoutineEdited(auth, routine, wasOwners || Boolean(body && typeof body === "object" && "prompt" in body));
    if (routine && deps.cloudRoutineAuthors) {
      if (!deps.cloudOwnerSession(auth)) deps.cloudRoutineAuthors.forget(routine.id);
      else if (ownerAuthors) deps.cloudRoutineAuthors.record(routine.id, routine);
      deps.cloudRoutineAuthors.wrote(routine.id, writer);
    }
    return routine;
  }
  return { routineBodyRefusal, create, update };
}

export function createRoutineRoutes(deps: RoutineRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }: RouteContext) => {
    const visible = deps.visibleFor(auth);
    const routines = deps.routines();
    if (path === "/api/routines" && method === "GET") {
      return json(res, 200, {
        routines: routines.listRoutines().filter((routine) => routineVisible(routine, visible)).map((routine) => routineForViewer(routine, visible)),
        runs: routineRunsFor((from, to) => routines.listRuns(from, to), url.searchParams).filter((run) => routineRunVisible(run, visible)),
        ...routineHistoryFor(routines, url.searchParams, (routine) => routineVisible(routine, visible)),
        runLimits: routineRunLimits(),
      });
    }
    const { routineBodyRefusal, create, update } = routineEdits(deps, auth, visible, routines);
    if (path === "/api/routines" && method === "POST") {
      const body = await readBody(req as IncomingMessage);
      const refused = routineBodyRefusal(body);
      if (refused) return json(res, refused.status, { error: refused.error });
      const routine = create(body);
      return json(res, 201, { routine });
    }
    if (path === "/api/routines/wake" && method === "GET") {
      return json(res, 200, deps.moveFrozen() ? { hold: false } : deps.botsWorking() ? { hold: true, reason: "running" } : routines.wakeHold());
    }
    const readOnly = (routine: Routine | undefined) => routine && hasHiddenRoutineBots(routine, visible);
    const refuseChange = () => json(res, 403, { error: "This routine is read-only." });
    const eventMatch = path.match(/^\/api\/routines\/([\w-]+)\/(events|simulate)$/);
    if (eventMatch && method === "POST") {
      const event = await readBody(req as IncomingMessage);
      const routine = routines.routineById(eventMatch[1]!);
      if (!routine || !routineVisible(routine, visible)) return json(res, 404, { error: "no such routine" });
      if (readOnly(routine)) return refuseChange();
      const refused = routineBodyRefusal(routine, routine);
      if (refused) return json(res, refused.status, { error: refused.error });
      if (eventMatch[2] === "simulate") return json(res, 200, await simulateAutomation(routine, event));
      return json(res, 202, { run: routines.enqueueEvent(routine.id, event) });
    }
    let routineMatch = path.match(/^\/api\/routines\/([\w-]+)\/run$/);
    if (routineMatch && method === "POST") {
      if (readOnly(routines.routineHeld(routineMatch[1]!))) return refuseChange();
      const asked = runArgsOf(await readBody(req as IncomingMessage));
      if (!asked.ok) return json(res, 400, { error: asked.error });
      const routine = asked.provided ? routines.routineById(routineMatch[1]!) : undefined;
      if (asked.provided && (!routine || !routineVisible(routine, visible))) return json(res, 404, { error: "no such routine" });
      const run = routines.runNow(routineMatch[1]!, undefined, asked.value);
      if (run && (deps.cloudHome ? deps.cloudOwnerSession(auth) : deps.ownerOrAdmin(auth))) deps.recordOwnerStartedRun(run.id);
      return run ? json(res, 201, { run }) : json(res, 404, { error: "no such routine" });
    }
    routineMatch = path.match(/^\/api\/routines\/([\w-]+)$/);
    if (routineMatch && method === "PATCH") {
      const id = routineMatch[1]!;
      const body = await readBody(req as IncomingMessage);
      const before = routines.routineById(id);
      if (body && typeof body === "object" && "expectedRevision" in body) {
        const current = deps.visibleFor(auth);
        if (!before || !routineRunVisible(before,current)) return json(res,404,{error:"no such routine"});
        if (!current.mayChangeRoutine(before) || hasHiddenRoutineBots(before,current) || deps.authorBarred?.(id)) return refuseChange();
        if (typeof body.expectedRevision!=="number" || !Number.isSafeInteger(body.expectedRevision) ||
            !("enabled" in body) || typeof body.enabled !== "boolean" || Object.keys(body).length!==2)
          return json(res,422,{error:"Invalid routine change"});
        if (body.expectedRevision!==before.updatedAt || deps.moveFrozen())
          return json(res,409,{error:"Routine changed or in use. Refresh and try again."});
        const result=deps.weeklyChange?.(auth,id,body.expectedRevision,body.enabled) ?? 403;
        return typeof result==="number" ? json(res,result,{error:"Routine unavailable. Refresh and try again."})
          : json(res,200,{routine:result});
      }
      if (readOnly(before)) return refuseChange();
      const refused = routineBodyRefusal(body, before);
      if (refused) return json(res, refused.status, { error: refused.error });
      const routine = update(id, body, before);
      return routine ? json(res, 200, { routine }) : json(res, 404, { error: "no such routine" });
    }
    if (routineMatch && method === "DELETE") {
      const id = routineMatch[1]!;
      if (readOnly(routines.routineHeld(id))) return refuseChange();
      const removed = routines.remove(id);
      if (removed) (deps.cloudRoutineAuthors ?? deps.phonesRoutineAuthors)?.remove(id);
      return removed ? json(res, 200, { ok: true }) : json(res, 404, { error: "no such routine" });
    }
    if (path === "/api/routine-runs/seen-all" && method === "POST") {
      return json(res, 200, { runs: routines.markAllSeen((run) => routineVisible(run, visible)) });
    }
    const runMatch = path.match(/^\/api\/routine-runs\/([\w-]+)\/(cancel|seen)$/);
    if (runMatch && method === "POST") {
      if (runMatch[2] === "cancel") {
        const saved = routines.runById(runMatch[1]!);
        if (saved && readOnly(routines.routineHeld(saved.routineId))) return refuseChange();
      }
      const run = runMatch[2] === "cancel"
        ? await routines.cancelRun(runMatch[1]!)
        : routines.markSeen(runMatch[1]!);
      return run ? json(res, 200, { run }) : json(res, 404, { error: "no such active run" });
    }
    return PASS;
  };
}
