import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { SidebarHandoffLink } from "../coordinator.ts";
import { json, readBody } from "../harness/http.ts";
import type { BotRecord } from "../store.ts";
import { dispatchRoutes } from "./table.ts";
import { createSidebarLinksRoutes, handoffSummary, type SidebarLinksRouteDeps } from "./sidebar-links.ts";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(deps: SidebarLinksRouteDeps): Promise<{ base: string; fellThrough: () => number }> {
  let passes = 0;
  const routes = [createSidebarLinksRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await dispatchRoutes(routes, {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth: { kind: "loopback", scopes: ["admin", "client"] }, json, readBody,
    });
    if (!handled) { passes += 1; json(res, 404, { error: "passed" }); }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, fellThrough: () => passes };
}

const bot = (id: string, hidden = false) => ({ id, hidden } as unknown as BotRecord);
const link = (over: Partial<SidebarHandoffLink> = {}): SidebarHandoffLink => ({
  sourceBotId: "a", targetBotId: "b", threadId: "b-work", brief: "Check the invoice for September", ...over,
});

describe("GET /api/sidebar-links", () => {
  it("passes on other paths and non-GET methods", async () => {
    const { base, fellThrough } = await serve({
      store: { bots: [] }, visibleFor: () => ({ bot: () => true, group: () => true, thread: () => true }), liveLinks: () => [],
    });
    expect((await fetch(`${base}/api/sidebar-links`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${base}/api/team-map`)).status).toBe(404);
    expect(fellThrough()).toBe(2);
  });

  it("projects open hand-offs between visible bots with a one-line masked summary", async () => {
    const { base } = await serve({
      store: { bots: [bot("a"), bot("b"), bot("c"), bot("hidden", true)] },
      visibleFor: () => ({ bot: (id) => id !== "c", group: () => true, thread: () => true }),
      liveLinks: () => [
        link({ brief: "Check   the\ninvoice for September" }),
        link({ sourceBotId: "a", targetBotId: "c", brief: "not visible" }),
        link({ sourceBotId: "a", targetBotId: "hidden", brief: "hidden" }),
      ],
    });
    const res = await fetch(`${base}/api/sidebar-links`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      links: [{ sourceBotId: "a", targetBotId: "b", threadId: "b-work", summary: "Check the invoice for September" }],
    });
  });

  it("keeps a private conversation's brief out of the answer", async () => {
    const { base } = await serve({
      store: { bots: [bot("a"), bot("b")] },
      visibleFor: () => ({ bot: () => true, group: () => true, thread: (threadId) => threadId !== "private" }),
      liveLinks: () => [link({ threadId: "private", brief: "PRIVATE THREAD TEXT" }), link({ threadId: "b-work", brief: "Visible work" })],
    });
    const body = await (await fetch(`${base}/api/sidebar-links`)).json() as { links: unknown[] };
    expect(body.links).toEqual([{ sourceBotId: "a", targetBotId: "b", threadId: "b-work", summary: "Visible work" }]);
    expect(JSON.stringify(body)).not.toContain("PRIVATE THREAD TEXT");
  });

  it("masks secrets and clips the summary before it leaves the server", () => {
    const masked = handoffSummary("use key sk-ant-0123456789abcdefghijABCDEFGHIJ then send it", "a");
    expect(masked).not.toContain("sk-ant-0123456789abcdefghijABCDEFGHIJ");
    expect(masked.length).toBeLessThanOrEqual(140);
    expect(handoffSummary("a\n b\tc")).toBe("a b c");
  });
});
