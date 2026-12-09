import { useSyncExternalStore } from "react";

import { COMPOSER_ACTION_PLACEMENTS } from "../../shared/app-settings-ids";
import { windowPrefChanged } from "./window-pref-changes";

export { COMPOSER_ACTION_PLACEMENTS };
export type ComposerActionsPlacement = (typeof COMPOSER_ACTION_PLACEMENTS)[number];

/** Beside the field, as the composer has always drawn them; "below" gives the field the full width on a narrow window. */
export const DEFAULT_COMPOSER_ACTIONS: ComposerActionsPlacement = "inline";

export const COMPOSER_ACTIONS_KEY = "omb-composer-actions";

function isPlacement(value: unknown): value is ComposerActionsPlacement {
  return (COMPOSER_ACTION_PLACEMENTS as readonly unknown[]).includes(value);
}

function getStore(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

let sessionPlacement: ComposerActionsPlacement | undefined;

export function readComposerActions(): ComposerActionsPlacement {
  if (sessionPlacement !== undefined) return sessionPlacement;
  try {
    const stored = getStore()?.getItem(COMPOSER_ACTIONS_KEY);
    return isPlacement(stored) ? stored : DEFAULT_COMPOSER_ACTIONS;
  } catch {
    return DEFAULT_COMPOSER_ACTIONS;
  }
}

const listeners = new Set<() => void>();

function onStorage(event: StorageEvent) {
  if ((event.key !== COMPOSER_ACTIONS_KEY && event.key !== null) || (event.storageArea && event.storageArea !== getStore())) return;
  sessionPlacement = undefined;
  syncStorageListener();
  for (const listener of listeners) listener();
}

function syncStorageListener() {
  if (typeof window === "undefined") return;
  if (listeners.size > 0 || sessionPlacement !== undefined) window.addEventListener("storage", onStorage);
  else window.removeEventListener("storage", onStorage);
}

function persistPlacement(placement: ComposerActionsPlacement): boolean {
  try {
    const store = getStore();
    if (!store) return false;
    store.setItem(COMPOSER_ACTIONS_KEY, placement);
    return true;
  } catch {
    return false;
  }
}

export function applyComposerActions(placement: ComposerActionsPlacement): void {
  sessionPlacement = persistPlacement(placement) ? undefined : placement;
  syncStorageListener();
  for (const listener of listeners) listener();
  windowPrefChanged();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  syncStorageListener();
  return () => {
    listeners.delete(listener);
    syncStorageListener();
  };
}

/** This window's choice, and another window's when it changes there. */
export function useComposerActions(): ComposerActionsPlacement {
  return useSyncExternalStore(subscribe, readComposerActions, () => DEFAULT_COMPOSER_ACTIONS);
}
