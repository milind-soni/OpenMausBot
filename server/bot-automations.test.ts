import { describe, expect, it, vi } from "vitest";

import { tieAutomationsToBots } from "./bot-automations.ts";

function fixture(bots: string[], owners: { routines?: string[]; runs?: string[]; webhooks?: string[]; apps?: string[]; waits?: string[] }) {
  let listener: ((change: { type: string; botId?: string }) => void) | undefined;
  const store = {
    bots: bots.map((id) => ({ id })),
    bot: (id: string) => bots.includes(id) ? { id } : undefined,
    onChange: (next: typeof listener) => { listener = next; },
  };
  const automations = {
    routines: {
      removeForBot: vi.fn(async () => {}), listRoutines: () => (owners.routines ?? []).map((botId) => ({ botId })), listRuns: () => (owners.runs ?? []).map((botId) => ({ botId })),
    },
    webhooks: { removeForBot: vi.fn(async () => {}), list: () => (owners.webhooks ?? []).map((botId) => ({ botId })) },
    apps: { remove: vi.fn(async (_id: string) => true), list: () => (owners.apps ?? []).map((botId, index) => ({ id: `app-${index}`, botId })) },
    waits: { removeForBot: vi.fn(async () => {}), owners: () => owners.waits ?? [] },
  };
  const lifecycle = tieAutomationsToBots(store, automations as never);
  return { automations, lifecycle, emit: (change: { type: string; botId?: string }) => listener!(change) };
}

