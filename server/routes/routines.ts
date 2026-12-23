import type { IncomingMessage } from "node:http";
import { routineForViewer, routineRunVisible, routineVisible, type VisibleSet } from "../bot-visibility.ts";
import { standInAmong } from "../host/stand-in-guard.ts";
import type { RequestAuth } from "../request-auth.ts";
import { isRestrictedRole, narrowRole } from "../roles.ts";
import { routineModelRefusal, type RoutineModelChecks } from "../routine-input.ts";
import { routineLendRefusal } from "../routine-lending.ts";
import { runArgsOf } from "../routine-run-args.ts";
import { simulateAutomation } from "../simulate-automation.ts";
import { routineRunLimits } from "../routine-run-limits.ts";
import { routineHistoryFor, routineRunsFor } from "../routine-run-window.ts";
import type { Routine, RoutineManager } from "../routines.ts";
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
  routines(): RoutineManager;
  visibleFor(auth: RequestAuth): VisibleSet;
  hiddenRoutineTarget(body: unknown, visible: VisibleSet): string | null;
  teamRoutines: {
    bodyRefusal(auth: RequestAuth, body: unknown): { status: number; error: string } | null;
    justMe(auth: RequestAuth, body: unknown, existingId?: string): unknown;
  };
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
  recordOwnerStartedRun(runId: string): void;
}

