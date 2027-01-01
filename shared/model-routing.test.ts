import { describe, expect, it } from "vitest";

import { migrateTaskRoutingTiers, resolveTaskRouting } from "./model-routing.ts";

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
    const bot = { taskRouting: true, taskRoutingTiers: { free: haiku } };
    expect(migrateTaskRoutingTiers(bot)).toBe(true);
    expect(bot.taskRoutingTiers).toEqual({ free: haiku, daily: false, advanced: false });
    expect(migrateTaskRoutingTiers(bot)).toBe(false);
  });

  it("leaves bots that never turned Auto on, or have no tiers, following defaults", () => {
    const idle = { taskRoutingTiers: { free: haiku } };
    expect(migrateTaskRoutingTiers(idle)).toBe(false);
    expect(idle.taskRoutingTiers).toEqual({ free: haiku });
    const bare = { taskRouting: true };
    expect(migrateTaskRoutingTiers(bare)).toBe(false);
    expect(bare).toEqual({ taskRouting: true });
  });
});
