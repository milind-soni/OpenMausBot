import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { Store, type BotRecord } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const haiku = { instanceId: "claude", model: "claude-haiku-4-5" };
const sonnet = { instanceId: "claude", model: "claude-sonnet-5" };

describe("task routing tier migration", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("upgrades existing bots once, then keeps later follow choices across reload", () => {
    const store = new Store(selection);
    const routed = store.createBot({ name: "Routed" });
    const idle = store.createBot({ name: "Idle" });
    const file = join(DATA_DIR, "bots.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as BotRecord[];
    const routedSaved = saved.find((bot) => bot.id === routed.id)!;
    const idleSaved = saved.find((bot) => bot.id === idle.id)!;
    Object.assign(routedSaved, { taskRouting: true, taskRoutingTiers: { free: haiku } });
    delete routedSaved.taskRoutingVersion;
    delete idleSaved.taskRouting;
    delete idleSaved.taskRoutingVersion;
    Object.assign(idleSaved, { taskRoutingTiers: { free: haiku } });
    writeFileSync(file, JSON.stringify(saved));

    const reloaded = new Store(selection);
    expect(reloaded.bot(routed.id)?.taskRoutingTiers).toEqual({ free: haiku, daily: false, advanced: false });
    expect(reloaded.bot(routed.id)?.taskRoutingVersion).toBe(2);
    expect(reloaded.bot(idle.id)?.taskRouting).toBe(false);
    expect(reloaded.bot(idle.id)?.taskRoutingTiers).toEqual({ free: haiku });
    expect(reloaded.bot(idle.id)?.taskRoutingVersion).toBe(2);

    reloaded.patchBot(routed.id, { taskRoutingTiers: { free: haiku, daily: sonnet }, taskRoutingVersion: 2 });
    const again = new Store(selection);
    expect(again.bot(routed.id)?.taskRoutingTiers).toEqual({ free: haiku, daily: sonnet });
    expect(again.bot(idle.id)?.taskRouting).toBe(false);
    expect(new Store(selection).bot(routed.id)?.taskRoutingVersion).toBe(2);
  });

  it("keeps a team-created bot following Auto defaults across restart", () => {
    const store = new Store(selection);
    const chief = store.createBot({ name: "Chief" });
    store.patchBot(chief.id, { chiefOfStaff: true });
    store.applyTeamSetup({
      version: 1, requestId: "setup-routing", botId: chief.id, threadId: chief.threadId, reason: "Requested", createdAt: 1,
      requesterRevision: "fixture", newTeams: [],
      operations: [{ action: "create", botId: "specialist", threadId: "specialist-thread", fields: { name: "Specialist", modelSelection: selection() } }],
    });
    expect(store.bot("specialist")?.taskRouting).toBeUndefined();
    expect(store.bot("specialist")?.taskRoutingVersion).toBe(2);
    expect(new Store(selection).bot("specialist")?.taskRouting).toBeUndefined();
  });

  it("lets a bot created after upgrade follow the app default", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Fresh" });
    expect(bot.taskRouting).toBeUndefined();
    expect(bot.taskRoutingVersion).toBe(2);
    expect(new Store(selection).bot(bot.id)?.taskRouting).toBeUndefined();
  });
});
