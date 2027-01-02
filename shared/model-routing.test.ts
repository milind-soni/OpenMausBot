import { describe, expect, it } from "vitest";

import { checkedTaskRoutingTierPatch, migrateTaskRoutingTiers, resolveTaskRouting, taskRoutingTurnUnchanged } from "./model-routing.ts";

const haiku = { instanceId: "claude", model: "claude-haiku-4-5" };
const sonnet = { instanceId: "claude", model: "claude-sonnet-5" };
const opus = { instanceId: "claude", model: "claude-opus-5" };
const defaults = { enabled: true, free: haiku, daily: sonnet, advanced: opus };

describe("resolveTaskRouting", () => {
  it("uses the app defaults when the bot has set nothing", () => {
    expect(resolveTaskRouting({}, defaults)).toEqual({ enabled: true, tiers: { free: haiku, daily: sonnet, advanced: opus } });
  });

  it("keeps a custom tier, skips an off tier, and follows the rest", () => {
    expect(resolveTaskRouting({ taskRoutingTiers: { daily: opus, advanced: false } }, defaults)).toEqual({
      enabled: true, tiers: { free: haiku, daily: opus },
    });
  });

  it("lets a bot turn Auto off while the app default is on", () => {
    expect(resolveTaskRouting({ taskRouting: false }, defaults).enabled).toBe(false);
  });

  it("lets a bot turn Auto on while the app default is off", () => {
    expect(resolveTaskRouting({ taskRouting: true }, { enabled: false, free: haiku })).toEqual({
      enabled: true, tiers: { free: haiku },
    });
  });

  it("treats a cleared tier as follow, then empty when the app has none", () => {
    expect(resolveTaskRouting({ taskRoutingTiers: { free: null } }, defaults).tiers.free).toEqual(haiku);
    expect(resolveTaskRouting({}, {})).toEqual({ enabled: false, tiers: {} });
    expect(resolveTaskRouting({ taskRoutingTiers: { free: haiku } }, {})).toEqual({
      enabled: false, tiers: { free: haiku },
    });
  });
});

describe("migrateTaskRoutingTiers", () => {
  it("marks empty tiers off when Auto is on and some tiers were set", () => {
    const bot = { taskRouting: true as boolean | undefined, taskRoutingTiers: { free: haiku } as { free?: typeof haiku | false; daily?: false; advanced?: false } };
    expect(migrateTaskRoutingTiers(bot)).toBe(true);
    expect(bot.taskRoutingTiers).toEqual({ free: haiku, daily: false, advanced: false });
    expect(migrateTaskRoutingTiers(bot)).toBe(false);
  });

  it("marks every missing tier off on a legacy Auto-on bot with no tiers or an empty tier object", () => {
    const bare = { taskRouting: true as boolean | undefined, taskRoutingTiers: undefined as { free?: false; daily?: false; advanced?: false } | undefined };
    expect(migrateTaskRoutingTiers(bare)).toBe(true);
    expect(bare.taskRoutingTiers).toEqual({ free: false, daily: false, advanced: false });
    const empty = { taskRouting: true as boolean | undefined, taskRoutingTiers: {} };
    expect(migrateTaskRoutingTiers(empty)).toBe(true);
    expect(empty.taskRoutingTiers).toEqual({ free: false, daily: false, advanced: false });
  });

  it("writes Auto off on bots that had no Auto value, and skips a later follow choice", () => {
    const idle = { taskRoutingTiers: { free: haiku } } as { taskRouting?: boolean; taskRoutingTiers: { free: typeof haiku } };
    expect(migrateTaskRoutingTiers(idle)).toBe(true);
    expect(idle.taskRouting).toBe(false);
    expect(idle.taskRoutingTiers).toEqual({ free: haiku });
    expect(migrateTaskRoutingTiers(idle)).toBe(false);
  });
});

describe("checkedTaskRoutingTierPatch", () => {
  it("keeps a checked model and drops keys the request did not send", () => {
    expect(checkedTaskRoutingTierPatch(
      { free: { instanceId: "claude", model: "claude-haiku-4-5", extra: true }, daily: null },
      { free: haiku, daily: sonnet },
    )).toEqual({ free: haiku, daily: null });
  });
});

describe("taskRoutingTurnUnchanged", () => {
  it("detects an app default change during a retry", () => {
    const bot = { modelSelection: sonnet, taskRoutingTiers: { free: haiku } };
    const started = resolveTaskRouting(bot, defaults);
    expect(taskRoutingTurnUnchanged(bot, bot, started, defaults)).toBe(true);
    expect(taskRoutingTurnUnchanged(bot, bot, started, { ...defaults, daily: opus })).toBe(false);
  });
});
