import { scriptsRefused } from "./routine-script-place.ts";
import { checkHold } from "./routine-check-pacing.ts";
import { createHash, randomUUID } from "node:crypto";
import { routineRunDefinition } from "./routine-run-definition.ts";
import { scriptIdentity } from "./routine-script-runs.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import { z } from "zod";
import { jsonWithin } from "./routine-script.ts";
import type { RoutineScriptJson } from "../shared/routines.ts";

export const AUTOMATION_EVENT_BYTES = 32 * 1024;
export const AUTOMATION_EVENT_PENDING = 32;
export interface AutomationEvent { id: string; type: string; data: RoutineScriptJson; receivedAt: number }
export const automationEventSchema = z.object({
  id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
  type: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
  data: z.unknown().optional(),
}).strict();

export function automationEvent(value: unknown, now: number): AutomationEvent {
  const parsed = automationEventSchema.safeParse(value);
  if (!parsed.success) throw Object.assign(new Error("An event needs id, type, and optional JSON data"), { status: 400 });
  const data = parsed.data.data ?? null;
  const error = jsonWithin(data, AUTOMATION_EVENT_BYTES, "Event data");
  if (!error.ok) throw Object.assign(new Error(error.error), { status: 400 });
  return { ...parsed.data, data: error.value, receivedAt: now };
}

export function eventRun(routine: Routine | undefined, event: AutomationEvent, runs: readonly RoutineRun[], missing: boolean): RoutineRun {
  if (!routine?.enabled || routine.schedule.type !== "event" || !routine.script) throw Object.assign(new Error("No enabled event automation with that id"), { status: 409 });
  if (missing) throw Object.assign(new Error("The assigned bot no longer exists"), { status: 410 });
  if (runs.filter(run => run.routineId === routine.id && ["queued", "running", "waiting"].includes(run.status)).length >= AUTOMATION_EVENT_PENDING) throw Object.assign(new Error("Event queue is full; retry with the same event id later"), { status: 429 });
  return { ...routineRunDefinition(routine), sourceThreadId: routine.sourceThreadId, id: randomUUID(), routineId: routine.id, routineName: routine.name, scheduledFor: event.receivedAt, status: "queued", manual: false, triggerSource: "schedule", createdAt: event.receivedAt, webhookId: `automation:${routine.id}`, deliveryId: event.id, event, eventDefinition: scriptIdentity(routine) };
}

export function priorEventPending(runs: readonly RoutineRun[], run: RoutineRun): boolean {
  for (const other of runs) {
    if (other === run) break;
    if (other.routineId === run.routineId && ["queued", "running", "waiting"].includes(other.status)) return true;
  }
  return false;
}

export interface EventOrigin { source: "app" | "webhook"; triggerId: string; deliveryId: string; botId: string }
export function enqueueAutomationEvent(id: string, value: unknown, deps: {
  origin?: EventOrigin;
  now: number; runs: readonly RoutineRun[];
  receipt(webhookId: string, deliveryId: string): { id: string } | null;
  routine(id: string): Routine | undefined;
  missing(routine: Routine): boolean;
  commit(run: RoutineRun): void;
}): { id: string } {
  const event = automationEvent(value, deps.now), origin = deps.origin;
  if (event.type === "workflow.timeout" || event.id.startsWith("timeout:")) throw Object.assign(new Error("Reserved workflow event"), { status: 400 });
  const receipt = deps.receipt(origin?.triggerId ?? "automation:" + id, origin?.deliveryId ?? event.id);
  if (receipt) return receipt;
  const routine = deps.routine(id);
  const run = eventRun(routine, event, deps.runs, Boolean(routine && deps.missing(routine)));
  if (origin) {
    if (run.botId !== origin.botId) throw Object.assign(new Error("Event automation belongs to a different bot"), { status: 403 });
    run.webhookId = origin.triggerId;
    run.deliveryId = origin.deliveryId;
    run.triggerSource = "webhook";
    if (origin.source === "app") run.eventSource = "app";
  }
  deps.commit(run);
  return { id: run.id };
}

export interface EventRunFields { event?: AutomationEvent; eventDefinition?: string; eventStarted?: boolean }

export function eventReady(run: RoutineRun, routine: Routine, runs: readonly RoutineRun[], checking: ReadonlySet<string>, now: number): boolean {
  if (checking.has(routine.id) || priorEventPending(runs, run)) return false;
  const waiting = routine.scriptRun;
  if (waiting?.result === "pending" && waiting.resume && run.event &&
      (run.event.type === "workflow.timeout" || !matchesResume(waiting.resume, run.event))) return true;
  const hold = checkHold(runs.filter(other => other.routineId === routine.id && other.status !== "queued"), routine, now);
  if (hold) { run.retryAt = now + 60_000; return false; }
  return true;
}

