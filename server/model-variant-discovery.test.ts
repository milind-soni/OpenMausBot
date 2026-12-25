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
  function fixture(variants?: Array<{ id: string; label: string }>, beforeVariants: Array<{ id: string; label: string }> | null = [{ id: "low", label: "Low" }]) {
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
        { id: "before", label: "Before", ...(beforeVariants ? { variants: beforeVariants } : {}) },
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


  it("discovers an existing startup selection whose catalog entry has no variants yet", async () => {
    const test = fixture(undefined, null);
    await vi.waitFor(() => expect(test.discover).toHaveBeenCalledExactlyOnceWith("before"));
    await vi.waitFor(() => expect(test.publish).toHaveBeenCalledOnce());
    test.stop();
  });

  it("does not discover an existing startup selection whose catalog entry already has variants", async () => {
    const test = fixture();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(test.discover).not.toHaveBeenCalled();
    expect(test.publish).not.toHaveBeenCalled();
    test.stop();
  });

  it("does not rediscover a startup selection on later scans once its variants merged", async () => {
    const test = fixture(undefined, null);
    await vi.waitFor(() => expect(test.discover).toHaveBeenCalledExactlyOnceWith("before"));
    test.listener({ type: "bot", botId: "bot" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(test.discover).toHaveBeenCalledTimes(1);
    test.stop();
  });

  it("discovers a startup selection once a later catalog starts advertising its model", async () => {
    const test = fixture();
    test.bot.modelSelection = { instanceId: "devin", model: "missing" };
    test.listener({ type: "bot", botId: "bot" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(test.discover).not.toHaveBeenCalled();

    const instance = test.instance as unknown as { models: { options: Array<{ id: string; label: string }> } };
    instance.models.options.push({ id: "missing", label: "Missing" });
    test.listener({ type: "bot", botId: "bot" });
    await vi.waitFor(() => expect(test.discover).toHaveBeenCalledExactlyOnceWith("missing"));
    test.stop();
  });

  it("starts discovery for a selection key first seen after startup", async () => {
    const test = fixture();
    test.bot.tasks = [{ threadId: "new-thread", modelSelection: { instanceId: "devin", model: "after" } }] as BotRecord["tasks"];
    test.listener({ type: "bot", botId: "bot" });
    await vi.waitFor(() => expect(test.discover).toHaveBeenCalledExactlyOnceWith("after"));
    test.stop();
  });

  it("retries a temporary failure prudently and publishes when a later attempt merges", async () => {
    const test = fixture();
    test.stop();
    const stopped = watchSelectedModelVariants({ store: { bots: [test.bot], bot: (id: string) => id === test.bot.id ? test.bot : undefined, onChange: (next: (change: StoreChange) => void) => { test.listener = next; return () => {}; } } as unknown as Store, registry: { get: () => test.instance }, publish: test.publish, retryDelaysMs: [0] });
    test.discover.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    test.bot.modelSelection = { instanceId: "devin", model: "after" };
    test.listener({ type: "bot", botId: "bot" });
    await vi.waitFor(() => expect(test.publish).toHaveBeenCalledOnce());
    expect(test.discover).toHaveBeenCalledTimes(2);
    stopped();
  });

  it("stops retrying after the configured attempts instead of looping", async () => {
    const test = fixture();
    test.stop();
    const stopped = watchSelectedModelVariants({ store: { bots: [test.bot], bot: (id: string) => id === test.bot.id ? test.bot : undefined, onChange: (next: (change: StoreChange) => void) => { test.listener = next; return () => {}; } } as unknown as Store, registry: { get: () => test.instance }, publish: test.publish, retryDelaysMs: [0, 0] });
    test.discover.mockResolvedValue(false);
    test.bot.modelSelection = { instanceId: "devin", model: "after" };
    test.listener({ type: "bot", botId: "bot" });
    await vi.waitFor(() => expect(test.discover).toHaveBeenCalledTimes(3));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(test.discover).toHaveBeenCalledTimes(3);
    expect(test.publish).not.toHaveBeenCalled();
    stopped();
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
