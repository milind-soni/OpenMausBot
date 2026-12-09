// Trace mode of the thread rows' naming check (OMB_THREAD_ROWS_CHECK=trace; docs/design/threads-in-sqlite.md, section
// 4 (b)): every thread the Store loads, or writes, has each of its fields turned into a recording accessor on the same
// object, so a set records the field and a short stack until the next write. When the naming check fires it prints the
// stack of the field that differs: the line that made the change.
// The design asks for a recording Proxy. A Proxy cannot be cloned (structuredClone throws DataCloneError), and stage (a)'s
// rollback snapshot (registry-save.ts) clones the touched threads, so the fields are made accessors in place instead: the
// object every caller holds stays the same object (WeakMap keys stay valid), structuredClone, JSON.stringify and
// isDeepStrictEqual read the values through the getters. A field added after the thread was traced is not recorded until
// the next write traces it; a deleted one is reported without a stack. Test-only: never on in production.
const traced = new WeakSet<object>();
const stacks = new WeakMap<object, Map<string, string>>();

function shortStack(): string {
  const lines = (new Error().stack ?? "").split("\n").slice(3).filter((line) => !line.includes("/thread-rows/trace.ts") && !line.includes("node:internal"));
  return lines.slice(0, 6).map((line) => line.trim()).join("\n      ");
}

function instrument(task: object): void {
  traced.add(task);
  for (const key of Object.keys(task)) {
    const descriptor = Object.getOwnPropertyDescriptor(task, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.configurable || !descriptor.writable) continue;
    let value: unknown = descriptor.value;
    Object.defineProperty(task, key, {
      enumerable: descriptor.enumerable,
      configurable: true,
      get: () => value,
      set: (next: unknown) => {
        value = next;
        let fields = stacks.get(task);
        if (!fields) stacks.set(task, fields = new Map());
        fields.set(key, shortStack());
      },
    });
  }
}

/** Traces every thread of these owners not traced yet, and forgets what was recorded on the ones written now. */
export function traceTasks(owners: readonly { tasks?: unknown[] | null }[]): void {
  for (const owner of owners) {
    for (const task of owner?.tasks ?? []) {
      if (!task || typeof task !== "object") continue;
      stacks.delete(task);
      if (!traced.has(task)) instrument(task);
    }
  }
}

/** The recorded stack of each field set on `task` since it was last written. */
export function changeStacks(task: object): ReadonlyMap<string, string> | undefined {
  return stacks.get(task);
}
