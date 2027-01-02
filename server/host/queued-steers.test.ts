import { afterEach, expect, it, vi } from "vitest";

import type { Message } from "../store.ts";
import { cancelSteeredMessage, holdSteeredQueue, queuedSteerSnapshot, queueSteeredMessage, settleHeldSteeredQueue } from "../steer-queue.ts";
import type { PersonWait } from "./person-first.ts";
import { createQueuedSteers } from "./queued-steers.ts";

const B = "bot-queued-steers", T = "thread-queued-steers";
const queued: string[] = [];
const queue = (text: string, options: Parameters<typeof queueSteeredMessage>[3] = {}) => {
  const { id } = queueSteeredMessage(B, T, text, options);
  queued.push(id);
  return id;
};
afterEach(() => { for (const id of queued.splice(0)) cancelSteeredMessage(B, id); for (const row of queuedSteerSnapshot(() => true)[T] ?? []) cancelSteeredMessage(B, row.queueId); });

function harness() {
  const waits: PersonWait[] = [];
  const state = { request: { stopped: false } as { stopped?: boolean }, busy: true };
  const requeueUnread = vi.fn();
  const steers = createQueuedSteers({
    personFirst: { wait: (_threadId, wait) => void waits.push(wait), requeueUnread },
    request: () => state.request, turn: () => "turn-1", busy: () => state.busy,
    runOwners: { arrival: () => "as-today", askerFirst: () => undefined },
  });
  const row = (id: string) => ({ id, role: "user", kind: "text", at: Date.now(), text: "row" }) as Message;
  /** Steers what waits, except commands, as the route does. */
  const steer = (confirmed = true) => {
    const took = steers.beforeSteer(B, T);
    const held = holdSteeredQueue(B, T, queued[0]!, (item) => item.text.startsWith("/"))!;
    settleHeldSteeredQueue(held);
    took(held.items, held.items.map((item) => row(`row-${item.text}`)), confirmed);
  };
  return { waits, state, steers, requeueUnread, steer };
}

it("queues a steered message again in its place, with what was stopped after its words", () => {
  const h = harness();
  queue("use euros", { prompt: "[From Ada]\nuse euros" });
  queue("/swarm two shops");
  h.steer();
  expect(h.waits).toHaveLength(1);
  h.waits[0]!.requeue!("[note]");
  const held = holdSteeredQueue(B, T, queued[1]!)!;
  expect(held.items.map((item) => [item.text, item.prompt, item.rowId])).toEqual([
    ["use euros", "[From Ada]\nuse euros\n\n[note]", "row-use euros"], ["/swarm two shops", "/swarm two shops", undefined]]);
});

it("keeps the original request when a confirmed but unread change goes back into the queue", () => {
  const h = harness();
  queue("change", { modification: true, originalRequestId: "request" });
  const id = queue("/swarm two shops");
  h.steer();
  h.waits[0]!.requeue!("");
  const held = holdSteeredQueue(B, T, id)!;
  expect(held.items[0]).toMatchObject({ modification: true, originalRequestId: "request" });
  settleHeldSteeredQueue(held);
});

it("waits only for the person's own lines, and never replays one the engine may have read", () => {
  const h = harness();
  queue("mine");
  queue("a bot's", { unattended: true });
  queue("a teammate's", { peerAsk: { botId: "other", name: "Other" } });
  h.steer(false);
  expect(h.waits).toHaveLength(1);
  expect(h.waits[0]!.requeue).toBeUndefined();
});

it("lets go once the request it joined is stopped, replaced or over", () => {
  const h = harness();
  const current = h.steers.runGuard(B, T)(undefined, true);
  expect(current()).toBe(true);
  h.state.busy = false;
  expect(current()).toBe(false);
  h.state.busy = true;
  h.state.request = { stopped: false };
  expect(current()).toBe(false);
});

it("queues unread messages again for Stop and send only where messages wait", () => {
  const h = harness();
  h.steers.beforeStopAndSend(B, T);
  expect(h.requeueUnread).not.toHaveBeenCalled();
  queue("/swarm two shops");
  h.steers.beforeStopAndSend(B, T);
  expect(h.requeueUnread).toHaveBeenCalledExactlyOnceWith(T);
});
