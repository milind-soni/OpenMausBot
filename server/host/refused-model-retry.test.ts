import { describe, expect, it, vi } from "vitest";
import type { ModelSelection } from "../contracts.ts";
import type { BotRecord } from "../store.ts";
import { createRefusedModelRetry } from "./refused-model-retry.ts";

const on = (model: string, instanceId = "openai"): ModelSelection => ({ instanceId, model });
const bot = { id: "bot", modelSelection: on("own") } as BotRecord;
const PART = { openedBy: { botId: "bot", name: "Bot", threadId: "chat", burstId: "swarm", at: 1 } };

function make(chat?: ModelSelection) {
  const store = { patchMessage: vi.fn(), switchTaskModel: vi.fn() }, handoffs = { dispatching: vi.fn() };
  const owner = { generation: "now", dispatchedSelection: on("small") };
  const retry = createRefusedModelRetry({
    store, handoffs, requestOwners: { get: () => owner },
    botForThread: (_, threadId) => threadId === "chat" && chat ? { modelSelection: chat } : null,
    sessionConfigFor: (_bot, driverKind, model, effort) => (soul) => [driverKind, model, effort, soul].join("/"),
  });
  return { retry, store, handoffs, owner };
}

describe("a turn whose small model the key may not use", () => {
  it("runs on the bot's own model, or for a swarm part on the model of the chat that asked", () => {
    const { retry } = make(on("chat"));
    expect(retry.retryOn(bot, {}, "openai", { model: "small", quickModel: "Small", peerAsk: false })).toEqual(on("own"));
    expect(retry.retryOn(bot, PART, "openai", { model: "small", peerAsk: true })).toEqual(on("chat"));
  });

  it("has no other model when it isn't a part, or when the chat is on another AI or on that same model", () => {
    const part = { model: "small", peerAsk: true };
    expect(make(on("chat")).retry.retryOn(bot, {}, "openai", { model: "own", peerAsk: false })).toBeUndefined();
    expect(make(on("chat")).retry.retryOn(bot, PART, "openai", { model: "own", peerAsk: false })).toBeUndefined();
    expect(make(on("chat", "claude")).retry.retryOn(bot, PART, "openai", part)).toBeUndefined();
    expect(make(on("small")).retry.retryOn(bot, PART, "openai", part)).toBeUndefined();
    expect(make().retry.retryOn(bot, PART, "openai", part)).toBeUndefined();
  });

  it("takes the small model's name off a short message, and moves a part's thread", () => {
    const short = make();
    short.retry.runsAgain(bot, on("own"), { threadId: "thread", generation: "now", quickMessageId: "message" });
    expect(short.store.patchMessage).toHaveBeenCalledWith("thread", "message", { quickModel: undefined });
    expect(short.store.switchTaskModel).not.toHaveBeenCalled();
    const part = make();
    part.retry.runsAgain(bot, on("chat"), { threadId: "thread", generation: "now" });
    expect(part.store.switchTaskModel).toHaveBeenCalledWith("bot", "thread", on("chat"), false, false);
    expect(part.owner.dispatchedSelection).toEqual(on("chat"));
    expect(part.store.patchMessage).not.toHaveBeenCalled();
    expect(part.handoffs.dispatching).not.toHaveBeenCalled();
    const later = make();
    later.retry.runsAgain(bot, on("chat"), { threadId: "thread", generation: "before" });
    expect(later.owner.dispatchedSelection).toEqual(on("small"));
  });

  it("records a Codex session under the model that answers", () => {
    const { retry, handoffs } = make();
    retry.runsAgain(bot, { ...on("own"), effort: "high" }, { threadId: "thread", generation: "now", quickMessageId: "message", codexSoul: { soul: "soul" } });
    expect(handoffs.dispatching).toHaveBeenCalledWith("thread", "now", { model: "own", effort: "high", config: "codex/own/high/soul" });
  });
});
