import type { GroupTask, WireTask } from "../shared/wire.ts";
import type { ModelSelection } from "./contracts.ts";
import type { GroupTaskRecord, TaskRecord } from "./store.ts";

export function toWireGroupTask({ archiveReadId: _archiveReadId, ...task }: GroupTaskRecord): GroupTask {
  return task;
}

export type TaskWirePrivateKeys = "archiveReadId" | "resumeCursors" | "lastInstanceId" | "handedMessages" | "appliedCompactionId" | "contextFloor" | "lastContextModel" | "incidentRetryFor" | "surfaceSource" | "askedAt" | "strictModel" | "botApiRoot" | "sendFrom" | "replacementApplied";
export type TaskWireDerivedKeys = "surfaceAuto" | "followsBotModel";
export type TaskWireProjection = Pick<TaskRecord, Exclude<keyof TaskRecord, TaskWirePrivateKeys>> & Pick<WireTask, TaskWireDerivedKeys>;
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
type AssertSameKeys<A, B> = [keyof A] extends [keyof B] ? ([keyof B] extends [keyof A] ? true : never) : never;
/** TS lets an optional extra field through (a type without it still extends {field?: T}), so keys are checked too. */
export type TaskWireProjectionIsExact = AssertExact<WireTask, TaskWireProjection> & AssertSameKeys<WireTask, TaskWireProjection>;
export const taskWireProjectionIsExact: TaskWireProjectionIsExact = true;

export function toWireTask(task: TaskRecord, botModel: ModelSelection): WireTask {
  const { archiveReadId: _archiveReadId, resumeCursors: _resumeCursors, lastInstanceId: _lastInstanceId, handedMessages: _handedMessages,
    appliedCompactionId: _appliedCompactionId, contextFloor: _contextFloor, lastContextModel: _lastContextModel, incidentRetryFor: _incidentRetryFor,
    surfaceSource, askedAt: _askedAt, strictModel: _strictModel, botApiRoot: _botApiRoot, sendFrom: _sendFrom, replacementApplied: _replacementApplied, ...stored } = task;
  const wire: WireTask = { ...stored, modelSelection: structuredClone(task.modelSelection ?? botModel), followsBotModel: task.modelSelection === undefined };
  return surfaceSource === "auto" && wire.surface !== undefined ? { ...wire, surfaceAuto: true } : wire;
}
