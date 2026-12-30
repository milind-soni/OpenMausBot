import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ModelSelection } from "./contracts.ts";
import { DATA_DIR } from "./config.ts";
import { json, readBody } from "./harness/http.ts";
import { messagePages, pageMessage } from "./host/message-pages.ts";
import { ownersOwnAsk } from "./memory-forget.ts";
import { inputOrigin } from "./message-origin.ts";
import type { RequestAuth } from "./request-auth.ts";
import { Store, type Message } from "./store.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./routes/threads.ts";
import { dispatchRoutes } from "./routes/table.ts";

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
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
      const handled = await dispatchRoutes([createThreadRoutes(deps)], { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("message origin", () => {
  it("assigns distinct origins to a client submission, a bot handoff, a routine line and an external integration", () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const client = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "typed here" });
    const handoff = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "from a teammate", peerAsk: { botId: "helper", name: "Helper" } });
    const routine = store.appendMessage(bot.threadId, {
      role: "user", kind: "text", text: "the daily brief", automated: true,
      origin: inputOrigin({ automationSource: "schedule", automated: true }),
    });
    const integration = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "relayed from another app", relayed: true });
    const reply = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "answering" });

    expect({ client: client.origin, handoff: handoff.origin, routine: routine.origin, integration: integration.origin })
      .toEqual({ client: "client", handoff: "bot", routine: "routine", integration: "integration" });
    expect(reply.origin).toBeUndefined();
  });

  it("classifies each server-verified submission path", () => {
    expect(inputOrigin({ via: "api" })).toBe("api");
    expect(inputOrigin({ automationSource: "api" })).toBe("api");
    expect(inputOrigin({ automationSource: "webhook" })).toBe("integration");
    expect(inputOrigin({ fromApp: {} })).toBe("integration");
    expect(inputOrigin({ peerAsk: { botId: "b", name: "B" } })).toBe("bot");
    expect(inputOrigin({ commsDepth: 1 })).toBe("bot");
    expect(inputOrigin({ automationSource: "schedule" })).toBe("routine");
    expect(inputOrigin({ automationSource: "manual" })).toBe("routine");
    expect(inputOrigin({ via: "call" })).toBe("client");
    expect(inputOrigin({ automated: true })).toBe("unknown");
  });

  it("leaves a user line stored without an origin unset, which readers take as unknown", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    store.importTranscript(bot.threadId, [
      { id: "legacy-line", at: 1_000, parentId: null, role: "user", kind: "text", text: "an older record" },
    ], "legacy-line");

    const stored = store.messagesFor(bot.threadId).find((message) => message.id === "legacy-line");
    expect(stored).toBeDefined();
    expect(Object.hasOwn(stored!, "origin")).toBe(false);
    const base = await serve(store);
    const exported = await (await fetch(`${base}/api/threads/${bot.threadId}/export?format=json`)).json() as { messages: Array<{ id: string; origin?: string }> };
    const exportedLegacy = exported.messages.find((message) => message.id === "legacy-line");
    expect(exportedLegacy).toBeDefined();
    expect(Object.hasOwn(exportedLegacy!, "origin")).toBe(false);
  });

  it("retains the origin of an unchanged routine goal without labeling edited text as scheduled", () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const goal = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Daily brief", channelMode: "goal", origin: "routine" });
    expect(store.branchMessage(bot.threadId, goal.id, "Daily brief")?.origin).toBe("routine");
    expect(store.branchMessage(bot.threadId, goal.id, "Write a new brief")?.origin).toBe("client");
  });

  it("keeps a bot handoff's origin on unchanged retry and reclassifies edited text", () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const recovered = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Handed off task", peerAsk: { botId: "helper", name: "Helper" } });
    expect(recovered.origin).toBe("bot");

    const retried = store.branchMessage(bot.threadId, recovered.id, "Handed off task")!;
    const edited = store.branchMessage(bot.threadId, recovered.id, "Different instructions")!;
    expect(retried.origin).toBe("bot");
    expect(retried.peerAsk).toEqual({ botId: "helper", name: "Helper" });
    expect(edited.origin).toBe("client");
    expect(edited.peerAsk).toBeUndefined();
  });

  const guest = { id: "p_guest", name: "Guest" };
  const phone = { id: "p_phone", name: "Me" };
  const rerun = (store: Store, threadId: string, of: Message, sender?: Message["sender"], text = of.text!) => store.branchMessage(threadId, of.id, text, undefined, sender)!;

  it("keeps whose words a line sent again carries, beside who pressed, and the first author through every rerun", () => {
    const store = new Store(() => sonnet);
    const { id: botId, threadId } = store.createBot({ name: "Scout" }, { seedMessages: false });
    const theirs = store.appendMessage(threadId, { role: "user", kind: "text", text: "Call the baker", sender: guest });
    const pressed = rerun(store, threadId, theirs);
    expect(pressed.sender).toBeUndefined();
    expect(pressed.wordsFrom).toEqual(guest);
    expect(rerun(store, threadId, pressed)).toMatchObject({ wordsFrom: guest });
    expect(rerun(store, threadId, pressed, phone)).toMatchObject({ sender: phone, wordsFrom: guest });
    const back = rerun(store, threadId, pressed, guest);
    expect(back.sender).toEqual(guest);
    expect(back).not.toHaveProperty("wordsFrom");
    expect(rerun(store, threadId, theirs, undefined, "Call the butcher")).not.toHaveProperty("wordsFrom");

    const again = rerun(store, threadId, theirs);
    expect(ownersOwnAsk(store.activePath(threadId), sender => !sender)).toBe(false);
    const fork = store.forkTask(botId, threadId, again.id)!;
    expect(store.messagesFor(fork.threadId).at(-1)).toMatchObject({ text: "Call the baker", wordsFrom: guest });
    expect(new Store(() => sonnet).messagesFor(threadId).at(-1)).toMatchObject({ id: again.id, wordsFrom: guest });
  });

  it("leaves the owner's own rerun without a mark, and a guest's rerun of it the guest's, with no more rights than before", () => {
    const store = new Store(() => sonnet);
    const { threadId } = store.createBot({ name: "Scout" }, { seedMessages: false });
    const mine = store.appendMessage(threadId, { role: "user", kind: "text", text: "Call the baker" });
    expect(rerun(store, threadId, mine)).not.toHaveProperty("wordsFrom");
    const pressed = rerun(store, threadId, mine, guest);
    expect(pressed).toMatchObject({ sender: guest, wordsFrom: null });
    expect(ownersOwnAsk(store.activePath(threadId), sender => !sender)).toBe(false);
    expect(rerun(store, threadId, pressed)).not.toHaveProperty("wordsFrom");
    expect(ownersOwnAsk(store.activePath(threadId), sender => !sender)).toBe(true);
  });

  it("never takes another app's words for the person's who sent them again", () => {
    const store = new Store(() => sonnet);
    const { threadId } = store.createBot({ name: "Scout" }, { seedMessages: false });
    for (const line of [{ relayed: true }, { relayed: true, sender: phone }, { via: "api" as const }]) {
      const relayed = store.appendMessage(threadId, { role: "user", kind: "text", text: "From Slack", ...line });
      const again = rerun(store, threadId, relayed, line.sender);
      expect(again.wordsFrom, JSON.stringify(line)).toEqual({ name: line.sender?.name ?? "" });
      expect(rerun(store, threadId, relayed, line.sender, "My own words")).not.toHaveProperty("wordsFrom");
    }
  });

  it("tells no client whose words they are", async () => {
    const store = new Store(() => sonnet);
    const { threadId } = store.createBot({ name: "Scout" }, { seedMessages: false });
    const live: unknown[] = [];
    store.onChange((change) => { if (change.type === "message") live.push(pageMessage(change.message)); });
    rerun(store, threadId, store.appendMessage(threadId, { role: "user", kind: "text", text: "Call the baker", sender: guest }));
    const base = await serve(store);
    const read = async (path: string) => (await fetch(`${base}/api/threads/${threadId}/${path}`)).text();
    const pages = messagePages(store);
    const seen = [JSON.stringify(live), JSON.stringify(pages.messagePage(threadId, undefined)), JSON.stringify(pages.messagePage(threadId, 10)), await read("export?format=json"), await read("export")];
    for (const answer of seen) {
      expect(answer).toContain("Call the baker");
      expect(answer).not.toContain("wordsFrom");
    }
  });

  it("gives a message ID the same origin in the live event and the JSON export", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const live: Array<{ threadId: string; message: Record<string, any> }> = [];
    store.onChange((change) => { if (change.type === "message") live.push({ threadId: change.threadId, message: pageMessage(change.message) as Record<string, any> }); });
    const client = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "typed here" });
    const routine = store.appendMessage(bot.threadId, {
      role: "user", kind: "text", text: "the daily brief", automated: true,
      origin: inputOrigin({ automationSource: "schedule", automated: true }),
    });
    const base = await serve(store);
    const exported = await (await fetch(`${base}/api/threads/${bot.threadId}/export?format=json`)).json() as { messages: Array<{ id: string; origin?: string }> };

    for (const message of [client, routine]) {
      const event = live.find((frame) => frame.message.id === message.id);
      const transcript = exported.messages.find((line) => line.id === message.id);
      expect(event?.message.origin).toBe(message.origin);
      expect(transcript?.origin).toBe(event?.message.origin);
    }
    expect([client.origin, routine.origin]).toEqual(["client", "routine"]);
  });
});
