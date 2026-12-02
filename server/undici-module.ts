// esbuild's split ESM bundles cannot detect CommonJS named exports statically, so the chunk that
// holds bundled undici re-exports it only as `default` (v0.1.190 regression: destructure of the
// namespace then yields `Agent: undefined` and "UndiciAgent is not a constructor"). Read the named
// exports when the runtime provides them, else fall back to the `default` interop object.
export type UndiciModule = typeof import("undici");

export function resolveUndiciNamespace(mod: Partial<UndiciModule> & { default?: Partial<UndiciModule> }): UndiciModule {
  if (typeof mod.Agent === "function") return mod as UndiciModule;
  if (typeof mod.default?.Agent === "function") return mod.default as UndiciModule;
  throw new TypeError("undici Agent is not available as a constructor in this runtime");
}

export async function undiciModule(): Promise<UndiciModule> {
  return resolveUndiciNamespace((await import("undici")) as Partial<UndiciModule> & { default?: Partial<UndiciModule> });
}
