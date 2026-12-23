// mausbot.run on a page's rpc route: who may run a workflow, whose computer it reaches, and what the page is told.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createChatApps, type ChatApps } from "../chat-apps.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { PageRunCall } from "../page-workflows/index.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store } from "../store.ts";
import { createChatAppRoutes } from "./chat-apps.ts";
import { dispatchRoutes } from "./table.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];
const apps: ChatApps[] = [];

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
afterEach(async () => {
  for (const app of apps.splice(0)) app.close();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function fixture(confined = false) {
  const store = new Store(() => sonnet);
  const bot = store.createBot({ name: "Scout" });
  const chatApps = createChatApps({ store, dataDir: DATA_DIR, sweeps: false });
  apps.push(chatApps);
  const calls: PageRunCall[] = [];
  const routes = [createChatAppRoutes({
    store, apps: chatApps,
    workflows: {
      runner: { run: async (call) => { calls.push(call); return call.name === "broken" ? { ok: false, status: 422, message: "There is no button \"Go\" in Pad." } : { ok: true, result: { area: 20 }, checked: true }; } },
      lender: (auth) => (auth.kind === "session" ? `lender:${auth.session.id}` : null),
      mayAct: (auth) => auth.kind !== "session" || auth.session.id !== "reader",
      confined: () => confined,
    },
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const person = String(req.headers["x-session"]);
    const auth = { kind: "session", session: { id: person }, via: "bearer", scopes: ["client"] } as unknown as RequestAuth;
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const show = (input: Record<string, unknown>) => {
    const result = chatApps.createAppCard({ bot, threadId: bot.threadId, input: { tool: "show_html", html: "<p>Room</p>", title: "Room", ...input } });
    if (result instanceof Promise || !result.ok) throw new Error(`not shown: ${JSON.stringify(result)}`);
    return result.messageId;
  };
  const run = async (id: string, params: unknown, session = "ada") => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bots/${bot.id}/apps/${id}/rpc`, {
      method: "POST", headers: { "content-type": "application/json", "x-session": session }, body: JSON.stringify({ threadId: bot.threadId, method: "mausbot/run", params }),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { bot, chatApps, show, run, calls };
}

const DRAW = { name: "draw-room", arguments: { w: 4 }, engaged: true };

describe("mausbot.run", () => {
  it("runs a declared workflow for the viewer, on the viewer's own computers whatever the page says", async () => {
    const { bot, chatApps, show, run, calls } = await fixture();
    const id = show({ uses: ["run:draw-room"] });
    expect(await run(id, { ...DRAW, person: "bob", computer: "x" })).toEqual({ status: 200, body: { result: { area: 20 }, checked: true } });
    expect(calls).toEqual([{ botId: bot.id, name: "draw-room", args: { w: 4 }, engaged: true, person: "lender:ada", allowed: expect.any(Function) }]);
    expect((calls[0] as { allowed(): boolean }).allowed()).toBe(true);
    expect(chatApps.appDocument(bot.threadId, id)?.can.runs).toEqual(["draw-room"]);
  });

  it("tells the page why a run failed", async () => {
    const { show, run } = await fixture();
    expect(await run(show({ uses: ["run:broken"] }), { ...DRAW, name: "broken" })).toEqual({ status: 422, body: { error: { code: -32000, message: 'There is no button "Go" in Pad.' } } });
  });

  it("refuses an undeclared workflow, a viewer who may only read, and a confined conversation", async () => {
    const { show, run, calls } = await fixture();
    expect((await run(show({}), DRAW)).status).toBe(409);
    const id = show({ uses: ["run:draw-room"] });
    expect((await run(id, { ...DRAW, name: "other" })).body.error.message).toContain("did not declare other");
    expect((await run(id, DRAW, "reader")).status).toBe(403);
    expect((await run(id, { ...DRAW, arguments: { x: "x".repeat(20_000) } })).status).toBe(400);
    const confined = await fixture(true);
    expect((await confined.run(confined.show({ uses: ["run:draw-room"] }), DRAW)).status).toBe(403);
    expect([...calls, ...confined.calls]).toEqual([]);
  });

  it("a replacement keeps what the page declared unless it says otherwise", async () => {
    const { bot, chatApps, show } = await fixture();
    const id = show({ uses: ["run:draw-room"] });
    show({ tool: "update_html", app_id: id, html: "<p>2</p>" });
    expect(chatApps.declaredRuns(bot.threadId, id)).toEqual(["draw-room"]);
    show({ tool: "update_html", app_id: id, html: "<p>3</p>", uses: [] });
    expect(chatApps.declaredRuns(bot.threadId, id)).toEqual([]);
  });
});
