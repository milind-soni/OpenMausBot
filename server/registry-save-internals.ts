// Shared internals for sync and async commitRegistryChange.
// Extracted so the async counterpart can reuse the same snapshot/restore logic
// without changing the sync behavior.

export function snapshot(record: { tasks?: object[] }): () => void {
  const { tasks, ...fields } = record;
  const saved = structuredClone(fields);
  const list = tasks ? [...tasks] : undefined;
  const states = list?.map((task) => structuredClone(task));
  return () => {
    restore(record, tasks ? { ...saved, tasks } : saved);
    if (tasks && list) tasks.splice(0, tasks.length, ...list);
    list?.forEach((task, index) => restore(task, states![index]!));
  };
}

function restore(target: object, saved: object): void {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(saved, key)) delete (target as Record<string, unknown>)[key];
  }
  Object.assign(target, saved);
}