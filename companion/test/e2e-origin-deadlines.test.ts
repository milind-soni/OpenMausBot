import { describe, expect, it, vi } from "vitest";

import { createE2EOrigin, RELAY_STREAM_DEADLINES } from "../src/e2e/origin.ts";
import type { E2EContext } from "../src/e2e/registry.ts";

const context: E2EContext = { peer: { kind: "device", id: "phone-1" }, route: "relay" };

describe("encrypted streams without an explicit deadline", () => {
  it("uses the same header and body deadlines as the phone relay", async () => {
    const scheduled: number[] = [];
    const real = setTimeout;
    const spy = vi.spyOn(global, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (typeof ms === "number") scheduled.push(ms);
      return real(fn as () => void, ms, ...(args as []));
    }) as typeof setTimeout);
    try {
      const origin = createE2EOrigin((_req, res) => res.end("ok"), () => {});
      const near = await origin.connect(context);
      near.on("error", () => {});
      expect(scheduled).toContain(RELAY_STREAM_DEADLINES.headersMs);
      near.write("POST /api/pair HTTP/1.1\r\nHost: phone\r\nContent-Length: 100\r\n\r\n{\"a\"");
      const started = Date.now();
      while (!scheduled.includes(RELAY_STREAM_DEADLINES.requestMs) && Date.now() - started < 500) {
        await new Promise((resolve) => real(resolve, 10));
      }
      expect(scheduled).toContain(RELAY_STREAM_DEADLINES.requestMs);
      expect(RELAY_STREAM_DEADLINES).toEqual({ headersMs: 30_000, requestMs: 300_000, requestBytes: 1_048_576 });
      origin.close();
    } finally {
      spy.mockRestore();
    }
  });
});
