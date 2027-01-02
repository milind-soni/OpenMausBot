import { existsSync, readFileSync, rmSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { isOutboundTool } from "../../shared/outbound.ts";
import { asksAPerson, autoVerdict } from "../auto-approve.ts";
import { EVENTS_DIR, ensureDirs } from "../config.ts";
import { partialProviderFailure, type PartialProviderFailure } from "../drivers/partial-provider-failure.ts";
import { parseGroupGoalDecision } from "../group-goal-run.ts";
import { providerRequestTool } from "../provider-tool-allow.ts";
import { addHeldSecretScrubber, addHeldWordScrubber, HELD_SECRET_MASK, mask } from "../redact.ts";
import { outwardChoice } from "../runtime/questions.ts";
import { runtimeRequestCardFields } from "../request-card.ts";
import type { RuntimeEvent } from "../contracts.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { EventBus, eventLogLimits } from "./bus.ts";
import { nativeAssistantText, requestForPolicy, requestWithNativeCommand, safeGoalReply } from "./event-redaction.ts";
import { publicReplyEvent } from "./public-reply.ts";

const QUEUE_LIMIT = 4096;

const testEvent = (over: Partial<RuntimeEvent> = {}): RuntimeEvent =>
  ({
    eventId: "ev-1",
    provider: "fake",
    threadId: "thread-1",
    createdAt: new Date().toISOString(),
    type: "turn.started",
    ...over,
  }) as RuntimeEvent;

const chunk = (eventId: string, threadId = "thread-1") =>
  testEvent({ type: "content.delta", eventId, threadId, itemId: eventId, streamKind: "assistant_text", delta: "text" });

async function spyOnLogSync() {
  const sample = await open(join(EVENTS_DIR, "thread-1.ndjson"), "a");
  const prototype = Object.getPrototypeOf(sample) as FileHandle;
  await sample.close();
  return vi.spyOn(prototype, "sync");
}

async function liveInstance() {
  const fake = makeFakeDriver();
  await fake.driver.create({
    instanceId: "inst-1",
    displayName: undefined,
    environment: {},
    enabled: true,
    config: {},
  });
  return fake.created.get("inst-1")!;
}

describe("EventBus", () => {
  beforeEach(() => {
    rmSync(EVENTS_DIR, { recursive: true, force: true });
    ensureDirs();
  });

  it("stamps events from an attached adapter with the instanceId", async () => {
    const { instance, emit } = await liveInstance();
    const bus = new EventBus();
    bus.attach([instance]);
    const seen: RuntimeEvent[] = [];
    bus.subscribe((e) => seen.push(e));

    emit(testEvent());
    expect(seen).toHaveLength(1);
    expect(seen[0].providerInstanceId).toBe("inst-1");
    await bus.flush();
  });

  it("drops events claiming a different driver kind (cross-driver invariant)", async () => {
    const { instance, emit } = await liveInstance();
    const bus = new EventBus();
    bus.attach([instance]);
    const seen: RuntimeEvent[] = [];
    bus.subscribe((e) => seen.push(e));

    emit(testEvent({ provider: "impostor" }));
    expect(seen).toHaveLength(0);
  });

  it("says a conversation's log is quiet only when nothing of it is queued or being written", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const bus = new EventBus(async () => { await held; });
    expect(bus.logQuiet("busy-log")).toBe(true);
    bus.publish(testEvent({ threadId: "busy-log" }));
    expect(bus.logQuiet("busy-log")).toBe(false);
    await Promise.resolve();
    expect(bus.logQuiet("busy-log")).toBe(false);
    release();
    await bus.flush();
    expect(bus.logQuiet("busy-log")).toBe(true);
  });

  it("tees every published event to the per-thread NDJSON log", async () => {
    const bus = new EventBus();
    bus.publish(testEvent({ threadId: "log-me" }));
    await bus.flush();

    const logged = readFileSync(join(EVENTS_DIR, "log-me.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(logged).toHaveLength(1);
    expect(logged[0].type).toBe("turn.started");
  });

  it("redacts credential-shaped content before writing the NDJSON log", async () => {
    const key = `sk-ant-api03-${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
    const bus = new EventBus();
    bus.publish(testEvent({
      threadId: "redacted-log",
      type: "runtime.error",
      message: `provider returned ${key}`,
    }));
    await bus.flush();

    const logged = readFileSync(join(EVENTS_DIR, "redacted-log.ndjson"), "utf8");
    expect(logged).not.toContain(key);
    expect(logged).toContain("«redacted");
  });

  it("scrubs each event once on its way to the log", async () => {
    const bus = new EventBus();
    const scrubbed: string[] = [];
    const remove = addHeldSecretScrubber((text) => {
      scrubbed.push(text);
      return text.replaceAll("hunter2-held-value", "••••••");
    });
    try {
      bus.publish(testEvent({ type: "runtime.error", message: "login failed with hunter2-held-value" } as Partial<RuntimeEvent>));
      await bus.flush();
    } finally {
      remove();
    }
    expect(scrubbed.filter((text) => text.includes("login failed"))).toHaveLength(1);
    const log = readFileSync(join(EVENTS_DIR, "thread-1.ndjson"), "utf8");
    expect(log).toContain("login failed with ••••••");
    expect(log).not.toContain("hunter2-held-value");
  });

  it("scrubs merged text, tool events and requests before the log, listeners and public feed", async () => {
    const secret = "sk-" + "x".repeat(24);
    const safe = mask(secret);
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    const sent: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    bus.subscribe((event) => sent.push(publicReplyEvent(event)));
    for (const streamKind of ["assistant_text", "reasoning_text"] as const) {
      for (const delta of [secret.slice(0, 9), secret.slice(9)]) bus.publish(testEvent({ type: "content.delta", streamKind, delta }));
    }
    for (const type of ["item.started", "item.updated"] as const) {
      bus.publish(testEvent({ type, itemType: "tool", title: secret, input: secret, summary: secret }));
    }
    bus.publish(testEvent({ type: "item.completed", itemType: "tool", ok: false, output: secret }));
    bus.publish(testEvent({ type: "item.completed", itemType: "assistant_text", text: secret }));
    bus.publish(testEvent({ type: "subagent.updated", agentId: "child", entries: [{ kind: "text", text: secret }], liveText: secret }));
    const request = testEvent({
      type: "request.opened", requestType: "permission", tool: "shell", summary: secret,
      command: { command: `echo ${secret}`, cwd: "/work" }, commandLine: `echo ${secret}`, reads: [`/work/${secret}`],
      raw: { source: "fake", payload: { password: "unshaped", note: secret } },
    });
    bus.publish(request);
    await bus.flush();

    const logged = readFileSync(join(EVENTS_DIR, "thread-1.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(logged).toEqual(seen);
    for (const events of [seen, sent]) {
      expect(events).toMatchObject([
        { type: "content.delta", streamKind: "assistant_text", delta: safe },
        { type: "content.delta", streamKind: "reasoning_text", delta: safe },
        { type: "item.started", title: safe, input: safe, summary: safe },
        { type: "item.updated", title: safe, input: safe, summary: safe },
        { type: "item.completed", output: safe },
        { type: "item.completed", text: safe },
        { type: "subagent.updated", entries: [{ kind: "text", text: safe }], liveText: safe },
        { type: "request.opened", summary: safe },
      ]);
      expect(JSON.stringify(events)).not.toContain(secret);
      expect(JSON.stringify(events)).not.toContain("unshaped");
    }
    const opened = seen.at(-1)!;
    if (opened.type !== "request.opened") throw new Error("Missing request");
    expect(requestForPolicy(opened)).toMatchObject({
      summary: secret, command: { command: `echo ${secret}`, cwd: "/work" }, commandLine: `echo ${secret}`, reads: [`/work/${secret}`],
    });
    expect(requestWithNativeCommand(opened)).toMatchObject({ summary: safe, commandLine: `echo ${secret}` });
    for (const field of ["command", "commandLine", "reads", "raw"]) expect(sent.at(-1)).not.toHaveProperty(field);
    expect(request).toMatchObject({ summary: secret, commandLine: `echo ${secret}` });
  });

  it.each(["send_email", "ask_user"])("uses the native %s for policy and the masked summary for cards and feeds", async name => {
    onTestFinished(addHeldWordScrubber(text => text.replaceAll(name, HELD_SECRET_MASK)));
    const bus = new EventBus();
    const opened: Extract<RuntimeEvent, { type: "request.opened" }>[] = [];
    bus.subscribe(event => { if (event.type === "request.opened") opened.push(event); });
    const summary = `Run mcp_mail_${name}`;
    for (const tool of ["other", `mcp__mail__${name}`]) {
      bus.publish(testEvent({ type: "request.opened", requestType: "permission", summary, tool, allowSession: true }));
    }
    await bus.flush();
    expect(opened).toHaveLength(2);
    for (const event of opened) {
      const policy = requestForPolicy(event);
      expect(policy.summary).toBe(summary);
      expect(policy.tool).toBe(event.tool);
      expect(providerRequestTool(policy.tool, policy.summary, { mail: null })).toMatchObject({ server: "mail", tool: name });
      const ask = asksAPerson(policy.tool, policy.summary);
      expect(ask).toBe(name === "ask_user");
      expect(isOutboundTool(policy.tool, policy.summary)).toBe(name === "send_email");
      expect(autoVerdict(ask ? "full" : "auto", policy.tool, { summary: policy.summary, toolAllowed: true })).toEqual({
        approve: null, source: ask ? "no-grant" : "outbound-guard",
      });
      const masked = `Run mcp_mail_${HELD_SECRET_MASK}`;
      const card = runtimeRequestCardFields(event, { permission: true, guestDriven: false, asksAPerson: ask });
      expect(card.subtitle).toBe(masked);
      if (ask) expect(card.allowSession).toBeUndefined();
      expect(publicReplyEvent(event)).toMatchObject({ summary: masked });
      expect(requestForPolicy({ ...event }).summary).toBe(masked);
    }
    expect(readFileSync(join(EVENTS_DIR, "thread-1.ndjson"), "utf8")).not.toContain(summary);
  });

  it("keeps control fields exact under word masks while scrubbing credentials and free-form reasons", async () => {
    onTestFinished(addHeldWordScrubber(text => text.replace(/interrupted|cap/g, HELD_SECRET_MASK)));
    const secret = "sk-" + "x".repeat(24);
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe(event => seen.push(event));
    bus.publish(testEvent({ type: "session.started", sessionId: null, model: "cap", selectedModel: "cap-2", mcpFailed: ["cap", secret] }));
    bus.publish(testEvent({ type: "session.model-variants", model: "cap", variants: { currentValue: "cap", options: [{ id: "cap", label: "cap" }] } }));
    bus.publish(testEvent({ type: "turn.wait_started", resource: "browser:cap" }));
    bus.publish(testEvent({ type: "runtime.error", message: "cap", limitModels: ["cap", secret] }));
    bus.publish(testEvent({ type: "turn.retrying", attempt: 1, delayMs: 0, reason: "cap" }));
    bus.publish(testEvent({ type: "turn.completed", ok: false, stopReason: "interrupted", escalatedModel: "cap" }));
    bus.publish(testEvent({ type: "cap.exhausted", reason: "cap", handoffPath: "/tmp/cap.json" }));
    bus.publish(testEvent({ type: "session.exited", reason: "interrupted" }));
    bus.publish(testEvent({ type: "request.opened", requestType: "permission", tool: secret, summary: "cap" }));
    await bus.flush();
    expect(seen).toMatchObject([
      { model: "cap", selectedModel: "cap-2", mcpFailed: ["cap", mask(secret)] },
      { model: "cap", variants: { currentValue: "cap", options: [{ id: "cap", label: HELD_SECRET_MASK }] } },
      { resource: "browser:cap" },
      { message: HELD_SECRET_MASK, limitModels: ["cap", mask(secret)] },
      { reason: HELD_SECRET_MASK },
      { stopReason: "interrupted", escalatedModel: "cap" },
      { reason: "cap", handoffPath: "/tmp/cap.json" },
      { reason: HELD_SECRET_MASK },
      { tool: mask(secret), summary: HELD_SECRET_MASK },
    ]);
    const request = seen.at(-1)!;
    if (request.type !== "request.opened") throw new Error("Missing request");
    expect(requestForPolicy(request).tool).toBe(secret);
  });

  it("applies the bot's masks to text without rewriting event types, identifiers or notice keys", async () => {
    const remove = addHeldWordScrubber((text, botId) => botId === "other" ? text : text.replaceAll("tool", HELD_SECRET_MASK));
    try {
      const bus = new EventBus(undefined, undefined, undefined, threadId => threadId === "tool-owner" ? "owner" : "other");
      const seen: RuntimeEvent[] = [];
      bus.subscribe((event) => seen.push(event));
      for (const threadId of ["tool-owner", "tool-other"]) {
        bus.publish(testEvent({ threadId, type: "item.completed", itemType: "tool", itemId: "tool-1", ok: true, output: "tool" }));
      }
      bus.publish(testEvent({ threadId: "tool-owner", type: "runtime.notice", message: "tool", text: { key: "chat.notice.tool", params: { name: "tool" } } }));
      await bus.flush();
      expect(seen).toMatchObject([
        { threadId: "tool-owner", itemType: "tool", itemId: "tool-1", output: HELD_SECRET_MASK },
        { threadId: "tool-other", itemType: "tool", itemId: "tool-1", output: "tool" },
        { message: HELD_SECRET_MASK, text: { key: "chat.notice.tool", params: { name: HELD_SECRET_MASK } } },
      ]);
    } finally { remove(); }
  });

  it("reports an incomplete log once while continuing live delivery", async () => {
    rmSync(EVENTS_DIR, { recursive: true, force: true });
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((e) => seen.push(e));

    bus.publish(testEvent());
    bus.publish(testEvent({ eventId: "ev-2", type: "turn.completed", ok: true }));
    expect(seen.map((event) => event.eventId)).toEqual(["ev-1", "ev-2"]);
    await bus.flush();

    expect(seen).toHaveLength(3);
    expect(seen[2]).toMatchObject({
      type: "runtime.error",
      threadId: "thread-1",
      message: expect.stringContaining("event history is incomplete"),
    });
    expect(seen.filter((event) => event.type === "runtime.error")).toHaveLength(1);
    expect(existsSync(EVENTS_DIR)).toBe(false);
  });

  it("writes the incomplete marker before the first event after logging recovers", async () => {
    let failing = true;
    const writes: string[] = [];
    const append = vi.fn((_path: string, data: string) => {
      if (failing) throw new Error("disk full");
      writes.push(data);
    });
    const bus = new EventBus(append);
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));

    bus.publish(testEvent());
    await bus.flush();
    failing = false;
    bus.publish(testEvent({ eventId: "ev-2", type: "turn.completed", ok: true }));
    await bus.flush();
    bus.publish(testEvent({ eventId: "ev-3" }));
    await bus.flush();

    const recovered = writes[0].trim().split("\n").map((line) => JSON.parse(line));
    expect(recovered.map((event) => event.type)).toEqual(["runtime.error", "turn.completed"]);
    expect(recovered[0].message).toContain("event history is incomplete");
    expect(writes[1].trim()).toContain('"eventId":"ev-3"');
    expect(seen.filter((event) => event.type === "runtime.error")).toHaveLength(1);
  });

  it("a throwing listener does not starve the others", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe(() => {
      throw new Error("bad listener");
    });
    bus.subscribe((e) => seen.push(e));

    bus.publish(testEvent());
    expect(seen).toHaveLength(1);
    await bus.flush();
  });

  it("unsubscribe and detachAll stop delivery", async () => {
    const { instance, emit } = await liveInstance();
    const bus = new EventBus();
    bus.attach([instance]);
    const seen: RuntimeEvent[] = [];
    const unsub = bus.subscribe((e) => seen.push(e));

    emit(testEvent());
    unsub();
    emit(testEvent());
    expect(seen).toHaveLength(1);

    const seenAfterDetach: RuntimeEvent[] = [];
    bus.subscribe((e) => seenAfterDetach.push(e));
    bus.detachAll();
    emit(testEvent());
    expect(seenAfterDetach).toHaveLength(0);
    await bus.flush();
  });

  it("batches adjacent lines in publish order and flushes them on a terminal event", async () => {
    const writes: string[] = [];
    const append = vi.fn((_path: string, data: string) => {
      writes.push(data);
    });
    const bus = new EventBus(append);
    bus.publish(testEvent({ eventId: "a" }));
    bus.publish(testEvent({ eventId: "b" }));
    bus.publish(testEvent({ eventId: "c", type: "turn.completed", ok: true }));
    await bus.flush();

    expect(append).toHaveBeenCalledTimes(1);
    const ids = writes[0].trim().split("\n").map((line) => JSON.parse(line).eventId as string);
    expect(ids).toEqual(["a", "b", "c"]);
  });

  it("keeps later lines behind an append that is still in flight", async () => {
    let release: (() => void) | undefined;
    const writes: string[] = [];
    const append = vi.fn((_path: string, data: string) => {
      if (!release) {
        return new Promise<void>((resolve) => {
          release = () => {
            writes.push(data);
            resolve();
          };
        });
      }
      writes.push(data);
    });
    const bus = new EventBus(append);
    bus.publish(testEvent({ eventId: "a" }));
    bus.publish(testEvent({ eventId: "b" }));
    await Promise.resolve();
    expect(append).toHaveBeenCalledTimes(1);
    bus.publish(testEvent({ eventId: "c" }));
    release?.();
    await bus.flush();

    const ids = writes.flatMap((chunk) => chunk.trim().split("\n").map((line) => JSON.parse(line).eventId as string));
    expect(ids).toEqual(["a", "b", "c"]);
  });

  it("stops queueing deltas once the log buffer is full and warns once", async () => {
    const writes: string[] = [];
    const append = vi.fn((_path: string, data: string) => {
      writes.push(data);
    });
    const bus = new EventBus(append);
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    for (let i = 0; i < QUEUE_LIMIT + 4; i++) bus.publish(chunk(`e${i}`));
    await bus.flush();

    expect(seen.filter((event) => event.type === "runtime.error")).toHaveLength(1);
    const lines = writes.flatMap((chunk) => chunk.trim().split("\n").map((line) => JSON.parse(line) as { eventId: string; type: string }));
    const kept = lines.filter((line) => /^e\d+$/.test(line.eventId)).map((line) => line.eventId);
    expect(kept).toEqual(Array.from({ length: QUEUE_LIMIT }, (_, i) => `e${i}`));
    expect(lines.some((line) => line.type === "runtime.error")).toBe(true);
    expect(kept).not.toContain(`e${QUEUE_LIMIT}`);
  });

  it.each(["count", "bytes"])("keeps every tool and turn boundary when the %s limit is reached", async (limit) => {
    const writes: string[] = [];
    const bus = new EventBus((_path, data) => { writes.push(data); }, undefined, {
      ...eventLogLimits({}), queueEvents: limit === "count" ? 1 : 4096, queueBytes: limit === "bytes" ? 1 : 32 * 1024 * 1024,
    });
    const live: RuntimeEvent[] = [];
    bus.subscribe((event) => live.push(event));
    bus.publish(testEvent({ eventId: "start" }));
    const ids = ["start"];
    for (let i = 0; i < 100; i++) {
      for (const type of ["item.started", "item.updated", "item.completed"] as const) {
        const eventId = `${type}-${i}`;
        ids.push(eventId);
        bus.publish(chunk(`delta-${eventId}`));
        bus.publish(testEvent({ type, eventId, itemType: "tool", itemId: `tool-${i}`, title: "Read" } as Partial<RuntimeEvent>));
      }
    }
    bus.publish(testEvent({ eventId: "end", type: "turn.completed", ok: true }));
    await expect(bus.flushWithin(5_000)).resolves.toBe(true);
    const rows = writes.join("").trim().split("\n").map((line) => JSON.parse(line) as RuntimeEvent);
    expect(rows.filter((row) => row.type !== "runtime.error").map((row) => row.eventId)).toEqual([...ids, "end"]);
    expect(rows.filter((row) => row.type === "runtime.error")).toHaveLength(1);
    expect(live.filter((event) => event.type === "content.delta")).toHaveLength(300);
    expect(bus.dropStats().events).toBe(300);
  });

  it("flushes pending text and an in-flight boundary without waiting for later publications", async () => {
    const writes: string[] = [];
    let release!: () => void;
    const bus = new EventBus((_path, data) => {
      writes.push(data);
      return new Promise<void>((resolve) => { release = resolve; });
    });
    bus.publish(testEvent({ type: "item.started", itemType: "tool", itemId: "tool", title: "Read" }));
    await Promise.resolve();
    bus.publish(chunk("last-text"));
    let flushed = false;
    const barrier = bus.flushDisk().then(() => { flushed = true; });
    bus.publish(testEvent({ eventId: "later" }));
    await Promise.resolve();
    expect(flushed).toBe(false);
    release();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toContain("last-text");
    expect(writes[1]).not.toContain("later");
    expect(flushed).toBe(false);
    release();
    await barrier;
    await vi.waitFor(() => expect(writes).toHaveLength(3));
    release();
    await bus.flush();
  });

  it("rejects a disk barrier when a failed append was followed by a successful batch", async () => {
    let failing = true;
    const bus = new EventBus(() => { if (failing) throw new Error("disk full"); });
    bus.publish(testEvent());
    await bus.flush();
    failing = false;
    bus.publish(testEvent({ eventId: "recovered" }));
    await expect(bus.flushDisk()).rejects.toThrow("disk full");
    await expect(bus.flushDisk()).resolves.toBeUndefined();
  });

  it("syncs retained logs on demand, shares a barrier and retries a failed sync", async () => {
    const bus = new EventBus();
    const file = join(EVENTS_DIR, "thread-1.ndjson");
    const sync = await spyOnLogSync();
    try {
      bus.publish(testEvent({ threadId: "removed" }));
      bus.publish(testEvent({ eventId: "boundary", type: "turn.completed", ok: true }));
      await bus.flush();
      expect(sync).not.toHaveBeenCalled();
      const removed = join(EVENTS_DIR, "removed.ndjson");
      rmSync(removed);
      sync.mockRejectedValueOnce(new Error("sync failed"));
      const outcomes = await Promise.allSettled([bus.flushDisk(), bus.flushDisk()]);
      expect(outcomes.map((o) => o.status)).toEqual(["rejected", "rejected"]);
      await bus.flushDisk();
      await bus.flushDisk();
      expect(sync).toHaveBeenCalledTimes(process.platform === "win32" ? 2 : 3);
      expect(existsSync(removed)).toBe(false);
      expect(readFileSync(file, "utf8")).toContain('"eventId":"boundary"');
    } finally {
      sync.mockRestore();
    }
  });

  it("keeps shutdown waiting for an explicit tool boundary sync", async () => {
    const bus = new EventBus();
    const sync = await spyOnLogSync();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    try {
      sync.mockReturnValueOnce(blocked);
      bus.publish(testEvent({ type: "item.started", eventId: "boundary", itemType: "tool", itemId: "tool", title: "Read" }));
      const barrier = bus.flushDisk();
      await vi.waitFor(() => expect(sync).toHaveBeenCalled());
      await expect(bus.flushWithin(20)).resolves.toBe(false);
      release();
      await barrier;
      await expect(bus.flushWithin(1_000)).resolves.toBe(true);
      expect(readFileSync(join(EVENTS_DIR, "thread-1.ndjson"), "utf8")).toContain('"eventId":"boundary"');
    } finally {
      release();
      sync.mockRestore();
    }
  });

  it("logs large tool results from bots working together on a healthy disk, without a gap warning", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    const output = "x".repeat(320_000);
    for (let i = 0; i < 5; i++) {
      bus.publish(testEvent({ eventId: `result-${i}`, threadId: `worker-${i}`, type: "item.completed", item: { id: `tool-${i}`, kind: "tool", output } } as Partial<RuntimeEvent>));
    }
    await bus.flush();

    expect(seen.filter((event) => event.type === "runtime.error")).toEqual([]);
    for (let i = 0; i < 5; i++) {
      expect(readFileSync(join(EVENTS_DIR, `worker-${i}.ndjson`), "utf8")).toContain(`"eventId":"result-${i}"`);
    }
  });

  it("keeps publication order in the log when a listener publishes from inside delivery", async () => {
    const writes: string[] = [];
    const bus = new EventBus((_path: string, data: string) => { writes.push(data); });
    const seen: string[] = [];
    bus.subscribe((event) => {
      seen.push(event.eventId);
      if (event.eventId === "a") bus.publish(testEvent({ eventId: "nested", type: "runtime.notice", message: "from a listener" } as Partial<RuntimeEvent>));
    });
    bus.publish(testEvent({ eventId: "a" }));
    bus.publish(testEvent({ eventId: "b" }));
    await bus.flush();

    const ids = writes.flatMap((chunk) => chunk.trim().split("\n").map((line) => JSON.parse(line).eventId as string));
    expect(ids).toEqual(["a", "nested", "b"]);
    expect(seen).toEqual(["a", "nested", "b"]);
  });

  it("never drops a turn's end when the log buffer is full, and marks the gap right before it", async () => {
    const writes: string[] = [];
    const bus = new EventBus((_path: string, data: string) => { writes.push(data); });
    for (let i = 0; i < QUEUE_LIMIT + 4; i++) bus.publish(chunk(`e${i}`));
    bus.publish(testEvent({ eventId: "done", type: "turn.completed", ok: true } as Partial<RuntimeEvent>));
    bus.publish(testEvent({ eventId: "other-done", threadId: "thread-2", type: "turn.completed", ok: true } as Partial<RuntimeEvent>));
    bus.publish(testEvent({ eventId: "error-end", threadId: "thread-3", type: "runtime.error", message: "boom", terminal: true } as Partial<RuntimeEvent>));
    await bus.flush();

    const lines = writes.flatMap((chunk) => chunk.trim().split("\n").map((line) => JSON.parse(line) as { eventId: string; threadId: string; type: string; message?: string }));
    const first = lines.filter((line) => line.threadId === "thread-1");
    expect(first.slice(0, QUEUE_LIMIT).map((line) => line.eventId)).toEqual(Array.from({ length: QUEUE_LIMIT }, (_, i) => `e${i}`));
    expect(first.slice(QUEUE_LIMIT).map((line) => line.type)).toEqual(["runtime.error", "turn.completed"]);
    expect(first.at(-1)!.eventId).toBe("done");
    expect(lines.filter((line) => line.threadId === "thread-2").map((line) => line.eventId)).toEqual(["other-done"]);
    expect(lines.filter((line) => line.threadId === "thread-3").map((line) => line.eventId)).toEqual(["error-end"]);
  });

  it("bounds the shutdown flush and says when the log did not finish", async () => {
    const stuck = new EventBus(() => new Promise<void>(() => {}));
    stuck.publish(testEvent({ eventId: "never" }));
    await expect(stuck.flushWithin(20)).resolves.toBe(false);

    const writes: string[] = [];
    const healthy = new EventBus((_path: string, data: string) => { writes.push(data); });
    healthy.publish(testEvent({ eventId: "landed" }));
    await expect(healthy.flushWithin(1_000)).resolves.toBe(true);
    expect(writes.join("")).toContain('"eventId":"landed"');
  });

  it("keeps the overflow marker before newly accepted events after the gap", async () => {
    const writes: string[] = [];
    let release!: () => void;
    const bus = new EventBus((_path, data) => {
      writes.push(data);
      if (writes.length === 1) return new Promise<void>(resolve => { release = resolve; });
    });
    for (let i = 0; i < QUEUE_LIMIT + 4; i++) bus.publish(chunk(`e${i}`));
    const drained = bus.flush();
    await Promise.resolve(); // The active batch frees room for another event.
    bus.publish(testEvent({ eventId: "after-gap" }));
    release();
    await drained;
    const lines = writes.flatMap(chunk => chunk.trim().split("\n").map(line => JSON.parse(line)));
    expect(lines.slice(0, QUEUE_LIMIT).map(event => event.eventId)).toEqual(Array.from({ length: QUEUE_LIMIT }, (_, i) => `e${i}`));
    expect(lines[QUEUE_LIMIT].type).toBe("runtime.error");
    expect(lines[QUEUE_LIMIT + 1].eventId).toBe("after-gap");
  });

  it("does not put an overflow marker before accepted events already in the active batch", async () => {
    const writes: string[] = [];
    let release!: () => void;
    const bus = new EventBus((_path, data) => {
      writes.push(data);
      if (writes.length === 1) return new Promise<void>(resolve => { release = resolve; });
    });
    bus.publish(testEvent({ threadId: "other", eventId: "blocking" }));
    bus.publish(testEvent({ eventId: "before-gap" }));
    await Promise.resolve();
    for (let i = 0; i < QUEUE_LIMIT; i++) bus.publish(testEvent({ threadId: "other", eventId: `e${i}` }));
    bus.publish(chunk("dropped"));
    bus.publish(testEvent({ eventId: "done", type: "turn.completed", ok: true }));
    release();
    await bus.flush();
    const lines = writes.flatMap(chunk => chunk.trim().split("\n").map(line => JSON.parse(line)))
      .filter(event => event.threadId === "thread-1");
    expect(lines.map(event => event.type)).toEqual(["turn.started", "runtime.error", "turn.completed"]);
    expect(lines[0].eventId).toBe("before-gap");
  });

  it("counts dropped events and names the full queue, not the disk, as the cause", async () => {
    const writes: string[] = [];
    const bus = new EventBus((_path, data) => { writes.push(data); }, undefined,
      { batchLines: 64, queueEvents: 2, queueBytes: 32 * 1024 * 1024, drainThreads: 8 });
    bus.publish(testEvent({ eventId: "kept-1" }));
    bus.publish(testEvent({ eventId: "kept-2" }));
    bus.publish(chunk("dropped-1"));
    bus.publish(chunk("dropped-2", "thread-2"));
    await bus.flush();

    const drops = bus.dropStats();
    expect(drops.events).toBe(2);
    expect(drops.bytes).toBeGreaterThan(0);
    const lines = writes.flatMap((chunk) => chunk.trim().split("\n").map((line) => JSON.parse(line) as { type: string; message?: string }));
    const warnings = lines.filter((line) => line.type === "runtime.error");
    expect(warnings).not.toHaveLength(0);
    for (const warning of warnings) {
      expect(warning.message).toContain("dropped events because the event log queue was full");
      expect(warning.message).not.toContain("could not write");
    }
  });

  it("counts a byte-bound drop and still logs a terminal event", async () => {
    const writes: string[] = [];
    const bus = new EventBus((_path, data) => { writes.push(data); }, undefined,
      { batchLines: 64, queueEvents: 4096, queueBytes: 1, drainThreads: 8 });
    bus.publish(testEvent({ eventId: "first" }));
    bus.publish(chunk("refused"));
    bus.publish(testEvent({ eventId: "done", type: "turn.completed", ok: true } as Partial<RuntimeEvent>));

    expect(bus.dropStats().events).toBe(1);
    expect(bus.dropStats().bytes).toBeGreaterThan(0);
    await bus.flush();
    const ids = writes.flatMap((chunk) => chunk.trim().split("\n").map((line) => JSON.parse(line) as { eventId: string })).map((line) => line.eventId);
    expect(ids).toContain("first");
    expect(ids).toContain("done");
    expect(ids).not.toContain("refused");
  });

  it("keeps a batch and a worker when the limits say zero", async () => {
    const writes: string[] = [];
    const bus = new EventBus((_path, data) => { writes.push(data); }, undefined,
      { batchLines: 0, queueEvents: 1, queueBytes: 1, drainThreads: 0 });
    bus.publish(testEvent({ eventId: "first" }));
    bus.publish(chunk("refused"));
    await bus.flush();
    const ids = writes.flatMap((chunk) => chunk.trim().split("\n").map((line) => JSON.parse(line) as { eventId: string })).map((line) => line.eventId);
    expect(ids).toContain("first");
    expect(ids).not.toContain("refused");
    expect(bus.dropStats().events).toBe(1);
  });

  it("scrubs the write-failure marker it stores", async () => {
    let failing = true;
    const writes: string[] = [];
    const bus = new EventBus((_path, data) => { if (failing) throw new Error("disk full"); writes.push(data); });
    const threadId = "sk-ant-abcdefghijklmnop";
    bus.publish(testEvent({ threadId }));
    await bus.flush();
    failing = false;
    bus.publish(testEvent({ threadId, eventId: "after", type: "turn.completed", ok: true } as Partial<RuntimeEvent>));
    await bus.flush();
    const lines = writes.flatMap((chunk) => chunk.trim().split("\n"));
    expect(lines.join("\n")).toContain("«redacted");
    expect(lines.join("\n")).not.toContain("abcdefghijklmnop");
  });

  it("appends different threads at the same time, and one thread's lines in order", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const appends: Array<{ file: string; data: string }> = [];
    const bus = new EventBus((path, data) => {
      appends.push({ file: path, data });
      return appends.length === 1 ? pending : undefined;
    }, undefined, { batchLines: 64, queueEvents: 4096, queueBytes: 32 * 1024 * 1024, drainThreads: 2 });
    bus.publish(testEvent({ threadId: "a", eventId: "a1" }));
    bus.publish(testEvent({ threadId: "b", eventId: "b1" }));
    bus.publish(testEvent({ threadId: "a", eventId: "a2" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(appends.map((append) => basename(append.file))).toEqual(["a.ndjson", "b.ndjson"]);
    release();
    await bus.flush();
    expect(appends[0].data.trim().split("\n").map((line) => (JSON.parse(line) as { eventId: string }).eventId)).toEqual(["a1", "a2"]);
  });

  it("reads its bounds from the environment, falling back on unusable values", () => {
    expect(eventLogLimits({
      OMB_EVENT_LOG_BATCH_LINES: "128",
      OMB_EVENT_LOG_QUEUE_EVENTS: "512",
      OMB_EVENT_LOG_QUEUE_BYTES: "1048576",
      OMB_EVENT_LOG_DRAIN_THREADS: "3",
    })).toEqual({ batchLines: 128, queueEvents: 512, queueBytes: 1024 * 1024, drainThreads: 3 });
    expect(eventLogLimits({
      OMB_EVENT_LOG_BATCH_LINES: "0",
      OMB_EVENT_LOG_QUEUE_EVENTS: "-5",
      OMB_EVENT_LOG_QUEUE_BYTES: "eight",
      OMB_EVENT_LOG_DRAIN_THREADS: "2.5",
    })).toEqual({ batchLines: 64, queueEvents: 4096, queueBytes: 32 * 1024 * 1024, drainThreads: 8 });
    expect(eventLogLimits({
      OMB_EVENT_LOG_BATCH_LINES: "999999",
      OMB_EVENT_LOG_QUEUE_EVENTS: "999999999999",
      OMB_EVENT_LOG_QUEUE_BYTES: "999999999999999",
      OMB_EVENT_LOG_DRAIN_THREADS: "9999",
    })).toEqual({ batchLines: 4096, queueEvents: 1_000_000, queueBytes: 1024 * 1024 * 1024, drainThreads: 64 });
  });

  it("does not report a successful shutdown flush after an append fails", async () => {
    let failing = true;
    const writes: string[] = [];
    const bus = new EventBus((_path, data) => {
      if (failing) throw new Error("disk full");
      writes.push(data);
    });
    bus.publish(testEvent());
    await expect(bus.flushWithin(1_000)).resolves.toBe(false);
    await expect(bus.flushWithin(1_000)).resolves.toBe(false);
    failing = false;
    bus.publish(testEvent({ eventId: "recovered" }));
    await expect(bus.flushWithin(1_000)).resolves.toBe(true);
    expect(writes.join("")).toContain("event history is incomplete");
  });

  it("flushes queued lines when an instance detaches", async () => {
    const bus = new EventBus();
    bus.publish(testEvent({ threadId: "detach-me", eventId: "d1" }));
    bus.detach("missing");
    await bus.flush();

    const logged = readFileSync(join(EVENTS_DIR, "detach-me.ndjson"), "utf8");
    expect(logged).toContain('"eventId":"d1"');
  });
});

describe("EventBus streamed text", () => {
  const delta = (text: string, over: Partial<RuntimeEvent> = {}): RuntimeEvent =>
    testEvent({ type: "content.delta", streamKind: "assistant_text", delta: text, turnId: "turn-1", ...over } as Partial<RuntimeEvent>);
  const logged = (threadId: string) =>
    readFileSync(join(EVENTS_DIR, `${threadId}.ndjson`), "utf8").trim().split("\n").map((line) => JSON.parse(line) as RuntimeEvent);
  const summary = (events: RuntimeEvent[]) =>
    events.map((event) => (event.type === "content.delta" ? `${event.threadId}:${event.streamKind}:${event.delta}` : `${event.threadId}:${event.type}`));

  beforeEach(() => {
    rmSync(EVENTS_DIR, { recursive: true, force: true });
    ensureDirs();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("merges deltas that arrive within 50 ms into one event, logged once", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));

    bus.publish(delta("Hel", { eventId: "d1" }));
    bus.publish(delta("lo, ", { eventId: "d2" }));
    vi.advanceTimersByTime(30);
    bus.publish(delta("world", { eventId: "d3" }));
    expect(seen).toHaveLength(0);

    vi.advanceTimersByTime(20);
    expect(summary(seen)).toEqual(["thread-1:assistant_text:Hello, world"]);
    expect(seen[0]).toMatchObject({ eventId: "d1", turnId: "turn-1" });
    await bus.flush();
    expect(summary(logged("thread-1"))).toEqual(["thread-1:assistant_text:Hello, world"]);

    bus.publish(delta("!", { eventId: "d4" }));
    vi.advanceTimersByTime(50);
    expect(summary(seen)).toEqual(["thread-1:assistant_text:Hello, world", "thread-1:assistant_text:!"]);
    await bus.flush();
  });

  it("publishes the waiting text before any other event on that thread", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));

    bus.publish(delta("Let me check"));
    bus.publish(testEvent({ eventId: "tool", type: "item.started", itemType: "tool", title: "Read", turnId: "turn-1" }));
    bus.publish(delta("Done"));
    bus.publish(testEvent({ eventId: "text", type: "item.completed", itemType: "assistant_text", text: "Let me check Done", turnId: "turn-1" }));
    bus.publish(delta(" late"));
    bus.publish(testEvent({ eventId: "end", type: "turn.completed", ok: true, turnId: "turn-1" }));

    const expected = [
      "thread-1:assistant_text:Let me check", "thread-1:item.started", "thread-1:assistant_text:Done",
      "thread-1:item.completed", "thread-1:assistant_text: late", "thread-1:turn.completed",
    ];
    expect(summary(seen)).toEqual(expected);
    await bus.flush();
    expect(summary(logged("thread-1"))).toEqual(expected);
  });

  it("keys each message's text by its own id, merged per message and kept on its completion", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));

    bus.publish(delta("\n", { eventId: "w" }));
    bus.publish(delta("Let me ", { eventId: "a1" }));
    bus.publish(delta("check.", { eventId: "a2" }));
    bus.publish(testEvent({ eventId: "a", type: "item.completed", itemType: "assistant_text", text: "Let me check.", turnId: "turn-1" }));
    bus.publish(testEvent({ eventId: "tool", type: "item.started", itemType: "tool", title: "Read", turnId: "turn-1" }));
    bus.publish(delta("Done.", { eventId: "b1" }));
    bus.publish(testEvent({ eventId: "b", type: "item.completed", itemType: "assistant_text", text: "Done.", turnId: "turn-1" }));

    const text = seen.filter((event) => event.type === "content.delta" || (event.type === "item.completed" && event.itemType === "assistant_text"));
    expect(text.map((event) => event.type === "content.delta" ? event.delta : event.type)).toEqual(["Let me check.", "item.completed", "Done.", "item.completed"]);
    expect(text[0]!.itemId).toBeTruthy();
    expect(text[1]!.itemId, "a message's completion carries its words' id").toBe(text[0]!.itemId);
    expect(text[2]!.itemId).not.toBe(text[0]!.itemId);
    expect(text[3]!.itemId).toBe(text[2]!.itemId);
    await bus.flush();
  });

  it("never merges across threads, stream kinds, turns or synthetic text", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));

    bus.publish(delta("a1"));
    bus.publish(delta("b1", { threadId: "thread-2" }));
    bus.publish(delta("thinking", { streamKind: "reasoning_text" }));
    bus.publish(delta("a2"));
    bus.publish(delta("next turn", { turnId: "turn-2" }));
    bus.publish(delta("api error", { turnId: "turn-2", synthetic: true }));
    bus.publish(delta("b2", { threadId: "thread-2" }));
    expect(summary(seen)).toEqual(["thread-1:assistant_text:a1", "thread-1:reasoning_text:thinking", "thread-1:assistant_text:a2", "thread-1:assistant_text:next turn"]);

    vi.advanceTimersByTime(50);
    expect(summary(seen).slice(4).sort()).toEqual(["thread-1:assistant_text:api error", "thread-2:assistant_text:b1b2"]);
    expect(seen.find((event) => event.type === "content.delta" && event.delta === "api error")?.synthetic).toBe(true);
    await bus.flush();
  });

  it("publishes waiting text on detach and on flush", async () => {
    const { instance, emit } = await liveInstance();
    const bus = new EventBus();
    bus.attach([instance]);
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));

    emit(delta("from the adapter"));
    bus.publish(delta("other engine", { threadId: "thread-2", providerInstanceId: "inst-2" }));
    bus.detach("inst-1");
    expect(summary(seen)).toEqual(["thread-1:assistant_text:from the adapter", "thread-2:assistant_text:other engine"]);

    // the server calls flush() as the process exits
    bus.publish(delta("last words", { threadId: "thread-3" }));
    bus.flush();
    expect(summary(seen).at(-1)).toBe("thread-3:assistant_text:last words");
    vi.advanceTimersByTime(100);
    expect(seen).toHaveLength(3);
    await bus.flush();
  });
});

describe("EventBus status-line progress", () => {
  const progress = (bytes: number, over: Partial<RuntimeEvent> = {}): RuntimeEvent =>
    testEvent({ type: "turn.progress", activity: "write", file: "index.html", bytes, itemId: "toolu_1", turnId: "turn-1", ...over } as Partial<RuntimeEvent>);
  const shown = (events: RuntimeEvent[]) =>
    events.map((event) => (event.type === "turn.progress" ? `progress:${event.bytes ?? ""}` : event.type));

  beforeEach(() => {
    rmSync(EVENTS_DIR, { recursive: true, force: true });
    ensureDirs();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("delivers a report live but never writes it to the event log", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    bus.publish(progress(0, { threadId: "live-only" }));
    bus.publish(testEvent({ threadId: "live-only", type: "item.started", itemType: "tool", itemId: "toolu_1", turnId: "turn-1" } as Partial<RuntimeEvent>));
    await bus.flush();
    expect(shown(seen)).toEqual(["progress:0", "item.started"]);
    const logged = readFileSync(join(EVENTS_DIR, "live-only.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line).type);
    expect(logged).toEqual(["item.started"]);
  });

  it("sends a frame only when what it shows changes, a few a second at most, and the newest one last", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    // 30 s of a Write streaming 100 bytes every 20 ms: 1,500 reports, about 150 KB.
    for (let i = 0; i < 1500; i++) {
      bus.publish(progress(i * 100));
      vi.advanceTimersByTime(20);
    }
    vi.advanceTimersByTime(1000);
    const frames = seen.filter((event) => event.type === "turn.progress") as Array<Extract<RuntimeEvent, { type: "turn.progress" }>>;
    expect(frames.length, "at most one frame per 400 ms").toBeLessThanOrEqual(Math.ceil(30_000 / 400) + 1);
    expect(frames.length, "a frame for each visible change it could keep up with").toBeGreaterThan(50);
    expect(frames.at(-1)!.bytes).toBe(149_900);
    const kb = frames.map((frame) => Math.floor((frame.bytes ?? 0) / 1024));
    expect(new Set(kb).size, "no two frames read the same").toBe(kb.length);
    await bus.flush();
  });

  it("drops a waiting report once the thread says anything newer, and forgets it when the turn ends", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    bus.publish(progress(2048));
    bus.publish(progress(4096));
    bus.publish(testEvent({ type: "item.started", itemType: "tool", itemId: "toolu_1", turnId: "turn-1" } as Partial<RuntimeEvent>));
    vi.advanceTimersByTime(1000);
    expect(shown(seen)).toEqual(["progress:2048", "item.started"]);

    bus.publish(progress(8192));
    bus.publish(progress(9216));
    bus.publish(testEvent({ type: "turn.completed", ok: true, turnId: "turn-1" } as Partial<RuntimeEvent>));
    vi.advanceTimersByTime(1000);
    expect(shown(seen)).toEqual(["progress:2048", "item.started", "progress:8192", "turn.completed"]);
    // The log writes before the next test clears its folder.
    await bus.flush();
  });

  it("keeps threads apart", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    bus.publish(progress(1024, { threadId: "a" }));
    bus.publish(progress(1024, { threadId: "b" }));
    expect(seen.map((event) => event.threadId)).toEqual(["a", "b"]);
    await bus.flush();
  });

  it("keeps a waiting report through a heartbeat or a token count, which the status line does not act on", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    bus.publish(progress(2048));
    bus.publish(progress(4096));
    bus.publish(testEvent({ type: "item.updated", itemType: "tool", turnId: "turn-1" } as Partial<RuntimeEvent>));
    bus.publish(testEvent({ type: "thread.token-usage.updated", input: 10, output: 5, turnId: "turn-1" } as Partial<RuntimeEvent>));
    vi.advanceTimersByTime(1000);
    expect(shown(seen)).toEqual(["progress:2048", "item.updated", "thread.token-usage.updated", "progress:4096"]);
    await bus.flush();
  });

  it("redacts the whole argument for the right bot before building a step and its live progress", async () => {
    onTestFinished(addHeldWordScrubber((text, botId) => botId === "other" ? text : text.replaceAll("privateword", HELD_SECRET_MASK)));
    const bus = new EventBus(undefined, undefined, undefined, threadId => threadId);
    const seen: RuntimeEvent[] = [];
    bus.subscribe(event => seen.push(publicReplyEvent(event)));
    const summary = "mycmd " + "a".repeat(28) + "-sk-" + "x".repeat(24);
    for (const threadId of ["owner", "other"]) {
      const start = { threadId, itemType: "tool", itemId: "call" } as const;
      bus.publish(testEvent({ ...start, type: "item.started", summary: "bash -c 'mycmd privateword --quiet'" }));
      bus.publish(testEvent({ ...start, type: "item.completed", ok: true }));
      const target = `mycmd ${threadId === "owner" ? HELD_SECRET_MASK : "privateword"}`;
      expect(seen.splice(0)).toMatchObject([
        { step: { target, detail: expect.stringContaining(target) } },
        { type: "turn.progress", target, detail: expect.stringContaining(target) },
        { type: "item.completed" },
      ]);
    }
    bus.publish(testEvent({ type: "item.started", itemType: "tool", itemId: "call", summary }));
    bus.publish(testEvent({ type: "item.completed", itemType: "tool", itemId: "call", ok: true }));
    await bus.flush();
    expect(seen).toMatchObject([{ step: { target: expect.stringContaining("«redacted") } }, { type: "turn.progress", target: expect.stringContaining("«redacted") }, { type: "item.completed" }]);
    for (const text of [JSON.stringify(seen), readFileSync(join(EVENTS_DIR, "thread-1.ndjson"), "utf8")]) expect(text).not.toContain("sk-x");
  });

  it("names a tool call's step in a frame after its start, past the engine's token count, and logs the step with the start", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    const command = "cd ~/acme && python3 scrape.py --pages 40";
    bus.publish(progress(0, { threadId: "steps", activity: "command", file: undefined, itemId: "toolu_9" }));
    bus.publish(testEvent({ threadId: "steps", type: "item.started", itemType: "tool", itemId: "toolu_9", turnId: "turn-1", title: "Bash",
      summary: command, input: JSON.stringify({ command }) } as Partial<RuntimeEvent>));
    bus.publish(testEvent({ threadId: "steps", type: "thread.token-usage.updated", input: 10, output: 5, turnId: "turn-1" } as Partial<RuntimeEvent>));
    vi.advanceTimersByTime(1000);
    const frame = seen.at(-1) as Extract<RuntimeEvent, { type: "turn.progress" }>;
    expect(frame).toMatchObject({ type: "turn.progress", itemId: "toolu_9", activity: "command", target: "scrape.py", detail: command });
    await bus.flush();
    const logged = readFileSync(join(EVENTS_DIR, "steps.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(logged.find((event) => event.type === "item.started")?.step).toEqual({ activity: "command", target: "scrape.py", detail: command });
    expect(logged.some((event) => event.type === "turn.progress")).toBe(false);
  });

  it("scrubs direct progress and a command's live output tail without logging either", async () => {
    const secret = "sk-" + "y".repeat(24);
    const safe = mask(secret);
    const held = "private-value-known-only-to-the-owner";
    const prefix = "x".repeat(147) + " ";
    onTestFinished(addHeldSecretScrubber((value, botId) => botId === "owner" ? value.replaceAll(held, HELD_SECRET_MASK) : value));
    const bus = new EventBus(undefined, undefined, undefined, () => "owner");
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(publicReplyEvent(event)));
    bus.publish(progress(0, { target: secret, detail: secret, file: secret, tail: [secret] }));
    bus.publish(testEvent({ type: "item.started", itemType: "tool", itemId: "cmd", title: "Bash", summary: "pnpm test" }));
    vi.advanceTimersByTime(1000);
    bus.publish(testEvent({ type: "item.output", itemType: "tool", itemId: "cmd", text: `printed ${secret}\n${prefix}${held}` }));
    vi.advanceTimersByTime(1000);
    expect(seen[0]).toMatchObject({ type: "turn.progress", target: safe, detail: safe, file: safe, tail: [safe] });
    expect(seen.at(-1)).toMatchObject({ type: "turn.progress", tail: [`printed ${safe}`, prefix + HELD_SECRET_MASK] });
    bus.publish(testEvent({ type: "item.output", itemType: "tool", itemId: "cmd", whole: true, text: held + "\n" + "a".repeat(8180) }));
    vi.advanceTimersByTime(1000);
    expect(seen.at(-1)).toMatchObject({ type: "turn.progress", tail: [HELD_SECRET_MASK, "a".repeat(159) + "…"] });
    expect(JSON.stringify(seen)).not.toContain(secret);
    await bus.flush();
    const logged = readFileSync(join(EVENTS_DIR, "thread-1.ndjson"), "utf8").trim().split("\n");
    expect(logged.map(line => JSON.parse(line).type)).toEqual(["item.started"]);
  });

  it("folds a command's streamed output into its frame's last lines and neither logs nor forwards the output itself", async () => {
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    bus.publish(testEvent({ threadId: "out", type: "item.started", itemType: "tool", itemId: "cmd_1", turnId: "turn-1", title: "pnpm test",
      summary: "pnpm test", input: JSON.stringify({ command: "pnpm test" }) } as Partial<RuntimeEvent>));
    vi.advanceTimersByTime(1000);
    bus.publish(testEvent({ threadId: "out", type: "item.output", itemType: "tool", itemId: "cmd_1", turnId: "turn-1", text: "✓ a.test.ts\n✓ b.test.ts\n" } as Partial<RuntimeEvent>));
    vi.advanceTimersByTime(1000);
    expect(seen.some((event) => event.type === "item.output")).toBe(false);
    expect(seen.at(-1)).toMatchObject({ type: "turn.progress", itemId: "cmd_1", target: "pnpm test", tail: ["✓ a.test.ts", "✓ b.test.ts"] });
    await bus.flush();
    const logged = readFileSync(join(EVENTS_DIR, "out.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line).type);
    expect(logged).toEqual(["item.started"]);
  });

  it("preserves partialProviderFailure in memory across EventBus redaction without writing it to disk", async () => {
    const bus = new EventBus();
    const seen: Array<RuntimeEvent & { [partialProviderFailure]?: PartialProviderFailure }> = [];
    bus.subscribe((event) => seen.push(event));
    const done = {
      ...testEvent({ threadId: "partial", type: "turn.completed", ok: false, stopReason: "provider unavailable" }),
      [partialProviderFailure]: 503 as const,
    };
    bus.publish(done);
    await bus.flush();
    expect(seen).toHaveLength(1);
    expect(seen[0]![partialProviderFailure]).toBe(503);
    const logged = readFileSync(join(EVENTS_DIR, "partial.ndjson"), "utf8");
    expect(logged).not.toContain("partialProviderFailure");
  });

  it("preserves session.commands names under word masks while still redacting descriptions and input hints", async () => {
    onTestFinished(addHeldWordScrubber((text) => text.replaceAll("review", HELD_SECRET_MASK)));
    const bus = new EventBus();
    const seen: RuntimeEvent[] = [];
    bus.subscribe((event) => seen.push(event));
    bus.publish(testEvent({
      threadId: "cmds",
      type: "session.commands",
      commands: [{ name: "review", description: "Run review on PR", input: { hint: "review scope" } }],
    } as Partial<RuntimeEvent>));
    await bus.flush();
    expect(seen).toMatchObject([{
      type: "session.commands",
      commands: [{ name: "review", description: `Run ${HELD_SECRET_MASK} on PR`, input: { hint: `${HELD_SECRET_MASK} scope` } }],
    }]);
  });

  it("keeps native openmaus-goal decisions parseable under word masks and PEM blocks while redacting delivered text and detail", async () => {
    onTestFinished(addHeldWordScrubber((text) => text.replaceAll("completed", HELD_SECRET_MASK)));
    const bus = new EventBus(undefined, undefined, undefined, () => "bot-1");
    const seen: Array<Extract<RuntimeEvent, { type: "item.completed"; itemType: "assistant_text" }>> = [];
    bus.subscribe((event) => {
      if (event.type === "item.completed" && event.itemType === "assistant_text") seen.push(event);
    });
    const pem = "-----BEGIN PRIVATE KEY-----\\nsecret-body\\n-----END PRIVATE KEY-----";
    bus.publish(testEvent({
      threadId: "goal-1",
      type: "item.completed",
      itemType: "assistant_text",
      text: `All completed.\n<openmaus-goal>{"status":"completed","detail":"Checked ${pem}"}</openmaus-goal>`,
    } as Partial<RuntimeEvent>));
    await bus.flush();
    expect(seen).toHaveLength(1);
    const delivered = seen[0]!;
    expect(delivered.text).not.toContain("secret-body");
    expect(delivered.text).toContain(HELD_SECRET_MASK);
    const reply = safeGoalReply(nativeAssistantText(delivered), delivered.text, "bot-1");
    const parsed = parseGroupGoalDecision(reply);
    expect(parsed.decision?.status).toBe("completed");
    expect(parsed.decision?.detail).toContain("«redacted");
    expect(parsed.decision?.detail).not.toContain("secret-body");
    expect(parsed.visibleText).toBe(`All ${HELD_SECRET_MASK}.`);
  });

  it("redacts over-limit PEM blocks in goal detail and instruction before bounding lengths", () => {
    onTestFinished(addHeldWordScrubber((text) => text.replaceAll("reviewer", HELD_SECRET_MASK)));
    const detailPem = `-----BEGIN PRIVATE KEY-----\\n${"MIIEDetailSecretLine".repeat(35)}\\n-----END PRIVATE KEY-----`;
    const detailNative = `Done.\n<openmaus-goal>{"status":"completed","detail":"Checked ${detailPem}"}</openmaus-goal>`;
    const detailReply = safeGoalReply(detailNative, "Done.", "bot-1");
    const parsedDetail = parseGroupGoalDecision(detailReply);
    expect(parsedDetail.decision?.status).toBe("completed");
    expect(parsedDetail.decision?.detail).toContain("«redacted");
    expect(detailReply).not.toContain("MIIEDetailSecretLine");

    const instrPem = `-----BEGIN PRIVATE KEY-----\\n${"MIIEInstrSecretLine".repeat(130)}\\n-----END PRIVATE KEY-----`;
    const continueNative = `Handing off.\n<openmaus-goal>{"status":"continue","next":"reviewer","instruction":"Inspect ${instrPem}"}</openmaus-goal>`;
    const continueReply = safeGoalReply(continueNative, "Handing off.", "bot-1");
    const parsedContinue = parseGroupGoalDecision(continueReply);
    expect(parsedContinue.decision).toMatchObject({ status: "continue", next: "reviewer" });
    expect(parsedContinue.decision?.status === "continue" ? parsedContinue.decision.instruction : "").toContain("«redacted");
    expect(continueReply).not.toContain("MIIEInstrSecretLine");
  });

  it("keeps native question options for policy routing while redacting delivered and logged questions", async () => {
    onTestFinished(addHeldWordScrubber((text) => text.replaceAll("Publish", HELD_SECRET_MASK)));
    const bus = new EventBus(undefined, undefined, undefined, () => "bot-1");
    const seen: Array<Extract<RuntimeEvent, { type: "request.opened" }>> = [];
    bus.subscribe((event) => {
      if (event.type === "request.opened") seen.push(event);
    });
    bus.publish(testEvent({
      threadId: "q-route",
      type: "request.opened",
      requestId: "req-q-1",
      requestType: "question",
      tool: "ask_user",
      summary: "Ready to proceed?",
      questions: [{
        header: "Action",
        question: "What next?",
        options: [{ label: "Publish now", description: "Publish to production" }, { label: "Save draft" }],
      }],
    } as Partial<RuntimeEvent>));
    await bus.flush();
    expect(seen).toHaveLength(1);
    const delivered = seen[0]!;
    expect(delivered.questions?.[0]?.options[0]?.label).toBe(`${HELD_SECRET_MASK} now`);
    expect(outwardChoice(delivered.questions?.[0]?.options[0]?.label ?? "")).toBe(false);
    const policy = requestForPolicy(delivered);
    expect(policy.questions?.[0]?.options[0]?.label).toBe("Publish now");
    expect(outwardChoice(policy.questions?.[0]?.options[0]?.label ?? "")).toBe(true);
    const disk = readFileSync(join(EVENTS_DIR, "q-route.ndjson"), "utf8");
    expect(disk).not.toContain("Publish now");
  });
});
