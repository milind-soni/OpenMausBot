import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openControlPlaneDb, type ControlPlaneDb } from "./control-plane-db.ts";
import { JsonRegistry } from "./registry-store.ts";
import { PgRegistry } from "./registry-store-pg.ts";
import { createPgMem } from "./runtime/testing/pg-mem-helper.ts";
import { Store } from "./store.ts";

const selection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });
const dirs: string[] = [];

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-store-pg-startup-"));
  dirs.push(dir);
  process.env.OMB_DATA_DIR = dir;
  const client = createPgMem();
  const db = await openControlPlaneDb(
    { host: "localhost", port: 5432, database: "test", user: "test", password: "test" },
    { connect: async () => client },
  );
  return { db, dir };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.OMB_DATA_DIR;
});

describe("Store PostgreSQL construction", () => {
  it("opens the PG registry before any JSON registry read", async () => {
    const { db } = await fixture();
    try {
      const order: string[] = [];
      const open = PgRegistry.open.bind(PgRegistry);
      vi.spyOn(PgRegistry, "open").mockImplementation(async (database: ControlPlaneDb) => {
        order.push("pg");
        return open(database);
      });
      vi.spyOn(JsonRegistry.prototype, "loadBots").mockImplementation(() => { throw new Error("JSON bots read"); });
      vi.spyOn(JsonRegistry.prototype, "loadGroups").mockImplementation(() => { throw new Error("JSON groups read"); });

      const store = await Store.openPg(db, selection);
      expect(order).toEqual(["pg"]);
      expect(store.bots).toEqual([]);
      expect(store.groups).toEqual([]);
      await store.closeRegistry();
    } finally {
      await db.close();
    }
  });

  it("finishes initial migration writes before open resolves", async () => {
    const { db } = await fixture();
    try {
      await db.putDocument("bots", [{
        id: "bot-1", threadId: "thread-1", name: "Pepper", busy: true, activity: "working",
        modelSelection: selection(), resumeCursors: {}, createdAt: 1,
      }]);
      await db.putDocument("groups", []);

      const original = db.putDocument.bind(db);
      let release: () => void = () => {};
      let called = false;
      vi.spyOn(db, "putDocument").mockImplementation(async (name, doc) => {
        if (name === "bots" && !called) {
          called = true;
          await new Promise<void>((resolve) => { release = resolve; });
        }
        return original(name, doc);
      });

      let resolved = false;
      const opening = Store.openPg(db, selection).then((store) => { resolved = true; return store; });
      await vi.waitFor(() => { expect(called).toBe(true); });
      expect(resolved).toBe(false);
      release();
      const store = await opening;
      expect(store.bots[0]).toMatchObject({ id: "bot-1", busy: false, activity: "idle" });
      expect((await db.getDocument("bots"))?.[0]).not.toHaveProperty("busy");
      await store.closeRegistry();
    } finally {
      await db.close();
    }
  });

  it("rejects invalid PG state before returning a Store", async () => {
    const { db } = await fixture();
    try {
      await db.putDocument("bots", { invalid: true });
      await expect(Store.openPg(db, selection)).rejects.toThrow("not an array");
    } finally {
      await db.close();
    }
  });

  it("drains accepted later writes before registry and DB close", async () => {
    const { db } = await fixture();
    try {
      await db.putDocument("bots", [{
        id: "bot-1", threadId: "thread-1", name: "Pepper",
        modelSelection: selection(), resumeCursors: {}, createdAt: 1,
        tasks: [{ threadId: "thread-1", title: "Main", createdAt: 1, updatedAt: 1, resumeCursors: {} }],
      }]);
      await db.putDocument("groups", []);
      const store = await Store.openPg(db, selection);
      await store.addTaskUsage("bot-1", "thread-1", { input: 1, output: 2, costUsd: 0.01 });
      await store.closeRegistry();
      const saved = (await db.getDocument("bots"))?.[0]?.tasks?.[0]?.usage;
      expect(saved).toMatchObject({ input: 1, output: 2, turns: 1 });
      await db.close();
    } finally {
      await db.close();
    }
  });
});
