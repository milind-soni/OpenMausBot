import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ATTACHMENTS_DIR } from "../attachments.ts";
import { SEES_EVERYTHING, VisibleSet } from "../bot-visibility.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import { importThread } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, type Message } from "../store.ts";
import type { ThreadCache } from "../thread-cache.ts";
import { dispatchRoutes } from "./table.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./threads.ts";

const selection: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const servers: Server[] = [];
const workspace = () => join(DATA_DIR, "download-fixture");
const cache = (store: Store) => (store as unknown as { threads: ThreadCache }).threads;

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(workspace(), { recursive: true });
  mkdirSync(ATTACHMENTS_DIR, { recursive: true });
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
});

function conversation(messages: Array<Omit<Message, "at">>, legacy = false) {
  const store = new Store(() => selection);
  const bot = store.createBot({ name: "Download fixture" }, { seedMessages: false });
  const rows: Message[] = [...messages, ...Array.from({ length: 1_500 }, (_, index) => ({
    id: `history-${index}`, role: "bot" as const, kind: "text" as const,
    text: `Earlier result ${index}: ${"ordinary conversation text ".repeat(60)}`,
  }))].map((message, index, all) => ({
    ...message, at: 1_700_000_000_000 + index,
    ...(legacy ? {} : { parentId: index ? all[index - 1]!.id : null }),
  }));
  importThread(bot.threadId, rows, rows.at(-1)!.id);
  const cold = new Store(() => selection);
  expect(cache(cold).approxBytes).toBe(0);
  return { store: cold, threadId: bot.threadId };
}

async function serve(store: Store): Promise<string> {
  const visible = new VisibleSet(store.bots, store.groups, SEES_EVERYTHING);
  const deps = {
    store, viewerFor: () => ({}), visibleTo: () => visible, workspaceAccess: () => null,
    desktopMutationToken: () => undefined, companionMutationToken: () => undefined, cliOwnerToken: () => undefined,
    messageFileRootsForThread: () => [workspace()],
  } as unknown as ThreadRouteDeps;
  const routes = [createThreadRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
    try {
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { error: "no such route" });
    } catch (error) {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function downloaded(response: Response, expected: Buffer, mime: string) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(mime);
  expect(response.headers.get("content-length")).toBe(String(expected.byteLength));
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(expected);
}

describe("one message's downloads in a long conversation", () => {
  it("returns a stored screen without retaining the conversation in memory", async () => {
    const { store, threadId } = conversation([{ id: "screen", role: "bot", kind: "screen", png: PNG.toString("base64"), mime: "image/png" }]);
    const base = await serve(store);
    await downloaded(await fetch(`${base}/api/threads/${threadId}/messages/screen/image`), PNG, "image/png");
    expect(cache(store).approxBytes).toBe(0);
  });

  it("downloads a linked file without retaining the conversation in memory", async () => {
    const path = join(workspace(), "report.txt");
    const bytes = Buffer.from("The report's complete contents.\n");
    writeFileSync(path, bytes);
    const { store, threadId } = conversation([{ id: "report", role: "bot", kind: "text", text: `[Report](${path})` }]);
    const base = await serve(store);
    const response = await fetch(`${base}/api/threads/${threadId}/messages/report/file`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }),
    });
    await downloaded(response, bytes, "text/plain; charset=utf-8");
    expect(response.headers.get("content-disposition")).toContain("report.txt");
    expect(cache(store).approxBytes).toBe(0);
  });

  it("previews a linked image without retaining the conversation in memory", async () => {
    const path = join(workspace(), "preview.png");
    writeFileSync(path, PNG);
    const { store, threadId } = conversation([{ id: "preview", role: "bot", kind: "text", text: `![Preview](${path})` }]);
    const base = await serve(store);
    await downloaded(await fetch(`${base}/api/threads/${threadId}/messages/preview/file?preview=1&ref=0`), PNG, "image/png");
    expect(cache(store).approxBytes).toBe(0);
  });

  it("returns missing-message responses without retaining the conversation in memory", async () => {
    const { store, threadId } = conversation([{ id: "plain", role: "bot", kind: "text", text: "No files here." }]);
    const base = await serve(store);
    const image = await fetch(`${base}/api/threads/${threadId}/messages/missing/image`);
    expect(image.status).toBe(404);
    expect(await image.json()).toEqual({ error: "no image on that message" });
    const file = await fetch(`${base}/api/threads/${threadId}/messages/missing/file`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: join(workspace(), "report.txt") }),
    });
    expect(file.status).toBe(404);
    expect(await file.json()).toEqual({ error: "no such message" });
    expect(cache(store).approxBytes).toBe(0);
  });

  for (const legacy of [false, true]) {
    it(`keeps the delivered-file fallback${legacy ? " for rows stored without parent links" : ""}`, async () => {
      const source = join(workspace(), "removed-report.txt");
      const path = join(ATTACHMENTS_DIR, "saved-report.txt");
      const bytes = Buffer.from("The copy delivered before its source disappeared.\n");
      writeFileSync(path, bytes);
      const { store, threadId } = conversation([
        { id: "asked", role: "user", kind: "text", text: "Write the report." },
        { id: "delivered", role: "bot", kind: "text", text: "", attachments: [{ kind: "file", path, source, name: "report.txt", mime: "text/plain" }] },
        { id: "reply", role: "bot", kind: "text", text: `[Report](${source})` },
      ], legacy);
      const base = await serve(store);
      const response = await fetch(`${base}/api/threads/${threadId}/messages/reply/file`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: source }),
      });
      await downloaded(response, bytes, "text/plain; charset=utf-8");
      expect(response.headers.get("content-disposition")).toContain("report.txt");
    });
  }
});
