import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";

import { WIDGET_SAMPLES } from "../../shared/widget-samples.ts";
import { createAgentCard, prepareWidgetPress } from "../chat-widgets.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, type Message } from "../store.ts";
import { dispatchRoutes } from "./table.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./threads.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(store: Store): Promise<string> {
  const deps = {
    store,
    userName: () => "Milind",
    viewerFor: () => ({}),
    visibleTo: () => ({ bot: () => true, group: () => true }),
    workspaceAccess: () => null,
    desktopMutationToken: () => undefined,
    companionMutationToken: () => undefined,
    cliOwnerToken: () => undefined,
  } as unknown as ThreadRouteDeps;
  const routes = [createThreadRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("GET /api/threads/:id/export", () => {
  it("omits private proposal members from JSON without changing the saved card", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const operation = { action: "create", routine: { name: "Run", instructions: "Check" }, botIds: ["private"] };
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "Proposal",
      card: { routineRequest: { operation } } as unknown as NonNullable<Message["card"]> });
    const base = await serve(store);
    const result = await fetch(`${base}/api/threads/${bot.threadId}/export?format=json`);
    const body = await result.json();
    expect(body).not.toHaveProperty("messages.0.card.routineRequest.operation.botIds");
    expect(body).toMatchObject({ messages: [{ text: "Proposal", card: { routineRequest: { operation: { action: "create" } } } }] });
    expect(store.messagesFor(bot.threadId)[0]).toHaveProperty("card.routineRequest.operation.botIds", ["private"]);
  });

  it.each(["```js\nconst answer = 42;", "~~~js\nconst answer = 42;"])("keeps a follow-up outside an unfinished code block: %s", async (text) => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Coder" }, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "bot", kind: "text", text });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Please use Python instead." });
    const base = await serve(store);

    const response = await fetch(`${base}/api/threads/${bot.threadId}/export`);
    expect(response.status).toBe(200);
    const nodes = fromMarkdown(await response.text()).children;
    expect(nodes.filter((node) => node.type === "code").map((node) => node.value)).toEqual(["const answer = 42;"]);
    expect(nodes.some((node) => node.type === "paragraph" && node.children.some((child) => child.type === "text" && child.value === "Please use Python instead."))).toBe(true);
    const json = await (await fetch(`${base}/api/threads/${bot.threadId}/export?format=json`)).json() as { messages: Array<{ text: string }> };
    expect(json.messages.map((message) => message.text)).toEqual([text, "Please use Python instead."]);
  });

  it("exports a widget as its text fallback, between the lines around it", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "What is open?" });
    const shown = createAgentCard({ store, bot, threadId: bot.threadId, input: { tool: "show_widget", widget: WIDGET_SAMPLES.pullRequests } });
    if (!shown.ok) throw new Error(shown.error);
    const press = prepareWidgetPress(store, bot.threadId, { messageId: shown.messageId, ref: "confirm" }, undefined);
    if (!press.ok) throw new Error(press.error);
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: press.text, replyToId: press.messageId });
    press.settle();
    const base = await serve(store);

    const markdown = await fetch(`${base}/api/threads/${bot.threadId}/export`);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect((await markdown.text()).split("\n").slice(2)).toEqual([
      "**Milind:**", "", "What is open?", "",
      "**Scout:**", "",
      "**Pull requests** · mausbot-mobile · 3 open",
      "- iOS: mid-turn steer · #750 · 4 files · passed 2h ago · Ready",
      "- Android: thread pin parity · #739 · 2 files · passed 5h ago · Ready",
      "- iOS: file links, send, attach · #719 · 9 files · 1 test failing · Failing",
      "[Merge the two ready] [Fix #719 first]",
      "",
      "**Milind:**", "", "Merge the two ready", "",
    ]);

    const exported = await (await fetch(`${base}/api/threads/${bot.threadId}/export?format=json`)).json() as { messages: Array<Record<string, any>> };
    expect(exported.messages.map((message) => message.kind)).toEqual(["text", "widget", "text"]);
    expect(exported.messages[1]).toMatchObject({ id: shown.messageId, widget: { v: 1, root: { type: "ListView", title: "Pull requests" }, settled: { ref: "confirm", label: "Merge the two ready", tone: "confirm" } } });
    expect(exported.messages[2]).toMatchObject({ replyToId: shown.messageId });
  });
});
