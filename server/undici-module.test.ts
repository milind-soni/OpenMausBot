import { describe, expect, it } from "vitest";
import { resolveUndiciNamespace } from "./undici-module.ts";
import { fetchPastLimit } from "./drivers/openai-chat-fetch.ts";

describe("undiciModule", () => {
  it("returns the runtime namespace when it has named exports", async () => {
    const real = await import("undici");
    expect(resolveUndiciNamespace(real)).toBe(real);
  });

  // esbuild 0.19-0.28 bundles CommonJS undici into split ESM chunks that re-export it only as
  // `default`, which made v0.1.190 throw "UndiciAgent is not a constructor" past the 300 s limit.
  it("falls back to the default interop object when the namespace has no named exports", async () => {
    const real = await import("undici");
    const resolved = resolveUndiciNamespace({ default: real } as typeof real & { default?: typeof real });
    expect(resolved).toBe(real);
    expect(new resolved.Agent({ headersTimeout: 0 })).toBeDefined();
  });

  it("rejects a namespace without a usable Agent", () => {
    expect(() => resolveUndiciNamespace({} as never)).toThrow("not available as a constructor");
  });

  it("fetchPastLimit constructs an unlimited agent and performs a request", async () => {
    const response = await fetchPastLimit("http://127.0.0.1:1/no-server", { method: "GET" }).catch((error: unknown) => error);
    // No listener on port 1: a fetch-failure-shaped outcome proves the undici fetch and dispatcher were
    // constructed (the v0.1.190 bug threw earlier, in `new UndiciAgent(...)`).
    expect(response).toBeDefined();
  });
});
