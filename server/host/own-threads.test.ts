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

describe("a coordinate_bots call to one of the bot's own workers", () => {
  const helper = { id: "3c544236-9926-4570-9968-94e5e1749840", name: "Helper" } as BotRecord;
  const worker = "2a8b9544-5370-407a-b3be-e31227b90e8b", coordinator = "411883ba-a130-4ec3-bc79-859dd42b39f7";
  const nodes: Record<string, { botId: string; threadId: string; parentId?: string }> = { "cad928dc-d786-40d2-99c8-567ee0e728aa": { botId: helper.id, threadId: worker, parentId: "ad738363" }, ad738363: { botId: helper.id, threadId: coordinator } };
  const threads = createOwnThreads({
    store: { bot: (id: string) => (id === helper.id ? helper : undefined), taskByThread: (_: string, threadId: string) => (threadId === worker ? { openedBy: { botId: helper.id, threadId: coordinator } } : undefined), projectBotForTask: () => helper } as never,
    registry: { instances: () => [], cliTarget: () => null },
    node: (id) => nodes[id], current: () => undefined, proposalRefusal: () => null, givesWay: () => null, modelName: (one) => one.model,
    hint: () => ({ why: "", connect: "" }), sourceLevel: () => "ask", mayRaise: () => true, bridged: () => false,
  });
  const answers = "cad928dc-d786-40d2-99c8-567ee0e728aa";

  it("reaches it however a model names the bot: its worker thread's id, its name, its id or an id prefix", () => {
    expect(threads.toOwn({ botIds: [worker], answers, thread: worker }, helper.id, coordinator)).toBe(true);
    expect(threads.toOwn({ botIds: ["Helper"], answers, thread: worker }, helper.id, coordinator)).toBe(true);
    expect(threads.toOwn({ botIds: ["@helper"], answers, thread: "standing" }, helper.id, coordinator)).toBe(true);
    expect(threads.toOwn({ botIds: [helper.id], answers, thread: "standing" }, helper.id, coordinator)).toBe(true);
    expect(threads.toOwn({ botIds: ["3c544236"], thread: worker }, helper.id, coordinator)).toBe(true);
  });

  it("does not reach another bot, a thread it did not open, or a question none of its threads waits on", () => {
    expect(threads.toOwn({ botIds: ["Books"], answers, thread: worker }, helper.id, coordinator)).toBe(false);
    expect(threads.toOwn({ botIds: ["Helper", "Books"], answers, thread: worker }, helper.id, coordinator)).toBe(false);
    expect(threads.toOwn({ botIds: [worker], thread: worker }, helper.id, "elsewhere")).toBe(false);
    expect(threads.toOwn({ botIds: ["Helper"], answers: "ad738363", thread: "standing" }, helper.id, coordinator)).toBe(false);
    expect(threads.toOwn({ botIds: ["3c54"], answers, thread: "standing" }, helper.id, coordinator)).toBe(false);
  });

  it("does not let another coordinator of the bot answer this coordinator's worker", () => {
    expect(threads.toOwn({ botIds: ["Helper"], answers, thread: "standing" }, helper.id, "another-coordinator")).toBe(false);
    expect(threads.toOwn({ botIds: [helper.id], answers, thread: worker }, helper.id, "another-coordinator")).toBe(false);
  });
});