export function eventRouter(manager: () => Pick<import("./routines.ts").RoutineManager, "routineHeld" | "enqueueEvent">) {
  const check = (id: string, botId: string) => {
    const target = manager().routineHeld(id);
    if (scriptsRefused()) throw Object.assign(new Error("External code routes need a personal workspace"), { status: 403 });
    if (!target?.enabled || target.botId !== botId || !target.script || target.schedule.type !== "event")
      throw Object.assign(new Error("Choose an enabled event script owned by this bot"), { status: 409 });
  };
  return {
    check,
    deliver(id: string, origin: EventOrigin, data: unknown) {
      check(id, origin.botId);
      const key = createHash("sha256").update(JSON.stringify([origin.source, origin.triggerId, origin.deliveryId])).digest("hex");
      return manager().enqueueEvent(id, { id: key, type: origin.source === "app" ? "app.event" : "webhook.received", data }, origin);
    },
  };
}
export type EventRouter = ReturnType<typeof eventRouter>;

type Checkpoint = NonNullable<NonNullable<Routine["scriptRun"]>["resume"]>;
export function matchesResume(saved: Checkpoint, event: AutomationEvent): boolean {
  if (event.type === "workflow.timeout") return event.id === "timeout:" + saved.token;
  if (saved.at !== undefined && event.receivedAt >= saved.at) return false;
  if (!saved.types.includes(event.type)) return false;
  const data = event.data;
  return saved.key === undefined || Boolean(data && typeof data === "object" && !Array.isArray(data) && data.key === saved.key);
}

export function startEvent(run: RoutineRun, routine: Routine, save: () => void) {
  const before = routine.scriptRun, source = run.triggerSource;
  if (before?.resume && run.event) {
    if (!matchesResume(before.resume, run.event)) return;
    if (before.resume.external) run.triggerSource = "webhook";
    consumeCheckpoint(routine);
  }
  run.eventStarted = true;
  try { save(); } catch (error) {
    routine.scriptRun = before;
    run.triggerSource = source;
    delete run.eventStarted;
    throw error;
  }
}

export function consumeCheckpoint(routine: Routine): void {
  const script = routine.scriptRun;
  if (!script?.resume) return;
  routine.scriptRun = { ...script };
  delete routine.scriptRun.resume;
  if (script.result === "pending") routine.scriptRun.result = "unknown";
}

export function dueTimeouts(routines: Routine[], runs: RoutineRun[], now: number) {
  const ended: Routine[] = [];
  const due: RoutineRun[] = [];
  for (const routine of routines) {
    const saved = routine.scriptRun?.resume;
    if (!routine.enabled || !saved?.at || saved.at > now || routine.schedule.type !== "event") continue;
    const existing = runs.find(run => run.routineId === routine.id && run.event &&
      (run.event.id === "timeout:" + saved.token || (run.status === "queued" && matchesResume(saved, run.event))));
    if (existing) {
      if (existing.status !== "queued") ended.push(routine);
      continue;
    }
    const timer = eventRun(routine, { id: "timeout:" + saved.token, type: "workflow.timeout", receivedAt: now, data: { at: saved.at } }, [], false);
    if (saved.external) timer.triggerSource = "webhook";
    due.push(timer);
  }
  return { due, ended };
}

export function validateEventRun(run: RoutineRun, routine?: Routine): string | undefined {
  if (!routine?.script || routine.schedule.type !== "event" || run.eventDefinition !== scriptIdentity(routine) ||
    (!routine.enabled && !run.checkKey)) return "Event automation changed before its event ran";
  if (run.event?.type === "workflow.timeout" && !run.eventStarted && !run.checkKey && routine.scriptRun?.resume?.token !== run.event.id.slice(8))
    return "This checkpoint has already ended";
  return undefined;
}

/** Code delivery to an automation is set up only in the owning bot's own workspace conversation: never for another bot, from outside or for a guest, or on a team Cloud. */
export function codeDeliveryRefused(request: { kind: string; forBotId?: unknown; operation?: object }, elsewhere: boolean): boolean {
  const operation = (request.operation ?? {}) as { trigger?: unknown; webhook?: unknown };
  const route = request.kind === "app" ? operation.trigger : request.kind === "webhook" ? operation.webhook : undefined;
  return Boolean(route && typeof route === "object" && "automationId" in route && (request.forBotId || elsewhere));
}
