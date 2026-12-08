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

export function readComposerActions(): ComposerActionsPlacement {
  try {
    const stored = getStore()?.getItem(COMPOSER_ACTIONS_KEY);
    return isPlacement(stored) ? stored : DEFAULT_COMPOSER_ACTIONS;
  } catch {
    return DEFAULT_COMPOSER_ACTIONS;
  }
}

const listeners = new Set<() => void>();

export function applyComposerActions(placement: ComposerActionsPlacement): void {
  try {
    getStore()?.setItem(COMPOSER_ACTIONS_KEY, placement);
  } catch {
    // Storage can be full or blocked; the choice still holds until the window reloads.
  }
  for (const listener of listeners) listener();
  windowPrefChanged();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== COMPOSER_ACTIONS_KEY && event.key !== null) return;
    listener();
  };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

/** This window's choice, and another window's when it changes there. */
export function useComposerActions(): ComposerActionsPlacement {
  return useSyncExternalStore(subscribe, readComposerActions, () => DEFAULT_COMPOSER_ACTIONS);
}
