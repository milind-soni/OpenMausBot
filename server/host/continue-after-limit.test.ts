import { describe, expect, it, vi } from "vitest";

import type { HandoffView } from "../coordinator.ts";
import type { LimitResetRouteDeps } from "../routes/limit-resets.ts";
import { createContinueAfterLimit } from "./continue-after-limit.ts";

const NOW = Date.parse("2026-11-30T10:00:00Z");
const HOUR = 3_600_000;

function setup(options: { on?: boolean; ready?: boolean; title?: string | null; refuse?: boolean; warning?: string } = {}) {
  const submit = vi.fn(async () => {
    if (options.refuse) throw Object.assign(new Error("Automations are off for this bot."), { status: 403 });
    return { messageId: "m-1", result: { resultId: "r-1" } };
  });
  const warned: unknown[] = [];
  const limits = {
    clock: {}, routines: { listRoutines: () => [], resetWarning: () => options.warning }, requests: { submit }, engineName: (engine: string) => engine === "helper" ? "Helper Claude" : "Claude",
    threadTitle: () => options.title === undefined ? "Quarterly report" : options.title, threadEngine: () => "claude",
  } as unknown as LimitResetRouteDeps;
  const host = createContinueAfterLimit({
    cfg: () => ({ features: { continueAfterLimit: options.on ?? true } }),
    limits: () => options.ready === false ? undefined : limits,
    botOfThread: (threadId) => threadId === "work-1" ? "builder" : undefined,
    botName: (botId) => botId === "builder" ? "Builder" : undefined,
    engineOf: () => "helper",
    now: () => NOW,
    warn: (_line, error) => { warned.push(error); },
  });
  return { host, submit, warned };
}

const view = (fields: Partial<HandoffView>) => ({ id: "n", rootId: "n", threadId: "chief-1", botId: "chief", ...fields }) as HandoffView;

describe("a direct turn the usage limit stopped", () => {
  it("reports a refused automatic continuation only to the requesting turn", async () => {
    const refused = setup({ refuse: true, warning: "Choose a time instead." });
    const notice = vi.fn();
    const flags = { limitResetsAt: NOW + HOUR };
    await refused.host.turnStopped("scout", "thread-1", flags, notice);
    await refused.host.turnStopped("scout", "thread-1", flags, notice, Promise.resolve(true));
    expect(notice).toHaveBeenCalledWith("thread-1", "Choose a time instead.");
    await setup({ refuse: true }).host.turnStopped("scout", "thread-1", flags, notice);
    await setup().host.turnStopped("scout", "thread-1", flags, notice);
    await setup({ on: false }).host.turnStopped("scout", "thread-1", flags, notice);
    expect(notice).toHaveBeenCalledTimes(1);
  });

  it("continues after the engine's reset only with the setting on, the routines up and the reset ahead", async () => {
    const on = setup();
    on.host.turnStopped("scout", "thread-1", { limit: "engine", limitResetsAt: NOW + HOUR });
    on.host.turnStopped("scout", "thread-1", { limitResetsAt: NOW + HOUR });
    expect(on.submit).toHaveBeenCalledTimes(2);
    expect(on.submit).toHaveBeenCalledWith(expect.objectContaining({ botId: "scout", threadId: "thread-1",
      proposal: expect.objectContaining({ routine: expect.objectContaining({ schedule: { type: "limit_reset", engine: "claude", repeat: "once" } }) }) }));
    for (const [options, flags] of [
      [{ on: false }, { limit: "engine", limitResetsAt: NOW + HOUR }],
      [{ ready: false }, { limit: "engine", limitResetsAt: NOW + HOUR }],
      [{}, { limit: "engine", limitResetsAt: NOW - 1 }],
      [{}, { limit: "engine" }],
      [{}, { limit: "model", limitResetsAt: NOW + HOUR }],
      [{}, { limit: "credits", limitResetsAt: NOW + HOUR }],
      [{}, undefined],
    ] as const) {
      const off = setup(options);
      off.host.turnStopped("scout", "thread-1", flags);
      expect(off.submit, JSON.stringify({ options, flags })).not.toHaveBeenCalled();
    }
  });
});

describe("a hand-off the usage limit stopped", () => {
  it("carries the engine's reset and the engine it was on; a model's own limit or credits carry no reset", () => {
    const { host } = setup();
    expect(host.usageLimitStop("work-1", undefined)).toEqual({});
    expect(host.usageLimitStop("work-1", {})).toEqual({});
    expect(host.usageLimitStop("work-1", { limit: "engine", limitResetsAt: NOW + HOUR })).toEqual({ usageLimit: { resetsAt: NOW + HOUR, engine: "helper" } });
    expect(host.usageLimitStop("work-1", { limitResetsAt: NOW + HOUR })).toEqual({ usageLimit: { resetsAt: NOW + HOUR, engine: "helper" } });
    expect(host.usageLimitStop("work-1", { limit: "model", limitResetsAt: NOW + HOUR })).toEqual({ usageLimit: { engine: "helper" } });
    expect(host.usageLimitStop("elsewhere", { limit: "credits" })).toEqual({ usageLimit: {} });
    expect(host.usageLimitStop("work-1", { limit: "engine", limitResetsAt: NOW + HOUR }, "claude")).toEqual({ usageLimit: { resetsAt: NOW + HOUR, engine: "claude" } });
  });

  it("wakes only the person's own conversation, on the teammate's engine, with the setting on and the reset ahead", async () => {
    const woken = setup();
    expect(await woken.host.usageLimited(view({}), view({ botId: "builder", parentId: "n" }), { engine: "helper", resetsAt: NOW + HOUR })).toBe(true);
    expect(woken.submit).toHaveBeenCalledWith(expect.objectContaining({ botId: "chief", threadId: "chief-1", proposal: expect.objectContaining({
      routine: expect.objectContaining({ name: "Pick up “Quarterly report”", schedule: { type: "limit_reset", engine: "helper", repeat: "once" } }) }) }));
    expect(JSON.stringify(woken.submit.mock.calls[0])).toContain("Builder stopped on Helper Claude's usage limit");
    const builder = view({ botId: "builder", parentId: "n" });
    for (const [options, node, limit] of [
      [{ on: false }, view({}), { engine: "helper", resetsAt: NOW + HOUR }],
      [{ ready: false }, view({}), { engine: "helper", resetsAt: NOW + HOUR }],
      [{ title: null }, view({}), { engine: "helper", resetsAt: NOW + HOUR }],
      [{}, view({ parentId: "root" }), { engine: "helper", resetsAt: NOW + HOUR }],
      [{}, view({}), { engine: "helper", resetsAt: NOW - 1 }],
      [{}, view({}), { engine: "helper" }],
      [{}, view({}), { resetsAt: NOW + HOUR }],
    ] as const) {
      const quiet = setup(options);
      expect(await quiet.host.usageLimited(node, builder, limit), JSON.stringify({ options, node, limit })).toBe(false);
      expect(quiet.submit).not.toHaveBeenCalled();
    }
  });

  it("says it wakes nobody when the automation could not be set up", async () => {
    const refused = setup({ refuse: true });
    expect(await refused.host.usageLimited(view({}), view({ botId: "builder", parentId: "n" }), { engine: "helper", resetsAt: NOW + HOUR })).toBe(false);
    expect(refused.submit).toHaveBeenCalledTimes(1);
    expect(refused.warned).toEqual(["Automations are off for this bot."]);
  });
});
