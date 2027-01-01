import { describe, expect, it } from "vitest";

import { resolveTaskRouting } from "./model-routing.ts";

const haiku = { instanceId: "claude", model: "claude-haiku-4-5" };
const sonnet = { instanceId: "claude", model: "claude-sonnet-5" };
const opus = { instanceId: "claude", model: "claude-opus-5" };
const defaults = { enabled: true, free: haiku, daily: sonnet, advanced: opus };

describe("resolveTaskRouting", () => {
  it("uses the app defaults when the bot has set nothing", () => {
    expect(resolveTaskRouting({}, defaults)).toEqual({ enabled: true, tiers: { free: haiku, daily: sonnet, advanced: opus } });
  });

  it("keeps a bot override and fills the other tiers from the app", () => {
    expect(resolveTaskRouting({ taskRoutingTiers: { daily: opus } }, defaults)).toEqual({
      enabled: true, tiers: { free: haiku, daily: opus, advanced: opus },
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
