import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { Store, type BotRecord } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const haiku = { instanceId: "claude", model: "claude-haiku-4-5" };
const sonnet = { instanceId: "claude", model: "claude-sonnet-5" };
const marker = () => join(DATA_DIR, "task-routing-v2");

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
    delete idleSaved.taskRouting;
    Object.assign(idleSaved, { taskRoutingTiers: { free: haiku } });
    writeFileSync(file, JSON.stringify(saved));
    rmSync(marker(), { force: true });

    const reloaded = new Store(selection);
    expect(reloaded.bot(routed.id)?.taskRoutingTiers).toEqual({ free: haiku, daily: false, advanced: false });
    expect(reloaded.bot(idle.id)?.taskRouting).toBe(false);
    expect(reloaded.bot(idle.id)?.taskRoutingTiers).toEqual({ free: haiku });

    reloaded.patchBot(routed.id, { taskRouting: undefined, taskRoutingTiers: { free: haiku, daily: sonnet } });
    const again = new Store(selection);
    expect(again.bot(routed.id)?.taskRouting).toBeUndefined();
    expect(again.bot(routed.id)?.taskRoutingTiers).toEqual({ free: haiku, daily: sonnet });
    expect(again.bot(idle.id)?.taskRouting).toBe(false);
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
    expect(new Store(selection).bot("specialist")?.taskRouting).toBeUndefined();
  });

  it("lets a bot created after upgrade follow the app default", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Fresh" });
    expect(bot.taskRouting).toBeUndefined();
    const file = join(DATA_DIR, "bots.json");
    expect(readFileSync(file, "utf8")).not.toContain("taskRouting");
    expect(new Store(selection).bot(bot.id)?.taskRouting).toBeUndefined();
    expect(readFileSync(file, "utf8")).not.toContain("taskRouting");
  });
});
