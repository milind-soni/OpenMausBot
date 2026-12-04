import type { EffortLevel } from "./wire.ts";
import { isEffortLevel } from "./wire.ts";

export interface EffortOfferingInstance {
  models?: { options?: readonly { id: string; effortLevels?: readonly EffortLevel[]; variants?: readonly { id?: string }[] }[] };
  capabilities?: { effortLevels?: readonly EffortLevel[] };
  adapter?: { capabilities?: { effortLevels?: readonly EffortLevel[] } };
}

/** Effort levels offered for `model` on `instance`, preferring model-specific levels over instance defaults. */
export function offeredEffortLevels(
  instance: EffortOfferingInstance | null | undefined,
  model: string | undefined,
): readonly EffortLevel[] {
  const option = model ? instance?.models?.options?.find((candidate) => candidate.id === model) : undefined;
  // ACP engines discover per-model effort ladders as variants (e.g. Devin's `thought_level`), so effort-named
  // variant IDs stand in for the model-specific ladder when no explicit effortLevels are declared.
  const derived = option?.variants?.map((variant) => variant?.id).filter((id): id is EffortLevel => typeof id === "string" && isEffortLevel(id));
  return option?.effortLevels ?? (derived?.length ? derived : undefined) ?? instance?.capabilities?.effortLevels ?? instance?.adapter?.capabilities?.effortLevels ?? [];
}
