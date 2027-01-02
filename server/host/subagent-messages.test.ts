import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection, RuntimeEvent } from "../contracts.ts";
import { Store } from "../store.ts";
import { isTurnEventQuarantined, PendingTurnCancellations, RetiredTurnRegistry } from "../turn-dispatch-guard.ts";
import { createSubagentMessages } from "./subagent-messages.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
let serial = 0;
const event = (threadId: string, turnId: string, seconds: number, fields: Record<string, unknown>): RuntimeEvent => ({
  eventId: `e${++serial}`, provider: "claudeAgent", providerInstanceId: "claude", threadId, turnId, createdAt: at(seconds), ...fields,
} as RuntimeEvent);

describe("subagent messages", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("advances the revision for merged results and replacements at the entry cap", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Parent" });
    const messages = createSubagentMessages(store);
    const send = (time: number, fields: Record<string, unknown>) => messages.onEvent(event(bot.threadId, "turn", time, { agentId: "child", ...fields }));
    const record = () => store.messagesFor(bot.threadId).find(m => m.kind === "subagent")!.subagent!;
    send(1, { type: "subagent.started", parentItemId: "child", description: "Inspect" });
    send(2, { type: "subagent.updated", entries: [{ kind: "tool", name: "Bash", itemId: "tool" }] });
    const initial = record().entryRevision;
    send(3, { type: "subagent.updated", entries: [{ kind: "tool", itemId: "tool", ok: true }] });
    expect(record().entries).toHaveLength(1);
    expect(record().entryRevision).not.toBe(initial);
    send(4, { type: "subagent.updated", entries: Array.from({ length: 499 }, (_, i) => ({ kind: "text", text: String(i) })) });
    expect(record().entries).toHaveLength(500);
    const capped = record().entryRevision;
    send(5, { type: "subagent.updated", entries: [{ kind: "text", text: "newest" }] });
    expect(record().entries).toHaveLength(500);
    expect(record().entries.at(-1)).toMatchObject({ text: "newest" });
    expect(record().entryRevision).not.toBe(capped);
  });

  it("persists parallel children with parent links, redacted records and no child threads", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Parent" });
    const taskCount = bot.tasks?.length ?? 0;
    const turnId = "turn-1";
    store.appendMessage(bot.threadId, { role: "bot", kind: "activity", turnId, tool: { name: "Agent", itemId: "task-explore" } });
    const messages = createSubagentMessages(store);
    const secret = "sk-ant-abcdefghijklmnop";

    messages.onEvent(event(bot.threadId, turnId, 1, { type: "subagent.started", agentId: "task-explore", parentItemId: "task-explore", description: "Inspect", subagentType: "Explore", prompt: `Find ${secret}` }));
    messages.onEvent(event(bot.threadId, turnId, 2, { type: "subagent.started", agentId: "task-plan", parentItemId: "task-plan", description: "Plan", subagentType: "Plan" }));
    messages.onEvent(event(bot.threadId, turnId, 3, { type: "subagent.updated", agentId: "task-explore", model: "haiku", entries: [
      { kind: "text", text: "child text" },
      { kind: "tool", itemId: "child-bash", name: "Bash", input: secret },
    ], usage: { input: 12, output: 5, cachedInput: 2 } }));
    messages.onEvent(event(bot.threadId, turnId, 4, { type: "subagent.updated", agentId: "task-plan", entries: [{ kind: "text", text: "plan text" }] }));
    messages.onEvent(event(bot.threadId, turnId, 5, { type: "subagent.updated", agentId: "task-explore", entries: [{ kind: "tool", itemId: "child-bash", ok: true, output: secret }] }));
    messages.onEvent(event(bot.threadId, turnId, 6, { type: "subagent.completed", agentId: "task-plan", status: "failed", output: "plan failed" }));
    messages.onEvent(event(bot.threadId, turnId, 7, { type: "subagent.completed", agentId: "task-explore", status: "done", output: "final report" }));

    const reopened = new Store(selection);
    const records = reopened.messagesFor(bot.threadId).filter((message) => message.kind === "subagent");
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      turnId, subagent: {
        agentId: "task-explore", parentItemId: "task-explore", status: "done", model: "haiku", output: "final report",
        usage: { input: 12, output: 5, cachedInput: 2 }, entries: [
          { kind: "text", text: "child text" },
          { kind: "tool", itemId: "child-bash", name: "Bash", ok: true },
        ],
      },
    });
    expect(records[1]).toMatchObject({ subagent: { agentId: "task-plan", parentItemId: "task-plan", status: "failed", output: "plan failed" } });
    expect(reopened.bot(bot.id)?.tasks).toHaveLength(taskCount);
    expect(JSON.stringify(records)).not.toContain(secret);
    expect(reopened.messagesFor(bot.threadId).filter((message) => message.kind === "activity")).toHaveLength(1);
  });

  it("fails unfinished children at turn end and repairs a persisted running record on reopen", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Parent" });
    const turnId = "turn-open";
    const messages = createSubagentMessages(store);
    messages.onEvent(event(bot.threadId, turnId, 1, { type: "subagent.started", agentId: "task-open", parentItemId: "task-open", description: "Open" }));
    messages.onEvent(event(bot.threadId, turnId, 2, { type: "turn.completed", ok: true }));
    expect(store.messagesFor(bot.threadId).find((message) => message.kind === "subagent")?.subagent?.status).toBe("failed");

    messages.onEvent(event(bot.threadId, "turn-restart", 3, { type: "subagent.started", agentId: "task-restart", parentItemId: "task-restart", description: "Restart" }));
    expect(store.messagesFor(bot.threadId).findLast((message) => message.kind === "subagent")?.subagent?.status).toBe("running");
    const reopened = new Store(selection);
    createSubagentMessages(reopened).repairInterrupted();
    expect(reopened.messagesFor(bot.threadId).findLast((message) => message.kind === "subagent")?.subagent).toMatchObject({ status: "failed", completedAt: expect.any(Number) });
    expect(new Store(selection).messagesFor(bot.threadId).findLast((message) => message.kind === "subagent")?.subagent?.status).toBe("failed");
  });

  it("drops subagent events for a retired or a pending-cancelled turn", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Parent" });
    const pending = new PendingTurnCancellations();
    const retired = new RetiredTurnRegistry();
    const messages = createSubagentMessages(store, { ignore: (event) => isTurnEventQuarantined(pending, retired, event) });
    const children = () => store.messagesFor(bot.threadId).filter((message) => message.kind === "subagent");

    retired.retire("turn-stopped");
    messages.onEvent(event(bot.threadId, "turn-stopped", 1, { type: "subagent.started", agentId: "old", parentItemId: "old", description: "Stopped" }));
    messages.onEvent(event(bot.threadId, "turn-stopped", 2, { type: "subagent.updated", agentId: "old", entries: [{ kind: "text", text: "late" }] }));
    messages.onEvent(event(bot.threadId, "turn-stopped", 3, { type: "subagent.completed", agentId: "old", status: "done", output: "late" }));
    expect(children()).toHaveLength(0);

    pending.mark(bot.threadId, "direct-a");
    messages.onEvent(event(bot.threadId, "turn-cancelled", 4, { type: "subagent.started", agentId: "cancelled", parentItemId: "cancelled", description: "Cancelled" }));
    messages.onEvent(event(bot.threadId, "turn-cancelled", 5, { type: "subagent.updated", agentId: "cancelled", entries: [{ kind: "text", text: "late" }] }));
    messages.onEvent(event(bot.threadId, "turn-cancelled", 6, { type: "subagent.completed", agentId: "cancelled", status: "done", output: "late" }));
    expect(children()).toHaveLength(0);
    expect(retired.has("turn-cancelled")).toBe(true);
    pending.clear(bot.threadId, "direct-a");

    messages.onEvent(event(bot.threadId, "turn-new", 7, { type: "subagent.started", agentId: "new", parentItemId: "new", description: "New" }));
    expect(children()).toHaveLength(1);
  });

  it("settles a running child when its retired turn ends, and keeps streamed text until the complete frame", () => {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Parent" });
    const retired = new RetiredTurnRegistry();
    const messages = createSubagentMessages(store, {
      ignore: (event) => isTurnEventQuarantined(new PendingTurnCancellations(), retired, event),
      requestMessageId: () => "request-1",
    });
    messages.onEvent(event(bot.threadId, "turn-running", 1, { type: "subagent.started", agentId: "live", parentItemId: "live", description: "Live" }));
    messages.onEvent(event(bot.threadId, "turn-running", 2, { type: "subagent.updated", agentId: "live", liveText: "partial" }));
    const row = () => store.messagesFor(bot.threadId).find((message) => message.kind === "subagent")!;
    expect(row()).toMatchObject({ requestMessageId: "request-1", subagent: { liveText: "partial", status: "running" } });

    messages.onEvent(event(bot.threadId, "turn-running", 3, { type: "subagent.updated", agentId: "live", entries: [{ kind: "text", text: "complete" }], liveText: "" }));
    expect(row().subagent).toMatchObject({ entries: [{ kind: "text", text: "complete" }], liveText: undefined });

    retired.retire("turn-running");
    messages.onEvent(event(bot.threadId, "turn-running", 4, { type: "turn.completed", ok: true }));
    expect(row().subagent?.status).toBe("failed");
  });
});
