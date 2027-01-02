import type { ModelSelection } from "../shared/wire.ts";

const MAX_HOLDS = 1024;
const DEFAULT_HOLD_MS = 5 * 60_000;
const holds = new Map<string, number>();

const keyOf = (selection: Pick<ModelSelection, "instanceId" | "model">) => `${selection.instanceId}\u0000${selection.model}`;

function pruneExpired(now = Date.now()): void {
  for (const [key, until] of holds) {
    if (until <= now) holds.delete(key);
  }
}

export function limitHoldUntil(resetsAt?: number, now = Date.now()): number {
  return resetsAt && resetsAt > now ? resetsAt : now + DEFAULT_HOLD_MS;
}

export function holdTaskModel(selection: Pick<ModelSelection, "instanceId" | "model">, until: number): void {
  const now = Date.now();
  pruneExpired(now);
  if (holds.size >= MAX_HOLDS && !holds.has(keyOf(selection))) {
    const oldest = holds.keys().next().value;
    if (oldest !== undefined) holds.delete(oldest);
  }
  const key = keyOf(selection);
  holds.set(key, Math.max(holds.get(key) ?? 0, until));
}

export function taskModelLimited(selection: Pick<ModelSelection, "instanceId" | "model">, now = Date.now()): boolean {
  const key = keyOf(selection);
  const until = holds.get(key);
  if (until === undefined) return false;
  if (until <= now) {
    holds.delete(key);
    return false;
  }
  return true;
}

export function clearTaskModelHold(selection: Pick<ModelSelection, "instanceId" | "model">): void {
  holds.delete(keyOf(selection));
}

export function resetTaskModelHolds(): void {
  holds.clear();
}
