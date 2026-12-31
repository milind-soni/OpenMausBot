import type { ModelSelection } from "../shared/wire.ts";

const holds = new Map<string, number>();

const keyOf = (selection: Pick<ModelSelection, "instanceId" | "model">) => `${selection.instanceId}\u0000${selection.model}`;

export function holdTaskModel(selection: Pick<ModelSelection, "instanceId" | "model">, until: number): void {
  holds.set(keyOf(selection), until);
}

export function taskModelLimited(selection: Pick<ModelSelection, "instanceId" | "model">, now = Date.now()): boolean {
  const until = holds.get(keyOf(selection));
  if (until === undefined) return false;
  if (until <= now) {
    holds.delete(keyOf(selection));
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
