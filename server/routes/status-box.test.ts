// The MausBot connector on a server its owner runs reads whether the bot box is on from the server's own health answer.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";

import { flushNativeLog } from "../drivers/native.ts";
import { json, readBody } from "../harness/http.ts";
import { createStatusRoutes, type StatusRouteDeps } from "./status.ts";
import { dispatchRoutes } from "./table.ts";

vi.mock("../drivers/native.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../drivers/native.ts")>();
  return { ...real, flushNativeLog: vi.fn(real.flushNativeLog) };
});

async function get(path: string, deps: Partial<StatusRouteDeps>): Promise<Response> {
  const routes = [createStatusRoutes({ staticDir: null, sharedWorkspaceFullAccessEnabled: () => false, ...deps } as unknown as StatusRouteDeps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes: ["client"], trust: "service" }, json, readBody });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    return await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
  } finally {
    server.close();
  }
}

const health = async (boxOn?: () => boolean, eventLogDrops?: () => { events: number; bytes: number }): Promise<Record<string, unknown>> =>
  await (await get("/api/health", { ...(boxOn ? { boxOn } : {}), ...(eventLogDrops ? { eventLogDrops } : {}) })).json() as Record<string, unknown>;

describe("the health answer behind the gate", () => {
  it("says whether the bot box is on, on or off and nothing more", async () => {
    expect((await health(() => true)).box).toBe("on");
    expect((await health(() => false)).box).toBe("off");
    expect(await health()).not.toHaveProperty("box");
  });

  it("reports how much of the canonical event log the bus dropped", async () => {
    expect(await health(undefined, () => ({ events: 7, bytes: 2048 }))).toMatchObject({ eventLogDrops: { events: 7, bytes: 2048 } });
    expect(await health()).not.toHaveProperty("eventLogDrops");
  });
});

describe("a conversation's log", () => {
  it("answers instead of reading a log whose disk does not", async () => {
    const store = { bots: [{ id: "b" }], tasks: () => [{ threadId: "t-log" }], groupByThread: () => undefined } as unknown as StatusRouteDeps["store"];
    expect((await get("/api/threads/t-log/events", { store })).status).toBe(200);
    vi.mocked(flushNativeLog).mockReturnValueOnce(new Promise(() => {}));
    expect((await get("/api/threads/t-log/events", { store })).status).toBe(503);
  });
});
