import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { browserRetirement } from "./browser-retirement.ts";

const yes = () => true, no = () => false;
const spec = { command: "/fixture/agent-browser", env: {} };

describe("browsers closing after a switch", () => {
  beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });
  const setup = (close: (session: string, used: typeof spec) => Promise<boolean>) => {
    const state = { moved: false, open: false, switched: 0 };
    const deps = { close: vi.fn(close), braveMoved: () => state.moved, anyOpen: () => state.open, switchBrowser: () => { state.switched++; state.moved = false; } };
    return { state, deps, retirement: browserRetirement(deps) };
  };

  it("refuses the next browser of the same name while the old one does not close, and lets it through once it does", async () => {
    let closes = false;
    const { deps, retirement } = setup(async () => closes);
    retirement.retire("bot-a", spec);
    await expect(retirement.settled("bot-a", yes)).rejects.toThrow("still closing");
    expect(deps.close).toHaveBeenCalledTimes(2);
    await retirement.settled("bot-a", no);
    await retirement.settled("bot-b", yes);
    closes = true;
    await retirement.settled("bot-a", yes);
    await retirement.settled("bot-a", yes);
    expect(deps.close).toHaveBeenCalledTimes(3);
  });

  it("follows a Brave installed or removed since only once no browser is open", async () => {
    const { state, retirement } = setup(async () => true);
    Object.assign(state, { moved: true, open: true });
    await retirement.settled("bot-a", yes);
    expect(state.switched).toBe(0);
    state.open = false;
    await retirement.settled("bot-a", yes);
    await retirement.settled("bot-a", yes);
    expect(state.switched).toBe(1);
  });

  it("still waits for an old browser that did not close after a later one of the session did", async () => {
    const stuck = { ...spec, command: "/fixture/stuck" };
    const { retirement } = setup(async (_session, used) => used !== stuck);
    retirement.retire("bot-a", stuck);
    await retirement.settled("bot-a", no);
    retirement.retire("bot-a", spec);
    await retirement.settled("bot-a", no);
    await expect(retirement.settled("bot-a", yes)).rejects.toThrow("still closing");
  });

  it("tries another session's failed close again before it follows Brave", async () => {
    let closes = false;
    const { state, retirement } = setup(async () => closes);
    retirement.retire("bot-a", spec);
    await retirement.settled("bot-a", no);
    state.moved = true;
    await retirement.settled("bot-b", yes);
    expect(state.switched).toBe(0);
    closes = true;
    await retirement.settled("bot-b", yes);
    expect(state.switched).toBe(1);
  });

  it("goes by the engine chosen while it waited, and waits for what that switch closes", async () => {
    const closing: Array<(closed: boolean) => void> = [];
    const { retirement } = setup(() => new Promise((resolve) => { closing.push(resolve); }));
    let shares = false, done = false;
    retirement.retire("bot-a", spec);
    const settled = retirement.settled("bot-a", () => shares).then((answer) => { done = true; return answer; });
    shares = true;
    retirement.retire("bot-a", spec);
    closing[0]!(true);
    await vi.waitFor(() => expect(closing).toHaveLength(2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    closing[1]!(true);
    expect(await settled).toBe(true);
  });

  it("lets a call through when the engine chosen while it waited can run beside the old browser", async () => {
    let shares = true;
    const { retirement } = setup(async () => { if (tries++) shares = false; return false; });
    let tries = 0;
    retirement.retire("bot-a", spec);
    expect(await retirement.settled("bot-a", () => shares)).toBe(false);
  });

  it("closes a browser being signed out only after the sign-out, and keeps the next one of its name waiting until then", async () => {
    const events: string[] = [];
    const { retirement } = setup(async () => { events.push("closed"); return true; });
    let finish!: () => void;
    const signOut = retirement.signOut("bot-a", () => new Promise<void>((resolve) => { finish = () => { events.push("signed out"); resolve(); }; }));
    await vi.waitFor(() => expect(finish).toBeDefined());
    retirement.retire("bot-a", spec);
    const next = retirement.settled("bot-a", yes).then(() => { events.push("next"); });
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual([]);
    finish();
    await Promise.all([signOut, next]);
    expect(events).toEqual(["signed out", "closed", "next"]);
  });

  it("starts no sign-out while an old browser of the session does not close", async () => {
    const { retirement } = setup(async () => false);
    const work = vi.fn(async () => undefined);
    retirement.retire("bot-a", spec);
    await expect(retirement.signOut("bot-a", work)).rejects.toThrow("still closing");
    expect(work).not.toHaveBeenCalled();
  });

  it("keeps the session's other calls waiting during a sign-out, but not another session's or another engine's", async () => {
    const { retirement } = setup(async () => true);
    let finish!: () => void;
    const signOut = retirement.signOut("bot-a", () => new Promise<void>((resolve) => { finish = resolve; }));
    await vi.waitFor(() => expect(finish).toBeDefined());
    let through = false;
    const call = retirement.settled("bot-a", yes).then(() => { through = true; });
    await retirement.settled("bot-b", yes);
    await retirement.settled("bot-a", no);
    expect(through).toBe(false);
    finish();
    await Promise.all([signOut, call]);
    expect(through).toBe(true);
  });
});
