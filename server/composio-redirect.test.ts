import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { apiBase, projectAuthConfigs, forgetProjectAuthConfigs } from "./composio-project.ts";

let api: Server | undefined;
let capture: Server | undefined;
afterEach(async () => {
  delete process.env.OMB_COMPOSIO_API;
  forgetProjectAuthConfigs();
  for (const server of [api, capture]) if (server) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  api = undefined;
  capture = undefined;
});

describe("Composio API redirects", () => {
  it("never follows a redirect carrying the project key", async () => {
    let reached = false;
    capture = createServer((_req, res) => { reached = true; res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ items: [] })); });
    await new Promise<void>((resolve) => capture!.listen(0, "127.0.0.1", resolve));
    const target = `http://127.0.0.1:${(capture.address() as { port: number }).port}/stolen`;
    api = createServer((_req, res) => { res.writeHead(302, { location: target }); res.end(); });
    await new Promise<void>((resolve) => api!.listen(0, "127.0.0.1", resolve));
    process.env.OMB_COMPOSIO_API = `http://127.0.0.1:${(api.address() as { port: number }).port}/api/v3.1`;
    expect(apiBase()).toContain("/api/v3.1");
    const result = await projectAuthConfigs("ak_redirect_test", { fresh: true });
    expect(reached).toBe(false);
    expect(result.readError ?? "").toBeTruthy();
  });
});