export function createRoutineRoutes(deps: RoutineRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }: RouteContext) => {
    const visible = deps.visibleFor(auth);
    const routines = deps.routines();
    const callerRole = auth.kind === "session" ? auth.session?.role : undefined;
    if (path === "/api/routines" && method === "GET") {
      return json(res, 200, {
        routines: routines.listRoutines().filter((routine) => routineVisible(routine, visible)).map((routine) => routineForViewer(routine, visible)),
        runs: routineRunsFor((from, to) => routines.listRuns(from, to), url.searchParams).filter((run) => routineRunVisible(run, visible)),
        ...routineHistoryFor(routines, url.searchParams, (routine) => routineVisible(routine, visible)),
        runLimits: routineRunLimits(),
      });
    }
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
    if (path === "/api/routines" && method === "POST") {
      const body = await readBody(req as IncomingMessage);
      const refused = routineBodyRefusal(body);
      if (refused) return json(res, refused.status, { error: refused.error });
      const writer = auth.kind === "session" ? deps.actorKey(auth) : deps.cloudNobodyKey;
      const createOptions = isRestrictedRole(callerRole) ? { createdByRole: callerRole } : undefined;
      const routine = deps.withRoutineWriter(writer, () =>
        createOptions
          ? routines.create(deps.teamRoutines.justMe(auth, body) as never, undefined, createOptions)
          : routines.create(deps.teamRoutines.justMe(auth, body) as never),
      );
      if (deps.cloudRoutineAuthors && deps.cloudOwnerSession(auth)) deps.cloudRoutineAuthors.record(routine.id, routine);
      deps.cloudRoutineAuthors?.wrote(routine.id, writer);
      if (deps.ownerOrAdmin(auth)) deps.phonesRoutineAuthors?.record(routine.id, routine);
      return json(res, 201, { routine });
    }
    if (path === "/api/routines/wake" && method === "GET") {
      return json(res, 200, deps.moveFrozen() ? { hold: false } : routines.wakeHold());
    }
    const eventMatch = path.match(/^\/api\/routines\/([\w-]+)\/(events|simulate)$/);
    if (eventMatch && method === "POST") {
      const event = await readBody(req as IncomingMessage);
      const routine = routines.routineById(eventMatch[1]!);
      if (!routine || !routineVisible(routine, visible)) return json(res, 404, { error: "no such routine" });
      const refused = routineBodyRefusal(routine, routine);
      if (refused) return json(res, refused.status, { error: refused.error });
      if (eventMatch[2] === "simulate") return json(res, 200, await simulateAutomation(routine, event));
      return json(res, 202, { run: routines.enqueueEvent(routine.id, event) });
    }
    let routineMatch = path.match(/^\/api\/routines\/([\w-]+)\/run$/);
    if (routineMatch && method === "POST") {
      const id = routineMatch[1]!;
      const existing = routines.listRoutines().find((candidate) => candidate.id === id);
      if (!existing || !routineVisible(existing, visible)) return json(res, 404, { error: "no such routine" });
      const narrowed = narrowRole(existing.createdByRole, callerRole);
      if (!narrowed.ok) return json(res, 403, { error: narrowed.error });
      const asked = runArgsOf(await readBody(req as IncomingMessage));
      if (!asked.ok) return json(res, 400, { error: asked.error });
      const run = routines.runNow(id, narrowed.role === undefined ? undefined : { overrideRole: narrowed.role }, asked.value);
      if (run && (deps.cloudHome ? deps.cloudOwnerSession(auth) : deps.ownerOrAdmin(auth))) deps.recordOwnerStartedRun(run.id);
      return run ? json(res, 201, { run }) : json(res, 404, { error: "no such routine" });
    }
    routineMatch = path.match(/^\/api\/routines\/([\w-]+)$/);
    if (routineMatch && method === "PATCH") {
      const id = routineMatch[1]!;
      const body = await readBody(req as IncomingMessage);
      const existing = routines.listRoutines().find((candidate) => candidate.id === id);
      if (!existing || !routineVisible(existing, visible)) return json(res, 404, { error: "no such routine" });
      if (isRestrictedRole(callerRole) && (!existing.createdByRole || existing.createdByRole !== callerRole)) {
        return json(res, 403, { error: "Cannot modify a routine owned by another role." });
      }
      const refused = routineBodyRefusal(body, existing);
      if (refused) return json(res, refused.status, { error: refused.error });
      const authors = deps.cloudRoutineAuthors ?? deps.phonesRoutineAuthors;
      const before = authors ? existing : undefined;
      const wasOwners = Boolean(before && authors?.authored(before.id, before));
      const previous = deps.cloudRoutineAuthors?.writer(id);
      const ownerWriterOnly = deps.cloudOwnerKey !== null && previous === deps.cloudOwnerKey && !deps.cloudRoutineAuthors?.recorded(id);
      const ownerAuthors = deps.cloudOwnerSession(auth) && (wasOwners || ownerWriterOnly ||
        (body && typeof body === "object" && "prompt" in body));
      const writer = ownerAuthors && deps.cloudOwnerKey ? deps.cloudOwnerKey
        : previous === deps.cloudOutsideKey && !(body && typeof body === "object" && "prompt" in body) ? previous
        : auth.kind === "session" && (!deps.cloudOwnerSession(auth) || (deps.cloudTeam && previous === deps.cloudOutsideKey)) ? deps.actorKey(auth)
          : previous && !deps.cloudOwnerPerson(previous) ? previous : deps.cloudNobodyKey;
      const routine = deps.withRoutineWriter(writer, () =>
        isRestrictedRole(callerRole)
          ? routines.update(id, deps.teamRoutines.justMe(auth, body, id) as never, undefined, { createdByRole: callerRole })
          : routines.update(id, deps.teamRoutines.justMe(auth, body, id) as never),
      );
      if (routine) deps.phonesRoutineEdited(auth, routine, wasOwners || Boolean(body && typeof body === "object" && "prompt" in body));
      if (routine && deps.cloudRoutineAuthors) {
        if (!deps.cloudOwnerSession(auth)) deps.cloudRoutineAuthors.forget(routine.id);
        else if (ownerAuthors) deps.cloudRoutineAuthors.record(routine.id, routine);
        deps.cloudRoutineAuthors.wrote(routine.id, writer);
      }
      return routine ? json(res, 200, { routine }) : json(res, 404, { error: "no such routine" });
    }
    if (routineMatch && method === "DELETE") {
      const id = routineMatch[1]!;
      const existing = routines.listRoutines().find((candidate) => candidate.id === id);
      if (!existing || !routineVisible(existing, visible)) return json(res, 404, { error: "no such routine" });
      if (isRestrictedRole(callerRole) && (!existing.createdByRole || existing.createdByRole !== callerRole)) {
        return json(res, 403, { error: "Cannot delete a routine owned by another role." });
      }
      const removed = routines.remove(id);
      if (removed) (deps.cloudRoutineAuthors ?? deps.phonesRoutineAuthors)?.remove(id);
      return removed ? json(res, 200, { ok: true }) : json(res, 404, { error: "no such routine" });
    }
    if (path === "/api/routine-runs/seen-all" && method === "POST") {
      return json(res, 200, { runs: routines.markAllSeen((run) => routineRunVisible(run, visible)) });
    }
    const runMatch = path.match(/^\/api\/routine-runs\/([\w-]+)\/(cancel|seen)$/);
    if (runMatch && method === "POST") {
      const runId = runMatch[1]!;
      if (!visible.everything || isRestrictedRole(callerRole)) {
        const targetRun = routines.listRuns().find((candidate) => candidate.id === runId);
        if (!targetRun || !routineRunVisible(targetRun, visible)) {
          return json(res, 404, { error: "no such active run" });
        }
        if (runMatch[2] === "cancel" && isRestrictedRole(callerRole)) {
          const owner = routines.listRoutines().find((candidate) => candidate.id === targetRun.routineId);
          const ownerRole = owner?.createdByRole ?? targetRun.sessionRole;
          if (!ownerRole || ownerRole !== callerRole) {
            return json(res, 403, { error: "Cannot cancel a routine run owned by another role." });
          }
        }
      }
      const run = runMatch[2] === "cancel"
        ? await routines.cancelRun(runId)
        : routines.markSeen(runId);
      return run ? json(res, 200, { run }) : json(res, 404, { error: "no such active run" });
    }
    return PASS;
  };
}
