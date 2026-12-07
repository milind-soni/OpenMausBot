export const HIDDEN_MODELS_MAX = 200;

/** A provider's models as its pickers list them: the ones hidden in Settings are left out, except any `kept` (the model
 * already chosen), so a choice never disappears from under the person. Search still looks through every model. */
export function shownModels<T extends { id: string; nativeModel?: string }>(
  options: readonly T[],
  hidden: readonly string[] | undefined,
  kept: (option: T) => boolean = () => false,
): T[] {
  if (!hidden?.length) return [...options];
  const skip = new Set(hidden);
  return options.filter((option) => !skip.has(option.nativeModel ?? option.id) || kept(option));
}
