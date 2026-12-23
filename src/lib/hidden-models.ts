import type { InstanceInfo, ModelSelection } from "@/state/store";
import { useSyncExternalStore } from "react";
import { favoriteKey } from "./favorite-models";

const STORAGE_KEY = "omb-hidden-models";
const NONE: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
let current: ReadonlySet<string> | null = null;

function read(): ReadonlySet<string> {
  if (current) return current;
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    current = new Set(Array.isArray(saved) ? saved.filter((entry): entry is string => typeof entry === "string") : []);
  } catch {
    current = NONE;
  }
  return current;
}

/** The models hidden from the pickers on this device. */
export const hiddenModels = read;

export function hiddenModelKey(instanceId: string, model: string): string {
  return favoriteKey(instanceId, model);
}

export function isModelHidden(hidden: ReadonlySet<string>, instanceId: string, model: string): boolean {
  return hidden.has(hiddenModelKey(instanceId, model));
}

export function toggleHiddenModel(instanceId: string, model: string): void {
  const key = hiddenModelKey(instanceId, model);
  const next = new Set(read());
  if (!next.delete(key)) next.add(key);
  current = next;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify([...next])); } catch {}
  for (const listener of listeners) listener();
}

export function useHiddenModels(): ReadonlySet<string> {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, read, read);
}

export const modelBaseId = (option: { id: string; nativeModel?: string }): string => option.nativeModel ?? option.id;

/** Splits one AI's models into the visible ones (the selected model stays visible) and the hidden ones. */
export function splitHiddenModels<T extends { id: string; nativeModel?: string }>(
  options: readonly T[], instanceId: string, hidden: ReadonlySet<string>, keepId?: string,
): { visible: T[]; hidden: T[] } {
  if (hidden.size === 0) return { visible: [...options], hidden: [] };
  const visible: T[] = [];
  const hiddenOptions: T[] = [];
  for (const option of options) {
    if (isModelHidden(hidden, instanceId, modelBaseId(option)) && modelBaseId(option) !== keepId) hiddenOptions.push(option);
    else visible.push(option);
  }
  return { visible, hidden: hiddenOptions };
}

export function pickerModelGroups(
  railInstance: InstanceInfo | null | undefined, hidden: ReadonlySet<string>, selection: ModelSelection,
) {
  const modelInstanceId = railInstance?.instanceId ?? "";
  const split = splitHiddenModels(railInstance?.models.options ?? [], modelInstanceId, hidden, selection.instanceId === modelInstanceId ? selection.model : undefined);
  const official = split.visible.filter((option) => !option.custom);
  const custom = split.visible.filter((option) => option.custom);
  const hiddenOfficial = split.hidden.filter((option) => !option.custom);
  const hiddenCustom = split.hidden.filter((option) => option.custom);
  return { modelInstanceId, official, custom, hiddenOfficial, hiddenCustom };
}

export function forgetHiddenModelsForTest(): void {
  current = null;
}
