import { checkHold } from "./routine-check-pacing.ts";
import { randomUUID } from "node:crypto";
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
  return { ...routineRunDefinition(routine), id: randomUUID(), routineId: routine.id, routineName: routine.name, scheduledFor: event.receivedAt, status: "queued", manual: false, triggerSource: "schedule", createdAt: event.receivedAt, webhookId: `automation:${routine.id}`, deliveryId: event.id, event, eventDefinition: scriptIdentity(routine) };
}

export function priorEventPending(runs: readonly RoutineRun[], run: RoutineRun): boolean {
  return runs.slice(0, runs.indexOf(run)).some(other => other.routineId === run.routineId && ["queued", "running", "waiting"].includes(other.status));
}

export function enqueueAutomationEvent(id: string, value: unknown, deps: {
  now: number; runs: readonly RoutineRun[];
  receipt(webhookId: string, deliveryId: string): { id: string } | null;
  routine(id: string): Routine | undefined;
  missing(routine: Routine): boolean;
  commit(run: RoutineRun): void;
}): { id: string } {
  const event = automationEvent(value, deps.now), receipt = deps.receipt(`automation:${id}`, event.id);
  if (receipt) return receipt;
  const routine = deps.routine(id);
  const run = eventRun(routine, event, deps.runs, Boolean(routine && deps.missing(routine)));
  deps.commit(run);
  return { id: run.id };
}

export interface EventRunFields { event?: AutomationEvent; eventDefinition?: string; eventStarted?: boolean }

export function eventReady(run: RoutineRun, routine: Routine, runs: readonly RoutineRun[], checking: ReadonlySet<string>, now: number, fail: (message: string) => void): boolean {
  if (!routine.enabled || routine.schedule.type !== "event" || run.eventDefinition !== scriptIdentity(routine)) {
    fail("Event automation changed before its event ran"); return false;
  }
  if (priorEventPending(runs, run) || checking.has(routine.id)) return false;
  const hold = checkHold(runs.filter(other => other.status !== "queued"), routine.id, now);
  if (hold) { run.retryAt = now + 60_000; return false; }
  return true;
}
