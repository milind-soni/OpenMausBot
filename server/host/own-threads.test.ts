import { describe, expect, it } from "vitest";

import type { ModelSelection } from "../../shared/wire.ts";
import type { BotRecord } from "../store.ts";
import type { MenuEngine } from "../routes/internal-models.ts";
import { createOwnThreads } from "./own-threads.ts";

const engine = (instanceId: string, driverKind: string, models: string[]): MenuEngine => ({
  instanceId, driverKind, displayName: instanceId, models: { default: models[0]!, options: models.map((id) => ({ id, label: id })) }, adapter: { capabilities: {} },
});
const bot = { id: "kiwi", name: "Kiwi", modelSelection: { instanceId: "claude", model: "sonnet" } } as BotRecord;
const TIER = "Codex (gpt) isn't available to your role at Acme. Ask an admin, or choose another model for this bot.";

function own(tier?: (threadId: string, selection: ModelSelection) => string | null) {
  return createOwnThreads({
    store: { bot: () => bot, taskByThread: () => undefined, projectBotForTask: () => bot } as never,
    registry: { instances: () => [engine("claude", "claudeAgent", ["sonnet", "haiku"]), engine("codex", "codex", ["gpt"])], cliTarget: () => null },
    node: () => undefined, current: () => undefined, proposalRefusal: () => null, givesWay: () => null, modelName: (one) => one.model,
    hint: () => ({ why: "", connect: "" }), sourceLevel: () => "ask", mayRaise: () => true, bridged: () => false,
    ...(tier ? { tier } : {}),
  });
}

describe("a Team Cloud member's tier where workers pick their own models", () => {
  const memberTier = (threadId: string, selection: ModelSelection) => threadId === "member-chat" && selection.instanceId === "codex" ? TIER : null;

  it("refuses the tier's forbidden model for a worker opened from that conversation", () => {
    const threads = own(memberTier);
    expect(threads.refusal({ instanceId: "codex", model: "gpt" }, bot, "member-chat")).toBe(TIER);
    expect(threads.refusal({ instanceId: "claude", model: "haiku" }, bot, "member-chat")).toBeNull();
    expect(threads.refusal({ instanceId: "codex", model: "gpt" }, bot, "owner-chat")).toBeNull();
  });

  it("offers list_models only what the tier allows, and names why the rest is unusable", () => {
    const menu = JSON.stringify(own(memberTier).menu("kiwi", "member-chat", undefined));
    expect(menu).toContain(TIER);
    expect(menu).toContain("haiku");
    expect(JSON.stringify(own().menu("kiwi", "member-chat", undefined))).not.toContain(TIER);
  });
});
