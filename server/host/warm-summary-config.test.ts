import { describe, expect, it, vi } from "vitest";

import type { JsonObject } from "../schema.ts";
import { codexIdleCompactionDependencies, watchWarmSummaryConfig } from "./warm-summary-host.ts";

describe("Codex idle-compaction settings", () => {
  it("checks the session and selection the next turn would actually resume", () => {
    const bot = { id: "b1", modelSelection: { model: "gpt-5-codex" } } as never;
    const instance = { driverKind: "codex", adapter: { capabilities: {} } } as never;
    const nextTurnResumes = vi.fn(() => true);
    const deps = codexIdleCompactionDependencies({
      config: () => ({ features: { codexIdleCompaction: true }, context: { codexIdleCompaction: { idleMinutes: 15 } } }),
      store: { projectBotForTask: () => bot } as never,
      instance: () => instance,
      nextTurnResumes,
    });

    expect(deps.codexIdleCompaction()).toEqual({ enabled: true, idleMinutes: 15 });
    expect(deps.compactAtSet()).toBe(false);
    expect(deps.resumesSession({ botId: "b1", threadId: "t1", instanceId: "codex" }, "native-session")).toBe(true);
    expect(nextTurnResumes).toHaveBeenCalledWith(expect.objectContaining({
      bot, threadId: "t1", model: "gpt-5-codex", instance, generation: "idle-compaction", manual: false,
    }), "native-session");
  });

  it("reads saved settings after the synchronous config-save listener has returned", async () => {
    let listener: ((before: JsonObject, after: JsonObject) => void) | undefined;
    let config = { features: { codexIdleCompaction: false }, context: { codexIdleCompaction: { idleMinutes: 5 } } };
    let budgetAllowsCompaction = true;
    const subscribeConfig = (next: (before: JsonObject, after: JsonObject) => void) => {
      listener = next;
      return vi.fn();
    };
    const refresh = vi.fn();
    const codexIdleSettingsChanged = vi.fn();
    const unsubscribe = watchWarmSummaryConfig(subscribeConfig, () => config, () => budgetAllowsCompaction, refresh, { codexIdleSettingsChanged } as never);

    listener?.({ cacheKeepWarm: null, context: {}, features: { codexIdleCompaction: false } },
      { cacheKeepWarm: null, context: { codexIdleCompaction: { idleMinutes: 15 } }, features: { codexIdleCompaction: true } });
    config = { features: { codexIdleCompaction: true }, context: { codexIdleCompaction: { idleMinutes: 15 } } };
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(refresh).not.toHaveBeenCalled();
    expect(codexIdleSettingsChanged).toHaveBeenCalledWith(true, 15 * 60_000);

    listener?.({ cacheKeepWarm: null, context: config.context, features: config.features },
      { cacheKeepWarm: null, context: config.context, features: { codexIdleCompaction: false } });
    config = { features: { codexIdleCompaction: false }, context: config.context };
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(codexIdleSettingsChanged).toHaveBeenLastCalledWith(false, 15 * 60_000);

    listener?.({ cacheKeepWarm: null, context: config.context, features: config.features, budgets: { exceeded: false } },
      { cacheKeepWarm: null, context: config.context, features: config.features, budgets: { exceeded: true } });
    budgetAllowsCompaction = false;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(codexIdleSettingsChanged).toHaveBeenLastCalledWith(false, 15 * 60_000);
    unsubscribe();
  });
});
