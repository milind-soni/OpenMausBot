import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { Store } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

describe("reordering rooms", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("leaves the rooms as they were when the new order cannot be saved", async () => {
    const store = new Store(selection);
    const bot = await store.createBot({ name: "Ada" });
    for (const name of ["One", "Two", "Three"]) await store.createGroup(name, [bot.id]);
    const before = store.groups.map((group) => group.id), wanted = [...before].reverse();
    const write = vi.spyOn(store as unknown as { saveGroupsAsync: (...args: unknown[]) => Promise<void> }, "saveGroupsAsync").mockRejectedValue(new Error("disk full"));
    try {
      await expect(store.reorderGroups(wanted)).rejects.toThrow();
      expect(store.groups.map((group) => group.id)).toEqual(before);
    } finally {
      write.mockRestore();
    }
    expect((await store.reorderGroups(wanted))?.map((group) => group.id)).toEqual(wanted);
  });
});