import { describe, expect, it, vi } from "vitest";

import { requiredScope } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import { createBotAccessBulkRoutes } from "./bot-access-bulk.ts";

const bot = (id: string, name: string, extra: Partial<BotRecord> = {}) => ({
  id, name, threadId: `thread-${id}`, composio: true,
  connectorScopes: { apps: { gmail: "read" as const }, accounts: { gmail: ["acct-1"] } },
  connectorTools: { gmail: { tools: ["GMAIL_FETCH_EMAILS"] } },
  ...extra,
}) as BotRecord;

function fixture(initial: BotRecord[]) {
  const bots = new Map(initial.map((one) => [one.id, one]));
  const patches: Array<{ id: string; patch: unknown }> = [];
  const records: unknown[] = [];
  const store = {
    bot: (id: string) => bots.get(id) ?? null,
    patchBotsConnectorAccess: vi.fn((changes: Array<{ id: string; patch: Record<string, unknown> }>) => changes.map(({ id, patch }) => {
      patches.push({ id, patch });
      const current = bots.get(id)!;
      const next = { ...current } as BotRecord & Record<string, unknown>;
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      bots.set(id, next as BotRecord);
      return next as BotRecord;
    })),
  };
  const routes = createBotAccessBulkRoutes({
    store,
    levelOf: (_auth, id) => id === "locked" ? "view" : id === "hidden" ? "none" : "edit",
    wireBot: (one) => one as never,
    record: (_auth, row) => records.push(row),
    now: () => 1_000,
  });
  const call = async (path: string, body: unknown, auth: object = { kind: "loopback" }) => {
    const context = {
      req: {} as never, res: {} as never, path, method: "POST", auth: auth as never,
      json: (_res: unknown, status: number, value: unknown) => ({ status, value }),
      readBody: async () => body,
    };
    return await routes(context as never) as unknown as { status: number; value: Record<string, unknown> };
  };
  return { bots, patches, records, store, call };
}

describe("bulk connected-app access", () => {
  it("copies apps, account limits and tool grants to every target in one store write", async () => {
    expect(requiredScope("POST", "/api/bots/access/bulk-apply")).toBe("client");
    expect(requiredScope("POST", "/api/bots/access/bulk-undo")).toBe("client");
    expect(requiredScope("GET", "/api/bots/access/bulk-apply")).toBe("admin");
    const source = bot("source", "Source");
    const first = bot("first", "First", { connectorScopes: { apps: {} }, connectorTools: {} });
    const second = bot("second", "Second", { connectorScopes: { apps: { slack: "read" } } });
    const f = fixture([source, first, second]);
    const answer = await f.call("/api/bots/access/bulk-apply", { sourceBotId: "source", targetBotIds: ["first", "second"], confirmWiden: true });
    expect(answer.status).toBe(200);
    expect(answer.value).toMatchObject({ changed: 2, undoToken: expect.any(String) });
    expect(f.store.patchBotsConnectorAccess).toHaveBeenCalledOnce();
    expect(f.patches).toEqual([
      { id: "first", patch: { composio: true, connectorScopes: source.connectorScopes, connectorTools: source.connectorTools } },
      { id: "second", patch: { composio: true, connectorScopes: source.connectorScopes, connectorTools: source.connectorTools } },
    ]);
    expect(f.records).toHaveLength(2);
  });

  it("asks once before widening and allows a narrowing without asking", async () => {
    const source = bot("source", "Source", { connectorScopes: { apps: { gmail: "read" } }, connectorTools: { gmail: { tools: ["GMAIL_FETCH_EMAILS"] } } });
    const narrow = bot("narrow", "Narrow", { connectorScopes: { apps: {} }, connectorTools: {} });
    const f = fixture([source, narrow]);
    expect(await f.call("/api/bots/access/bulk-apply", { sourceBotId: "source", targetBotIds: ["narrow"] }))
      .toMatchObject({ status: 409, value: { code: "confirm_widen" } });
    expect(f.store.patchBotsConnectorAccess).not.toHaveBeenCalled();
    expect(await f.call("/api/bots/access/bulk-apply", { sourceBotId: "source", targetBotIds: ["narrow"], confirmWiden: true }))
      .toMatchObject({ status: 200, value: { changed: 1 } });

    const limited = bot("limited", "Limited", { connectorScopes: undefined, connectorTools: undefined });
    const second = fixture([source, limited]);
    expect(await second.call("/api/bots/access/bulk-apply", { sourceBotId: "source", targetBotIds: ["limited"] }))
      .toMatchObject({ status: 200, value: { changed: 1 } });
  });

  it("restores only an untouched, still-editable result and refuses stale Undo", async () => {
    const source = bot("source", "Source");
    const target = bot("target", "Target", { connectorScopes: { apps: {} }, connectorTools: {} });
    const f = fixture([source, target]);
    const applied = await f.call("/api/bots/access/bulk-apply", { sourceBotId: "source", targetBotIds: ["target"], confirmWiden: true });
    const token = applied.value.undoToken as string;
    expect(await f.call("/api/bots/access/bulk-undo", { token })).toMatchObject({ status: 200, value: { restored: 1 } });
    expect(f.bots.get("target")?.connectorScopes).toEqual({ apps: {} });
    expect(f.records).toHaveLength(2);

    const again = await f.call("/api/bots/access/bulk-apply", { sourceBotId: "source", targetBotIds: ["target"], confirmWiden: true });
    f.bots.set("target", { ...f.bots.get("target")!, connectorScopes: { apps: { slack: "read" } } });
    expect(await f.call("/api/bots/access/bulk-undo", { token: again.value.undoToken }))
      .toMatchObject({ status: 409 });
  });

  it("refuses a source or target the caller cannot edit and unknown bots", async () => {
    const source = bot("source", "Source");
    const locked = bot("locked", "Locked");
    const f = fixture([source, locked, bot("target", "Target")]);
    expect(await f.call("/api/bots/access/bulk-apply", { sourceBotId: "source", targetBotIds: ["locked"] }))
      .toMatchObject({ status: 403 });
    expect(await f.call("/api/bots/access/bulk-apply", { sourceBotId: "missing", targetBotIds: ["target"] }))
      .toMatchObject({ status: 404 });
    expect(await f.call("/api/bots/access/bulk-apply", { sourceBotId: "source", targetBotIds: ["missing"] }))
      .toMatchObject({ status: 404 });
    expect(await f.call("/api/bots/access/bulk-apply", { sourceBotId: "source", targetBotIds: ["source", "target"] }))
      .toMatchObject({ status: 400 });
  });

  it("answers for a bot hidden from the caller as for one that does not exist, wherever it is named", async () => {
    const f = fixture([bot("source", "Source"), bot("locked", "Locked"), bot("hidden", "Hidden"), bot("target", "Target", { connectorScopes: { apps: {} } })]);
    const ask = (sourceBotId: string, ...targetBotIds: string[]) => f.call("/api/bots/access/bulk-apply", { sourceBotId, targetBotIds, confirmWiden: true });
    for (const named of [(id: string) => ask(id, "target"), (id: string) => ask("source", id), (id: string) => ask("source", "target", id), (id: string) => ask("source", "locked", id), (id: string) => ask("locked", id)]) {
      const answer = await named("hidden");
      expect(answer).toMatchObject({ status: 404 });
      expect(answer).toEqual(await named("missing"));
    }
    expect(f.store.patchBotsConnectorAccess).not.toHaveBeenCalled();
  });
});
