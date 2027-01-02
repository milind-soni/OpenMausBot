import { bulkSnapshot, modelFingerprint } from "../../shared/bulk-model.ts";
import { expect, it } from "vitest";
import { Store } from "../store.ts";
import { requiredScope } from "../request-auth.ts";
import { createBotSettingsRoutes, type BotSettingsRouteDeps } from "./bot-settings.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { json, readBody } from "../harness/http.ts";
import { PASS } from "./table.ts";
import type { RequestAuth } from "../request-auth.ts";

const old = { instanceId: "one", model: "m" };
const target = { instanceId: "two", model: "m", effort: "high" } as const;

function setup() {
  let store = new Store(() => old);
  const { id, threadId } = store.createBot({ name: "Ada" });
  const own = store.createTask(id, "Separate")!.threadId;
  store.switchTaskModel(id, own, { ...old, model: "other" }, false, false, {}, true);
  const busy = new Set<string>();
  const gate = { owner: true, blocked: false, hidden: "", actor: "one" };
  const provider = { enabled: true, models: { options: [] }, snapshot: async () => ({ state: "available" }) };
  const switched: string[] = [], defaults: string[] = [];
  const routes = () => createBotSettingsRoutes({
    store, registry: { get: () => provider }, cloudHome: true, cloudOwnerSession: () => gate.owner, activeGroupTurnForBot: () => null,
    visibleFor: () => ({ thread: (thread: string) => thread !== gate.hidden }),
    threadBusy: (_: string, thread: string) => busy.has(thread),
    defaultModelSwitched: (_: string, thread: string) => defaults.push(thread),
    modelSwitched: (_: string, thread: string) => switched.push(thread),
    supportsApprovalMode: () => true, engineSwitchNeedsAsk: () => gate.blocked,
    checkedModelSelection: (selection: typeof old) => selection.model === "bad"
      ? { ok: false, status: 400, error: "unsupported" } : { ok: true, selection },
    wireBot: () => ({ id }),
  } as unknown as BotSettingsRouteDeps);
  let handler = routes();
  function restart() { store = new Store(() => old); handler = routes(); }
  const path = "/api/bots/" + id + "/bulk-model";
  expect(requiredScope("POST", path)).toBe("admin");
  async function send(body: unknown) {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      const auth: RequestAuth = {
        kind: "session", via: "cookie", scopes: ["admin"],
        session: {
          id: gate.actor, tokenHash: "0".repeat(64), label: "fixture", scopes: ["admin"],
          createdAt: 0, lastSeenAt: 0, expiresAt: Number.MAX_SAFE_INTEGER,
        },
      };
      try {
        const handled = await handler({ req, res, url, path: url.pathname, method: req.method!, auth, json, readBody });
        if (handled === PASS) json(res, 404, {});
      } catch (error) {
        json(res, 500, { error: String(error) });
      }
    });
    await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
    try {
      const response = await fetch("http://127.0.0.1:" + (server.address() as AddressInfo).port + path, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const reply = await response.json() as { undo?: string | null };
      return { status: response.status, undo: reply.undo };
    } finally {
      await new Promise<void>(done => server.close(() => done()));
    }
  }
  return { defaults, switched, restart, provider, send, busy, gate, store, id, own, threadId, read: () => store.bot(id)! };
}

it.each([true, false])("changes account and reasoning atomically with sync %s and restores overrides", async sync => {
  const { send, read, store, id, threadId, own, switched, defaults } = setup();
  const before = structuredClone(read());
  const { status, undo } = await send({ selection: target, sync, expected: modelFingerprint(bulkSnapshot(read())) });
  expect(status).toBe(200);
  expect(undo).toBeTruthy();
  expect(read().modelSelection).toEqual(target);
  expect(read().newThreadModel).toBeUndefined();
  expect(store.projectBotForTask(id, threadId)?.modelSelection).toEqual(sync ? target : old);
  expect(store.projectBotForTask(id, own)?.modelSelection).toEqual(sync ? target : before.newThreadModel);
  expect((await send({ undo })).status).toBe(200);
  expect(read()).toEqual(before);
  expect(switched).toHaveLength(sync ? 4 : 0);
  expect(defaults).toEqual(sync ? [] : [before.threadId, before.threadId]);
  expect((await send({ undo })).status).toBe(409);
});

it("refuses stale, busy, unauthorized, incompatible and unsafe edits without partial writes", async () => {
  const { send, busy, own, store, id, gate, read } = setup();
  const body = { selection: target, expected: modelFingerprint(bulkSnapshot(read())), sync: true };
  gate.owner = false;
  expect((await send(body)).status).toBe(403);
  gate.owner = true;
  busy.add(own);
  expect((await send(body)).status).toBe(409);
  busy.clear();
  gate.blocked = true;
  expect((await send(body)).status).toBe(409);
  gate.blocked = false;
  expect((await send({ ...body, selection: { ...target, model: "bad" } })).status).toBe(400);
  expect(read().modelSelection).toEqual(old);
  const { undo } = await send(body);
  expect((await send(body)).status).toBe(409);
  store.switchTaskModel(id, own, old, false, false);
  expect((await send({ undo })).status).toBe(409);
  expect(read().modelSelection).toEqual(target);
});

