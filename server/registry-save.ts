import { approvalModeFor, approvalModeWidens, type ApprovalFields } from "../shared/approval-mode.ts";
import { isDeepStrictEqual } from "node:util";

import { registrySaveFailure, type RegistryFile } from "../shared/registry-save-failure.ts";
import { BOTS_SAVE_CHECK_ENV } from "./registry-store.ts";
import type { TaskPatch } from "./store.ts";

export class RegistrySaveError extends Error {
  constructor(action: string, file: RegistryFile, cause: unknown) {
    super(registrySaveFailure(action, file, (cause as { code?: unknown } | null)?.code), { cause });
  }
}

export function saveRegistryFor(file: RegistryFile, action: string, save: () => void): void {
  try { save(); } catch (error) { throw new RegistrySaveError(action, file, error); }
}

/** Memory changes only once the file holds them; a failed save restores the record and its threads in place.
 * `touched` lists the tasks `change` mutates in place, and the snapshot copies only those and the record's own fields:
 * pass it when `change` mutates nothing else (it may replace the `tasks` list, never edit it in place). An empty list
 * suits a change that only adds or removes threads, by assigning a new list. Without it every task on the record is
 * copied. In tests and fixture servers a change that edits a task `touched` does not list, or the list in place, throws:
 * its rollback would miss it, and a layout that writes rows would not write it. */
export function commitRegistryChange(record: { tasks?: object[] }, file: RegistryFile, action: string, save: () => void,
  change: () => void, onRollback?: () => void, touched?: readonly object[]): void {
  const rollback = snapshot(record, touched);
  const check = touched && checksNaming() ? untouched(record, touched, action) : undefined;
  change();
  try { check?.(); } catch (error) {
    rollback();
    throw error;
  }
  try { save(); } catch (error) {
    rollback();
    onRollback?.();
    throw new RegistrySaveError(action, file, error);
  }
}

function snapshot(record: { tasks?: object[] }, touched?: readonly object[]): () => void {
  const { tasks, ...fields } = record;
  const saved = structuredClone(fields);
  if (touched) {
    const savedTasks = touched.map((task) => structuredClone(task));
    return () => {
      restore(record, tasks ? { ...saved, tasks } : saved);
      touched.forEach((task, index) => restore(task, savedTasks[index]!));
    };
  }
  const list = tasks ? [...tasks] : undefined;
  const states = list?.map((task) => structuredClone(task));
  return () => {
    restore(record, tasks ? { ...saved, tasks } : saved);
    if (tasks && list) tasks.splice(0, tasks.length, ...list);
    list?.forEach((task, index) => restore(task, states![index]!));
  };
}

const checksNaming = () => process.env.VITEST !== undefined || process.env[BOTS_SAVE_CHECK_ENV] === "1";

/** Copies every task `touched` leaves out; the returned check throws when the change edited one, or the list in place. */
function untouched(record: { tasks?: object[] }, touched: readonly object[], action: string): () => void {
  const tasks = record.tasks, contents = tasks ? [...tasks] : [];
  const others = contents.filter((task) => !touched.includes(task)).map((task) => ({ task, before: structuredClone(task) }));
  return () => {
    // Both are put back before either error, so a change that did both leaves nothing behind.
    const edited = others.filter(({ task, before }) => !isDeepStrictEqual(task, before));
    for (const { task, before } of edited) restore(task, before);
    if (tasks && (tasks.length !== contents.length || tasks.some((task, index) => task !== contents[index]))) {
      tasks.splice(0, tasks.length, ...contents);
      throw new Error(`${action}: the change edited the thread list in place; assign a new list, or name every thread (ownerChanged)`);
    }
    if (edited.length) throw new Error(`${action}: the change edited threads its save does not name (${edited.map(({ task }) => (task as { threadId?: unknown }).threadId).join(", ")}); add them to its ThreadChange`);
  };
}

function restore(target: object, saved: object): void {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(saved, key)) delete (target as Record<string, unknown>)[key];
  }
  Object.assign(target, saved);
}

const PERMISSION_FIELDS = ["approvalMode", "autoApprove", "alwaysAllow"] as const;

/**
 * The only task changes whose save may wait (server/save-batch.ts saveLater), because losing the last second of them in
 * a crash changes nothing a turn or a person relies on:
 * - `lastContextModel` (which model the last context reading was for): lost, the next compaction check reads the
 *   context size as unmeasured, as after a fresh start.
 * - `unread: true` set by a turn's own end (`turnEnd`): lost, a thread that just answered shows as read.
 * - `usage` (addTaskUsage, not a patch): lost, the thread's token counters are short by the last turn. Plan limits and
 *   billing read their own ledgers, not these.
 * Everything else is saved before the call returns: an engine session set or cleared, which engine has the thread, what
 * was handed to it, when the person last wrote, read marks, a person's own unread mark, titles, grants.
 */
const DEFERRABLE_FIELDS: ReadonlySet<string> = new Set(["lastContextModel"]);

export const deferrablePatch = (patch: TaskPatch, turnEnd = false): boolean => {
  const keys = Object.keys(patch);
  return keys.length > 0 && (keys.every((key) => DEFERRABLE_FIELDS.has(key)) || (turnEnd && keys.length === 1 && patch.unread === true));
};

export const touchesPermissions = (patch: TaskPatch): boolean => PERMISSION_FIELDS.some((key) => Object.hasOwn(patch, key));

/** A revocation stays live when its save fails; a widening never does. */
export function keptRevocation(before: ApprovalFields, after: ApprovalFields, patch: TaskPatch): TaskPatch | undefined {
  const fields = PERMISSION_FIELDS.filter((key) => Object.hasOwn(patch, key));
  if (!fields.length) return undefined;
  const allowed = before.alwaysAllow ?? [];
  if (approvalModeWidens(approvalModeFor(before), approvalModeFor(after))) return undefined;
  if ((after.alwaysAllow ?? []).some((key) => !allowed.includes(key))) return undefined;
  return structuredClone(Object.fromEntries(fields.map((key) => [key, patch[key]])));
}
