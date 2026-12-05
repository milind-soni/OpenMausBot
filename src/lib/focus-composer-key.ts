import { useSyncExternalStore } from "react";
import { FOCUS_COMPOSER_KEYS } from "../../shared/app-settings-ids";
import { t } from "./i18n";
import { windowPrefChanged } from "./window-pref-changes";

export { FOCUS_COMPOSER_KEYS };
export type FocusComposerKey = (typeof FOCUS_COMPOSER_KEYS)[number];

const STORAGE_KEY = "omb-focus-composer-key";
export const DEFAULT_FOCUS_COMPOSER_KEY: FocusComposerKey = "i";

export function parseFocusComposerKey(value: string | null | undefined): FocusComposerKey {
  return FOCUS_COMPOSER_KEYS.find((key) => key === value) ?? DEFAULT_FOCUS_COMPOSER_KEY;
}

export function focusComposerKeyParts(key: FocusComposerKey): string[] {
  if (key === "off") return [t("settings.focusComposerKey.off")];
  return key === "shift-i" ? ["Shift", "I"] : [key];
}

let sessionChoice: FocusComposerKey | undefined;
const listeners = new Set<() => void>();

export function readFocusComposerKey(): FocusComposerKey {
  try {
    return sessionChoice ?? parseFocusComposerKey(globalThis.localStorage?.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_FOCUS_COMPOSER_KEY;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== STORAGE_KEY && event.key !== null) return;
  if (event.storageArea && event.storageArea !== globalThis.localStorage) return;
  sessionChoice = undefined;
  notify();
}

// Registered once for the module's lifetime so a session-only choice is
// dropped when another window saves the key, even with nothing subscribed.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("storage", onStorage);

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setFocusComposerKey(key: FocusComposerKey): void {
  try {
    globalThis.localStorage.setItem(STORAGE_KEY, key);
    sessionChoice = undefined;
  } catch {
    sessionChoice = key;
  }
  notify();
  windowPrefChanged();
}

export function useFocusComposerKey(): FocusComposerKey {
  return useSyncExternalStore(subscribe, readFocusComposerKey, () => DEFAULT_FOCUS_COMPOSER_KEY);
}
