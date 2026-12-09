import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { Store } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

describe("Store.workThread", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("finds the standing work thread its done work closed into the archive, but not one the person archived", () => {
    const store = new Store(selection);
    const lead = store.createBot({ name: "Lee" });
    const chief = store.createBot({ name: "Clive" });
    const standing = store.createTask(lead.id, undefined, false, undefined, { botId: chief.id, name: chief.name, threadId: "chief-chat", kind: "work", at: 1 })!;
    store.setTaskClosedBy(lead.id, standing.threadId, { botId: chief.id, name: chief.name, at: 50 });
    store.patchTask(lead.id, standing.threadId, { archivedAt: 50 });
    expect(store.workThread(lead.id, chief.id, "chief-chat")?.threadId).toBe(standing.threadId);
    store.patchTask(lead.id, standing.threadId, { archivedAt: 60 });
    expect(store.workThread(lead.id, chief.id, "chief-chat")).toBeUndefined();
  });
});
