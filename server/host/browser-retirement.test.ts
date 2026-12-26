import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { browserRetirement } from "./browser-retirement.ts";

const spec = { command: "/fixture/agent-browser", env: {} };

describe("browsers closing after a switch", () => {
  beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });
  const setup = (close: () => Promise<boolean>) => {
    const state = { moved: false, open: false, switched: 0 };
    const deps = { close: vi.fn(close), braveMoved: () => state.moved, anyOpen: () => state.open, switchBrowser: () => { state.switched++; state.moved = false; } };
    return { state, deps, retirement: browserRetirement(deps) };
  };

  it("refuses the next browser of the same name while the old one does not close, and lets it through once it does", async () => {
    let closes = false;
    const { deps, retirement } = setup(async () => closes);
    retirement.retire("bot-a", spec);
    await expect(retirement.settled("bot-a", true)).rejects.toThrow("still closing");
    expect(deps.close).toHaveBeenCalledTimes(2);
    await retirement.settled("bot-a", false);
    await retirement.settled("bot-b", true);
    closes = true;
    await retirement.settled("bot-a", true);
    await retirement.settled("bot-a", true);
    expect(deps.close).toHaveBeenCalledTimes(3);
  });

  it("follows a Brave installed or removed since only once no browser is open", async () => {
    const { state, retirement } = setup(async () => true);
    Object.assign(state, { moved: true, open: true });
    await retirement.settled("bot-a", true);
    expect(state.switched).toBe(0);
    state.open = false;
    await retirement.settled("bot-a", true);
    await retirement.settled("bot-a", true);
    expect(state.switched).toBe(1);
  });
});
