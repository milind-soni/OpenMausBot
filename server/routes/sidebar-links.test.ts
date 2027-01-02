import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { SidebarHandoffLink } from "../coordinator.ts";
import { linkedId } from "../bot-link/protocol.ts";
import { closePlaces, handoff, place, until } from "../bot-link/testing/places.ts";
import { json, readBody } from "../harness/http.ts";
import type { BotRecord } from "../store.ts";
import { dispatchRoutes } from "./table.ts";
import { createSidebarLinksRoutes, handoffSummary, type SidebarLinksRouteDeps } from "./sidebar-links.ts";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  await closePlaces();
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
      visibleFor: () => ({ bot: () => true, group: () => true, thread: (threadId) => threadId !== "private" && threadId !== "private-source" }),
      liveLinks: () => [
        link({ threadId: "private", brief: "PRIVATE THREAD TEXT" }),
        link({ sourceThreadId: "private-source", threadId: "b-work", brief: "PRIVATE SOURCE TEXT" }),
        link({ sourceThreadId: "a-main", threadId: "b-work", brief: "Visible work" }),
      ],
    });
    const body = await (await fetch(`${base}/api/sidebar-links`)).json() as { links: unknown[] };
    expect(body.links).toEqual([{ sourceBotId: "a", targetBotId: "b", threadId: "b-work", summary: "Visible work" }]);
    expect(JSON.stringify(body)).not.toContain("PRIVATE");
  });

  it("includes open hand-offs across linked places in both directions, and drops gone or hidden stand-ins", async () => {
    const standIns = new Map([
      ["link-a1b2c3d4-scout", { home: {} }],
      ["link-a1b2c3d4-gone", { home: { gone: "off" } }],
      ["link-a1b2c3d4-hidden", { home: {} }],
    ]);
    const { base } = await serve({
      store: { bots: [bot("atlas")], standIns },
      visibleFor: () => ({ bot: (id) => id !== "link-a1b2c3d4-hidden", group: () => true, thread: () => true }),
      liveLinks: () => [
        link({ sourceBotId: "atlas", targetBotId: "link-a1b2c3d4-scout", threadId: "link-a1b2c3d4-scout:t1", sourceThreadId: "t1", brief: "Check cloud logs" }),
        link({ sourceBotId: "link-a1b2c3d4-scout", targetBotId: "atlas", threadId: "atlas-work", sourceThreadId: "link-h1", brief: "Run local build" }),
        link({ sourceBotId: "atlas", targetBotId: "link-a1b2c3d4-gone", threadId: "t-gone", brief: "Gone peer" }),
        link({ sourceBotId: "atlas", targetBotId: "link-a1b2c3d4-hidden", threadId: "t-hidden", brief: "Hidden peer" }),
      ],
    });
    const body = await (await fetch(`${base}/api/sidebar-links`)).json() as { links: unknown[] };
    expect(body.links).toEqual([
      { sourceBotId: "atlas", targetBotId: "link-a1b2c3d4-scout", threadId: "link-a1b2c3d4-scout:t1", summary: "Check cloud logs" },
      { sourceBotId: "link-a1b2c3d4-scout", targetBotId: "atlas", threadId: "atlas-work", summary: "Run local build" },
    ]);
  });

  it("masks secrets and clips the summary before it leaves the server", () => {
    const masked = handoffSummary("use key sk-ant-0123456789abcdefghijABCDEFGHIJ then send it", "a");
    expect(masked).not.toContain("sk-ant-0123456789abcdefghijABCDEFGHIJ");
    expect(masked.length).toBeLessThanOrEqual(140);
    expect(handoffSummary("a\n b\tc")).toBe("a b c");
  });

  it("reports real outgoing and incoming cross-place hand-offs from the coordinator while they run, and clears them once done", async () => {
    const computer = place("computer");
    const cloudPeer = computer.asks("cloud", { id: "atlas", name: "Atlas" });
    const atlasAddress = linkedId(cloudPeer, "atlas");
    const standIns = new Map(computer.link.linked().map((entry) => [entry.id, { home: {} }]));
    const { base } = await serve({
      store: { bots: computer.bots.map((b) => bot(b.id)), standIns },
      visibleFor: () => ({ bot: () => true, group: () => true, thread: () => true }),
      liveLinks: () => computer.coordinator.sidebarLinks(),
    });
    const read = () => fetch(`${base}/api/sidebar-links`).then((res) => res.json()) as Promise<{ links: Array<{ sourceBotId: string; targetBotId: string; summary: string }> }>;

    // Outgoing: local bot asks a Cloud bot across the link.
    await computer.coordinate(["Atlas"], "Check cloud sales");
    await until(() => computer.handoffsTo("cloud").length === 1, "outgoing handoff queued");
    const outFrame = computer.handoffsTo("cloud")[0]!;
    expect((await read()).links).toEqual([expect.objectContaining({ sourceBotId: "writer", targetBotId: atlasAddress, summary: "Check cloud sales" })]);

    // Incoming: Cloud bot asks a local bot across the link; held until its turn finishes.
    let finishIncoming!: () => void;
    computer.setRun(() => new Promise((resolve) => { finishIncoming = () => resolve({ ok: true, text: "done" }); }));
    computer.link.receive(cloudPeer, [handoff("in-1", "helper", { from: { botId: "atlas", name: "Atlas", threadId: "t-atlas" }, text: "Check local logs" })]);
    await until(() => typeof finishIncoming === "function", "incoming handoff running");
    expect((await read()).links).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceBotId: "writer", targetBotId: atlasAddress, summary: "Check cloud sales" }),
      expect.objectContaining({ sourceBotId: atlasAddress, targetBotId: "helper", summary: "Check local logs" }),
    ]));

    // Finishing both clears the sidebar links.
    finishIncoming();
    computer.link.receive(cloudPeer, [{ t: "result", id: outFrame.id, ok: true, text: "Sales are up" }]);
    await until(() => computer.coordinator.sidebarLinks().length === 0, "both handoffs finished");
    expect((await read()).links).toEqual([]);
  });
});
