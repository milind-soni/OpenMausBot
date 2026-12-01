import { describe, expect, it, vi } from "vitest";

import type { HandoffView } from "../coordinator.ts";
import type { LimitResetRouteDeps } from "../routes/limit-resets.ts";
import type { Routine } from "../routines.ts";
import { createContinueAfterLimit } from "./continue-after-limit.ts";

const NOW = Date.parse("2026-11-30T10:00:00Z");
const HOUR = 3_600_000;

type Made = Pick<Routine, "id" | "name" | "prompt" | "enabled" | "sourceThreadId" | "schedule">;

function setup(options: { on?: boolean; ready?: boolean; title?: string | null; refuse?: boolean; hold?: boolean } = {}) {
  const routines: Made[] = [];
  let release = () => {};
  const held = options.hold ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve();
  const submit = vi.fn(async (request: { botId: string; threadId: string; proposal: { routine: { name: string; instructions: string; schedule: Routine["schedule"] } } }) => {
    if (options.refuse) throw Object.assign(new Error("Automations are off for this bot."), { status: 403 });
    await held;
    const { name, instructions, schedule } = request.proposal.routine;
    routines.push({ id: `r-${routines.length + 1}`, name, prompt: instructions, enabled: true, sourceThreadId: request.threadId, schedule });
    return { messageId: "m-1", result: { resultId: `r-${routines.length}` } };
  });
  const warned: unknown[] = [];
  const limits = {
    clock: {}, requests: { submit }, engineName: (engine: string) => engine === "helper" ? "Helper Claude" : "Claude",
    routines: {
      listRoutines: () => routines,
      remove: (id: string) => { const at = routines.findIndex((routine) => routine.id === id); if (at >= 0) routines.splice(at, 1); return at >= 0; },
    },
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
  return { host, submit, warned, routines, release };
}

const view = (fields: Partial<HandoffView>) => ({ id: "n", rootId: "n", threadId: "chief-1", botId: "chief", ...fields }) as HandoffView;
const builder = view({ botId: "builder", parentId: "n" });
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("a direct turn the usage limit stopped", () => {
  it("continues after the engine's reset, set up as automatic, only with the setting on, the routines up and the reset ahead", async () => {
    for (const flags of [{ limit: "engine", limitResetsAt: NOW + HOUR }, { limitResetsAt: NOW + HOUR }]) {
      const on = setup();
      on.host.turnStopped("scout", "thread-1", flags);
      expect(on.submit).toHaveBeenCalledWith(expect.objectContaining({ botId: "scout", threadId: "thread-1", proposal: expect.objectContaining({
        routine: expect.objectContaining({ name: "Auto-continue “Quarterly report”", schedule: { type: "limit_reset", engine: "claude", repeat: "once" } }) }) }));
    }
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
    expect(await woken.host.usageLimited(view({}), builder, { engine: "helper", resetsAt: NOW + HOUR })).toBe(true);
    expect(woken.submit).toHaveBeenCalledWith(expect.objectContaining({ botId: "chief", threadId: "chief-1", proposal: expect.objectContaining({
      routine: expect.objectContaining({ name: "Pick up “Quarterly report”", schedule: { type: "limit_reset", engine: "helper", repeat: "once" } }) }) }));
    expect(JSON.stringify(woken.submit.mock.calls[0])).toContain("Builder stopped on Helper Claude's usage limit");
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
    expect(await refused.host.usageLimited(view({}), builder, { engine: "helper", resetsAt: NOW + HOUR })).toBe(false);
    expect(refused.submit).toHaveBeenCalledTimes(1);
    expect(refused.warned).toEqual(["Automations are off for this bot."]);
  });

  it("sets up one wake for two teammates stopped on the same engine at once, and one per engine otherwise", async () => {
    const both = setup({ hold: true });
    const first = both.host.usageLimited(view({}), builder, { engine: "helper", resetsAt: NOW + HOUR });
    const second = both.host.usageLimited(view({}), view({ botId: "tester", parentId: "n" }), { engine: "helper", resetsAt: NOW + HOUR });
    const other = both.host.usageLimited(view({}), builder, { engine: "codex", resetsAt: NOW + HOUR });
    both.release();
    expect(await Promise.all([first, second, other])).toEqual([true, true, true]);
    expect(both.routines.map((routine) => routine.schedule)).toEqual([
      expect.objectContaining({ engine: "helper" }), expect.objectContaining({ engine: "codex" }),
    ]);
  });
});

describe("the person's Stop", () => {
  it("ends what the setting set up in that conversation, never the person's own Continue or another conversation's", async () => {
    const { host, routines } = setup();
    host.turnStopped("chief", "chief-1", { limitResetsAt: NOW + HOUR });
    await host.usageLimited(view({}), builder, { engine: "helper", resetsAt: NOW + HOUR });
    host.turnStopped("scout", "thread-2", { limitResetsAt: NOW + HOUR });
    await settled();
    routines.push({ id: "button", name: "Continue “Quarterly report”", prompt: "", enabled: true, sourceThreadId: "chief-1", schedule: { type: "limit_reset", engine: "codex", repeat: "once", at: null } });
    expect(routines.map((routine) => routine.name)).toEqual(["Auto-continue “Quarterly report”", "Pick up “Quarterly report”", "Auto-continue “Quarterly report”", "Continue “Quarterly report”"]);
    host.stopped("chief-1");
    expect(routines.map((routine) => [routine.name, routine.sourceThreadId])).toEqual([["Auto-continue “Quarterly report”", "thread-2"], ["Continue “Quarterly report”", "chief-1"]]);
  });

  it("ends a wake still being set up when it comes, and the Chief is not told it will be woken", async () => {
    const { host, routines, release } = setup({ hold: true });
    const woken = host.usageLimited(view({}), builder, { engine: "helper", resetsAt: NOW + HOUR });
    host.stopped("chief-1");
    release();
    expect(await woken).toBe(false);
    expect(routines).toEqual([]);
  });
});
