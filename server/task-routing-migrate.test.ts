import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { Store, type BotRecord } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const haiku = { instanceId: "claude", model: "claude-haiku-4-5" };

describe("task routing tier migration", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  it("marks empty tiers off on an Auto-on bot and leaves the others following", () => {
    const store = new Store(selection);
    const routed = store.createBot({ name: "Routed" });
    const idle = store.createBot({ name: "Idle" });
    const file = join(DATA_DIR, "bots.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as BotRecord[];
    Object.assign(saved.find((bot) => bot.id === routed.id)!, { taskRouting: true, taskRoutingTiers: { free: haiku } });
    Object.assign(saved.find((bot) => bot.id === idle.id)!, { taskRoutingTiers: { free: haiku } });
    writeFileSync(file, JSON.stringify(saved));

    const reloaded = new Store(selection);
    expect(reloaded.bot(routed.id)?.taskRoutingTiers).toEqual({ free: haiku, daily: false, advanced: false });
    expect(reloaded.bot(idle.id)?.taskRoutingTiers).toEqual({ free: haiku });
    expect(new Store(selection).bot(routed.id)?.taskRoutingTiers).toEqual({ free: haiku, daily: false, advanced: false });
  });
});