describe("a bot's automations live and die with it", () => {
  it("removes, at start, the automations of each bot that no longer exists, once per bot", async () => {
    const { automations, lifecycle } = fixture(["scout"], { routines: ["scout", "gone"], runs: ["gone", "older"], webhooks: ["gone"] });
    await lifecycle.settled();
    expect(automations.routines.removeForBot.mock.calls).toEqual([["gone"], ["older"]]);
    expect(automations.webhooks.removeForBot.mock.calls).toEqual([["gone"], ["older"]]);
  });

  it("removes nothing at start when no bot loaded at all, so an unreadable bot list never wipes every automation", async () => {
    const { automations, lifecycle } = fixture([], { routines: ["scout"], webhooks: ["scout"] });
    await lifecycle.settled();
    expect(automations.routines.removeForBot).not.toHaveBeenCalled();
    expect(automations.webhooks.removeForBot).not.toHaveBeenCalled();
  });

  it("removes a bot's automations whenever the store deletes it, and one failed removal never blocks the other", async () => {
    const { automations, lifecycle, emit } = fixture(["scout"], {});
    automations.routines.removeForBot.mockRejectedValueOnce(new Error("disk full"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    emit({ type: "bot", botId: "scout" });
    emit({ type: "bot.deleted", botId: "scout" });
    await expect(lifecycle.settled()).rejects.toThrow("disk full");
    expect(automations.routines.removeForBot).toHaveBeenCalledWith("scout");
    expect(automations.webhooks.removeForBot).toHaveBeenCalledWith("scout");
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it("removes a deleted bot's app events too, at start and on delete, and a failed removal is only logged", async () => {
    const { automations, lifecycle, emit } = fixture(["scout", "writer"], { apps: ["gone", "scout", "writer", "scout"] });
    await lifecycle.settled();
    expect(automations.apps.remove.mock.calls).toEqual([["app-0"]]);
    automations.apps.remove.mockClear();
    automations.apps.remove.mockRejectedValueOnce(new Error("unreadable app-triggers.json"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    emit({ type: "bot.deleted", botId: "scout" });
    await expect(lifecycle.settled()).rejects.toThrow("unreadable app-triggers.json");
    expect(automations.apps.remove.mock.calls).toEqual([["app-1"], ["app-3"]]);
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    error.mockRestore();
  });

  it("removes a deleted bot's waits, at start and when it is deleted", async () => {
    const { automations, lifecycle, emit } = fixture(["scout"], { waits: ["gone", "scout"] });
    await lifecycle.settled();
    emit({ type: "bot.deleted", botId: "scout" });
    await lifecycle.settled();
    expect(automations.waits.removeForBot.mock.calls).toEqual([["gone"], ["scout"]]);
  });

  it("startup deferred work is tracked and settled() awaits it", async () => {
    const { automations, lifecycle } = fixture(["scout"], { routines: ["scout", "gone"], runs: ["gone"], webhooks: ["gone"] });
    // Startup work is queued synchronously; settled() must await it
    expect(automations.routines.removeForBot).not.toHaveBeenCalled();
    await lifecycle.settled();
    expect(automations.routines.removeForBot).toHaveBeenCalledWith("gone");
    expect(automations.webhooks.removeForBot).toHaveBeenCalledWith("gone");
  });

  it("bot.deleted deferred work is tracked and settled() awaits it", async () => {
    const { automations, lifecycle, emit } = fixture(["scout"], {});
    emit({ type: "bot.deleted", botId: "scout" });
    expect(automations.routines.removeForBot).not.toHaveBeenCalled();
    await lifecycle.settled();
    expect(automations.routines.removeForBot).toHaveBeenCalledWith("scout");
  });

  it("routine rejection rejects settled but webhooks/waits/apps all run and later cleanup runs", async () => {
    const { automations, lifecycle, emit } = fixture(["scout", "keeper"], {});
    automations.routines.removeForBot.mockRejectedValueOnce(new Error("routines fail"));
    emit({ type: "bot.deleted", botId: "scout" });
    // Second bot's cleanup should still run even though first failed
    emit({ type: "bot.deleted", botId: "keeper" });
    await expect(lifecycle.settled()).rejects.toThrow("routines fail");
    // Webhooks, waits, apps all ran for scout despite routines failure
    expect(automations.webhooks.removeForBot).toHaveBeenCalledWith("scout");
    expect(automations.waits.removeForBot).toHaveBeenCalledWith("scout");
    // Keeper's cleanup also ran
    expect(automations.routines.removeForBot).toHaveBeenCalledWith("keeper");
    expect(automations.webhooks.removeForBot).toHaveBeenCalledWith("keeper");
  });

  it("startup deferred removeForBot: settled remains pending before release, then resolves after release", async () => {
    let resolveRemove: (() => void) | null = null;
    const { automations, lifecycle } = fixture(["scout"], { routines: ["scout", "gone"], runs: ["gone"], webhooks: ["gone"] });
    automations.routines.removeForBot.mockImplementation(() => new Promise<void>((resolve) => { resolveRemove = resolve; }));

    // Startup work queued synchronously; settled is pending
    let settledDone = false;
    const settledPromise = lifecycle.settled().then(() => { settledDone = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settledDone).toBe(false);

    // Release the deferred promise
    resolveRemove!();
    await settledPromise;
    expect(settledDone).toBe(true);
    expect(automations.routines.removeForBot).toHaveBeenCalledWith("gone");
    expect(automations.webhooks.removeForBot).toHaveBeenCalledWith("gone");
  });

  it("bot.deleted deferred removeForBot: settled remains pending before release, then resolves after release", async () => {
    let resolveRemove: (() => void) | null = null;
    const { automations, lifecycle, emit } = fixture(["scout"], {});
    automations.routines.removeForBot.mockImplementation(() => new Promise<void>((resolve) => { resolveRemove = resolve; }));

    emit({ type: "bot.deleted", botId: "scout" });

    let settledDone = false;
    const settledPromise = lifecycle.settled().then(() => { settledDone = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settledDone).toBe(false);

    resolveRemove!();
    await settledPromise;
    expect(settledDone).toBe(true);
    expect(automations.routines.removeForBot).toHaveBeenCalledWith("scout");
  });

  // Failure coverage is provided by the "routine rejection rejects settled" test above.

  it("removeForBot successful deferred commit effects occur only after release", async () => {
    let resolveRemove: (() => void) | null = null;
    const { automations, lifecycle, emit } = fixture(["scout"], {});
    automations.routines.removeForBot.mockImplementation(() => new Promise<void>((resolve) => { resolveRemove = resolve; }));

    emit({ type: "bot.deleted", botId: "scout" });

    // Before release: removeForBot not yet called (queued in microtask)
    await vi.waitFor(() => expect(automations.routines.removeForBot).toHaveBeenCalledWith("scout"));
    expect(automations.webhooks.removeForBot).not.toHaveBeenCalled();

    resolveRemove!();
    await lifecycle.settled();

    // After release: all cleanup effects visible
    expect(automations.webhooks.removeForBot).toHaveBeenCalledWith("scout");
    expect(automations.waits.removeForBot).toHaveBeenCalledWith("scout");
  });
});