import { useSyncExternalStore } from "react";

const KEY = "omb-message-actions-below";
const listeners = new Set<() => void>();
let enabled = false;
try {
  enabled = localStorage.getItem(KEY) === "true";
} catch {
  // Storage is unavailable in some browser contexts.
}

function notify() {
  for (const listener of listeners) listener();
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.storageArea !== localStorage || (event.key !== KEY && event.key !== null)) return;
    enabled = event.newValue === "true";
    notify();
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useMessageActionsBelow(): boolean {
  return useSyncExternalStore(subscribe, () => enabled, () => false);
}

export function setMessageActionsBelow(value: boolean): void {
  enabled = value;
  try {
    localStorage.setItem(KEY, String(value));
  } catch {
    // The preference still applies in this window.
  }
  notify();
}
