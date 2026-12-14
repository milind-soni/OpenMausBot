import { useSyncExternalStore } from "react";
import type { Action } from "@/state/store";

/** A named open of Settings → AI: the card of `instanceId` opens and scrolls into view. Every request is a new object,
 * so asking for the same AI again lands there again. */
export interface EngineFocusRequest { instanceId: string; nonce: number }

const OPEN_ENGINES = { type: "toggleAppSettings", open: true, section: "engines" } as const satisfies Action;

let latest: EngineFocusRequest | null = null;
let nonce = 0;
const watchers = new Set<() => void>();

function publish(next: EngineFocusRequest | null) {
  latest = next;
  for (const watch of Array.from(watchers)) watch();
}

/** The action that opens Settings → AI at `instanceId`'s card. */
export function openEngineSettings(instanceId: string): typeof OPEN_ENGINES {
  nonce += 1;
  publish({ instanceId, nonce });
  return OPEN_ENGINES;
}

export function finishEngineFocus(request: EngineFocusRequest) {
  if (latest?.nonce === request.nonce) publish(null);
}

function subscribe(watch: () => void) {
  watchers.add(watch);
  return () => { watchers.delete(watch); };
}

const snapshot = () => latest;

export function useEngineFocus(): EngineFocusRequest | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
