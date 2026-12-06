import { describe, expect, it, vi } from "vitest";

import type { ModelSelection } from "../shared/wire.ts";
import type { ProviderInstance } from "./contracts.ts";
import type { BotRecord, Store, StoreChange } from "./store.ts";
import { watchSelectedModelVariants } from "./model-variant-discovery.ts";

function botRecord(modelSelection: ModelSelection): BotRecord {
  return {
    id: "bot",
    name: "Bot",
    threadId: "thread",
    modelSelection,
    tasks: [],
    createdAt: 0,
    updatedAt: 0,
  } as unknown as BotRecord;
}

describe("watchSelectedModelVariants", () => {
  function fixture(variants?: Array<{ id: string; label: string }>) {
    const bot = botRecord({ instanceId: "devin", model: "before" });
    let listener: ((change: StoreChange) => void) | undefined;
    const store = {
      bots: [bot],
      bot: (id: string) => id === bot.id ? bot : undefined,
      onChange: (next: (change: StoreChange) => void) => { listener = next; return () => {}; },
    } as unknown as Store;
    const discover = vi.fn(async () => true);
    const instance = {
      models: { default: "before", options: [
        { id: "before", label: "Before" },
        { id: "after", label: "After", ...(variants ? { variants } : {}) },
      ] },
      discoverModelVariants: discover,
    } as unknown as ProviderInstance;
    const publish = vi.fn();
    const stop = watchSelectedModelVariants({ store, registry: { get: () => instance }, publish });
    return { bot, listener: listener!, publish, instance, discover, stop };
  }

  it("starts targeted discovery after a selection change and publishes a confirmed catalog merge", async () => {
    const test = fixture();
    expect(test.discover).not.toHaveBeenCalled();
    test.bot.modelSelection = { instanceId: "devin", model: "after" };
    test.listener({ type: "bot", botId: "bot" });
    await vi.waitFor(() => expect(test.publish).toHaveBeenCalledOnce());
    expect(test.discover).toHaveBeenCalledExactlyOnceWith("after");
    test.stop();
  });

  it("does not rediscover a model whose catalog entry already has variants", () => {
    const test = fixture([{ id: "high", label: "High" }]);
    test.bot.modelSelection = { instanceId: "devin", model: "after" };
    test.listener({ type: "bot", botId: "bot" });
    expect(test.discover).not.toHaveBeenCalled();
    expect(test.publish).not.toHaveBeenCalled();
    test.stop();
  });

  it("treats discovery failure as non-fatal and does not publish", async () => {
    const test = fixture();
    test.discover.mockImplementation(async () => false);
    test.bot.modelSelection = { instanceId: "devin", model: "after" };
    test.listener({ type: "bot", botId: "bot" });
    await vi.waitFor(() => expect(test.discover).toHaveBeenCalledExactlyOnceWith("after"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(test.publish).not.toHaveBeenCalled();
    test.stop();
  });
});
