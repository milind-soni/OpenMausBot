import { rmSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { messagePages, pageSize } from "../host/message-pages.ts";
import { closeMessageDb } from "../message-db.ts";
import { Store, type BotRecord } from "../store.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./threads.ts";

type Page = { cursor?: number; bots?: { name: string; messages: { text: string }[] }[] };

beforeEach(() => { closeMessageDb(); rmSync(DATA_DIR, { recursive: true, force: true }); });

/** The first page of a person who sees every bot but Other. `meanwhile` runs while it is read ahead. */
function firstPage(meanwhile?: (world: ReturnType<typeof firstPage>["world"]) => void) {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  for (const name of ["Scout", "Atlas", "Other"]) store.createBot({ name }, { seedMessages: false });
  const named = (name: string) => store.bots.find((bot) => bot.name === name)!;
  const world = { store, named, hidden: new Set([named("Other").id]), live: true, cursor: 1 };
  const wireBot = vi.fn((bot: BotRecord) => ({ id: bot.id, threadId: bot.threadId, name: bot.name }));
  const marksOf = vi.fn(function* () { meanwhile?.(world); yield; });
  const sent: { status: number; body: Page }[] = [];
  const handle = createThreadRoutes({
    store, viewerFor: () => ({}), sessions: { isLive: () => world.live }, streamCursor: () => world.cursor,
    visibleTo: () => { const hidden = new Set(world.hidden); return { everything: true, bot: (id: string) => !hidden.has(id), group: () => true, thread: () => true, sections: () => [] }; },
    workspaceAccess: () => null, desktopMutationToken: () => undefined, companionMutationToken: () => undefined, cliOwnerToken: () => undefined,
    groupUsageReader: { refresh: () => {} }, pageSize, defaultPage: 50, ...messagePages(store), wireBot,
    publicBotQueuedMessages: () => ({}), publicGroupState: () => ({}), botComputerControlSnapshot: () => ({ held: false, helpReason: null }),
    ...(meanwhile ? { marksOf } : {}),
  } as unknown as ThreadRouteDeps);
  const answered = handle({
    req: { headers: {} }, res: {}, url: new URL("http://localhost/api/bots?messages=20"), path: "/api/bots", method: "GET",
    auth: { kind: "session", scopes: [], session: { id: "s-ada", email: "ada@acme.test" } }, json: (_res: unknown, status: number, body: Page) => { sent.push({ status, body }); }, readBody: async () => ({}),
  } as never);
  return { world, sent, answered, wireBot, marksOf };
}

it("reads what a Team Cloud's page shows before it makes it, and only what the person sees", async () => {
  const { sent, answered, wireBot, marksOf, world } = firstPage(() => {});
  expect(sent).toEqual([]);
  await answered;
  expect(sent.map(({ status, body }) => [status, body.bots?.map((bot) => bot.name)])).toEqual([[200, ["Atlas", "Scout"]]]);
  expect(wireBot.mock.calls.map(([bot]) => bot.name)).toEqual(["Atlas", "Scout", "Atlas", "Scout"]);
  const [, sees] = marksOf.mock.calls[0] as unknown as [unknown, { bot(id: string): boolean }];
  expect(sees.bot(world.named("Other").id)).toBe(false);
});

it("makes the page of what holds when it is sent: new messages with their place in the stream, and the person's access", async () => {
  const { sent, answered } = firstPage((world) => {
    world.store.appendMessage(world.named("Scout").threadId, { role: "bot", kind: "text", text: "Just in" });
    world.cursor = 2;
    world.hidden.add(world.named("Atlas").id);
  });
  await answered;
  expect(sent[0]!.body).toMatchObject({ cursor: 2, bots: [{ name: "Scout", messages: [{ text: "Just in" }] }] });
  expect(sent[0]!.body.bots).toHaveLength(1);
});

it("sends nothing to a person whose session ended meanwhile", async () => {
  const { sent, answered } = firstPage((world) => { world.live = false; });
  await answered;
  expect(sent.map(({ status }) => status)).toEqual([401]);
  expect(sent[0]!.body.bots).toBeUndefined();
});

it("answers without a pause anywhere but on a Team Cloud", async () => {
  let paused = false;
  setImmediate(() => { paused = true; });
  const { sent, answered } = firstPage();
  await answered;
  expect(sent.map(({ status }) => status)).toEqual([200]);
  expect(paused).toBe(false);
});
