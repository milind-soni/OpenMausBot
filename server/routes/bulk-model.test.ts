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
  const store = new Store(() => old);
  const { id, threadId } = store.createBot({ name: "Ada" });
  const own = store.createTask(id, "Separate")!.threadId;
  store.switchTaskModel(id, own, { ...old, model: "other" }, false, false, {}, true);
  const busy = new Set<string>();
  const gate = { owner: true, blocked: false };
  const provider = { enabled: true, models: { options: [] }, snapshot: async () => ({ state: "available" }) };
  const handler = createBotSettingsRoutes({
    store, registry: { get: () => provider }, cloudHome: true, cloudOwnerSession: () => gate.owner, activeGroupTurnForBot: () => null,
    threadBusy: (_: string, thread: string) => busy.has(thread),
    supportsApprovalMode: () => true, engineSwitchNeedsAsk: () => gate.blocked,
    checkedModelSelection: (selection: typeof old) => selection.model === "bad"
      ? { ok: false, status: 400, error: "unsupported" } : { ok: true, selection },
    wireBot: () => ({ id }),
  } as unknown as BotSettingsRouteDeps);
  const path = "/api/bots/" + id + "/bulk-model";
  expect(requiredScope("POST", path)).toBe("admin");
  async function send(body: unknown) {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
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
      const reply = await response.json() as { undo?: string };
      return { status: response.status, undo: reply.undo };
    } finally {
      await new Promise<void>(done => server.close(() => done()));
    }
  }
  return { provider, send, busy, gate, store, id, own, threadId, read: () => store.bot(id)! };
}

it.each([true, false])("changes account and reasoning atomically with sync %s and restores overrides", async sync => {
  const { send, read, store, id, threadId, own } = setup();
  const before = structuredClone(read());
  const { status, undo } = await send({ selection: target, sync, expected: old });
  expect(status).toBe(200);
  expect(undo).toBeTruthy();
  expect(read().modelSelection).toEqual(target);
  expect(read().newThreadModel).toBeUndefined();
  expect(store.projectBotForTask(id, threadId)?.modelSelection).toEqual(sync ? target : old);
  expect(store.projectBotForTask(id, own)?.modelSelection).toEqual(sync ? target : before.newThreadModel);
  expect((await send({ undo })).status).toBe(200);
  expect(read()).toEqual(before);
  expect((await send({ undo })).status).toBe(409);
});

it("refuses stale, busy, unauthorized, incompatible and unsafe edits without partial writes", async () => {
  const { send, busy, own, store, id, gate, read } = setup();
  const body = { selection: target, expected: old, sync: true };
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
  expect((await send({ selection: target, expected: old, sync: true })).status).toBe(409);
  expect(read().modelSelection).toEqual(old);
});