it("rechecks busy threads after the provider status read", async () => {
  const { provider, send, busy, own, read } = setup();
  provider.snapshot = async () => { busy.add(own); return { state: "available" }; };
  expect((await send({ selection: target, expected: modelFingerprint(bulkSnapshot(read())), sync: true })).status).toBe(409);
  expect(read().modelSelection).toEqual(old);
});

it("recovers a lost reply after restart and consumes Undo exactly once", async () => {
  const { send, restart, read, gate, own } = setup();
  const prior = read().tasks!.find(task => task.threadId === own)!.modelSelection;
  await send({ selection: target, sync: true, expected: modelFingerprint(bulkSnapshot(read())) });
  restart();
  expect(read().modelSelection).toEqual(target);
  gate.owner = false;
  expect((await send({ recover: true })).status).toBe(403);
  gate.owner = true;
  const { undo } = await send({ recover: true });
  expect(undo).toBeTruthy();
  expect((await send({ undo })).status).toBe(200);
  restart();
  expect(read().modelSelection).toEqual(old);
  expect(read().tasks!.find(task => task.threadId === own)!.modelSelection).toEqual(prior);
  expect((await send({ recover: true })).undo).toBeNull();
  expect((await send({ undo })).status).toBe(409);
});

it("refuses a model newly blocked by the refreshed catalog", async () => {
  const { send, provider, read } = setup();
  provider.snapshot = async () => {
    Object.assign(provider.models, { options: [{ id: "m", needsCliUpdate: true }] });
    return { state: "available" };
  };
  expect((await send({ selection: target, expected: modelFingerprint(bulkSnapshot(read())), sync: true })).status).toBe(409);
  expect(read().modelSelection).toEqual(old);
});

it("rejects a chat edit made after Review even when the default is unchanged", async () => {
  const { send, store, id, own, read } = setup();
  const expected = modelFingerprint(bulkSnapshot(read()));
  store.switchTaskModel(id, own, old, false, false);
  expect((await send({ selection: target, expected, sync: true })).status).toBe(409);
  expect(read().modelSelection).toEqual(old);
});

it("cancels pending failover even when sync selects the same backup", async () => {
  const { send, switched, own, read, store, id, threadId } = setup();
  store.switchTask(id, threadId);
  expect(read().threadId).not.toBe(own);
  const selection = read().tasks!.find(task => task.threadId === own)!.modelSelection;
  const expected = modelFingerprint(bulkSnapshot(read()));
  expect((await send({ selection, expected, sync: true })).status).toBe(200);
  expect(switched).toContain(own);
  expect((await send({ selection, expected, sync: true })).status).toBe(409);
  expect((await send({ recover: true })).undo).toBeTruthy();
});

it("does not replace or attach a previous receipt to a no-op", async () => {
  const { send, read } = setup();
  const apply = () => send({ selection: target, expected: modelFingerprint(bulkSnapshot(read())), sync: true });
  const first = await apply();
  expect(first.undo).toBeTruthy();
  const second = await apply();
  expect(second.status).toBe(200);
  expect(second.undo).toBeUndefined();
  expect((await send({ recover: true })).undo).toBe(first.undo);
});

it.each([true, false])("preserves private chats through apply and undo with sync %s", async sync => {
  const { send, busy, own, store, id, gate, read, switched, threadId } = setup();
  gate.hidden = threadId;
  busy.add(threadId);
  const visible = bulkSnapshot(read());
  visible.threads = visible.threads.filter(t => t.id === own);
  const { status, undo } = await send({ selection: target, sync, expected: modelFingerprint(visible) });
  expect(status).toBe(200);
  expect(undo).toBeTruthy();
  expect(store.projectBotForTask(id, threadId)?.modelSelection).toEqual(old);
  gate.actor = "two";
  expect((await send({ recover: true })).undo).toBeNull();
  expect((await send({ undo })).status).toBe(409);
  gate.actor = "one";
  const privateChoice = { ...old, model: "later" };
  store.switchTaskModel(id, threadId, privateChoice, false, false);
  expect((await send({ undo })).status).toBe(200);
  expect(store.projectBotForTask(id, threadId)?.modelSelection).toEqual(privateChoice);
  expect(switched).not.toContain(threadId);
});

it("rechecks visibility after provider lookup", async () => {
  const { send, provider, own, gate, read } = setup();
  provider.snapshot = async () => { gate.hidden = own; return { state: "available" }; };
  expect((await send({ selection: target, expected: modelFingerprint(bulkSnapshot(read())), sync: true })).status).toBe(409);
  expect(read().modelSelection).toEqual(old);
});
