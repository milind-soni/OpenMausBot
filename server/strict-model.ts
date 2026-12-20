// The one model a conversation may run on, bound to it when it was created. A bound conversation never moves to another
// model: not to a bot's fallback, not to the installation's automatic-recovery backup, not to a quota switch, and not
// because the owner later picked something else. The caller was approved for that model on that task, so a turn that
// would run on any other is refused before it reaches a provider.
import type { ModelSelection } from "../shared/wire.ts";

export interface StrictModel {
  instanceId: string;
  model: string;
}

/** The model a conversation is bound to, or null when it runs on whatever its bot picks. */
export function strictModelOf(task: { strictModel?: StrictModel } | null | undefined): StrictModel | null {
  return task?.strictModel ?? null;
}

/** The selection this conversation must run on: its own binding, or what its bot would use. */
export function selectionFor(task: { strictModel?: StrictModel; modelSelection?: ModelSelection } | null | undefined, botModel: ModelSelection): ModelSelection {
  const bound = strictModelOf(task);
  return bound ? { instanceId: bound.instanceId, model: bound.model } : task?.modelSelection ?? botModel;
}

/** Why a turn may not start on `selection` for this conversation, or undefined when it may. */
export function strictModelRefusal(task: { strictModel?: StrictModel } | null | undefined, selection: ModelSelection | undefined): string | undefined {
  const bound = strictModelOf(task);
  if (!bound) return undefined;
  if (!selection || selection.instanceId !== bound.instanceId || selection.model !== bound.model) {
    return `This conversation is bound to ${bound.model} on ${bound.instanceId} and may not run on another model. Stop it, or clear the binding, before sending.`;
  }
  return undefined;
}

/** The binding a create body asks for, or undefined when it asks for none; null when the body is not one. */
export function askedStrictModel(body: unknown): { ok: true; value: StrictModel | undefined } | { ok: false; error: string } {
  if (body === undefined || body === null) return { ok: true, value: undefined };
  if (typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "strictModel must be { instanceId, model }, or left out" };
  const { instanceId, model } = body as Record<string, unknown>;
  if (typeof instanceId !== "string" || !instanceId.trim() || typeof model !== "string" || !model.trim()) {
    return { ok: false, error: "strictModel must name an engine instance and a model" };
  }
  return { ok: true, value: { instanceId: instanceId.trim(), model: model.trim() } };
}
