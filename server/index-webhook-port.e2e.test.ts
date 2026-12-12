import { createServer, type Server } from "node:http";
import { afterAll, expect, it, vi } from "vitest";

import { BASE, WEBHOOK_BASE, api, useIndexServer } from "./testing/index-fixture.ts";
import { freePortBlock } from "./testing/ports.ts";

const collision = vi.hoisted(() => ({ server: undefined as Server | undefined, attempts: 0 }));

vi.mock("./testing/ports.ts", async (original) => {
  const ports = await original<typeof import("./testing/ports.ts")>();
  return {
    ...ports,
    freePortBlock: vi.fn(async (...args: Parameters<typeof ports.freePortBlock>) => {
      const port = await ports.freePortBlock(...args);
      collision.attempts += 1;
      if (collision.attempts === 1) {
        collision.server = createServer();
        await new Promise<void>((resolve, reject) => {
          collision.server!.once("error", reject);
          collision.server!.listen(port + 1, "127.0.0.1", resolve);
        });
      }
      return port;
    }),
  };
});

useIndexServer();
afterAll(() => new Promise<void>((resolve) => {
  if (collision.server?.listening) collision.server.close(() => resolve());
  else resolve();
}));

it("restarts its own fixture when only the webhook receiver loses its port", async () => {
  expect(freePortBlock).toHaveBeenCalledTimes(2);
  expect((await api("GET", "/api/health")).status).toBe(200);
  expect((await api("GET", "/api/webhooks")).body.ingress).toMatchObject({ available: true, baseUrl: WEBHOOK_BASE });
  expect(WEBHOOK_BASE).toBe(`http://127.0.0.1:${Number(new URL(BASE).port) + 1}`);
});
