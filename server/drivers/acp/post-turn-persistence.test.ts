import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs, NATIVE_DIR } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { discardNativeLog, flushNativeLog } from "../native.ts";
import { persistPromptSplitReceipt } from "./post-turn.ts";
import * as promptSplit from "../prompt-split.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

const BASE_SUPPORT: AcpSupport = {
  driverKind: "postTurnPersistenceTest",
  displayName: "Post Turn Test",
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }] },
  defaultCli: "fake-post-turn",
  nativeSource: "post-turn-test.acp",
  loginNote: "never reached",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
};

const BaseDriver = createAcpDriver(BASE_SUPPORT);

describe("ACP post-turn persistence errors", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;
  const threadIds: string[] = [];
  const receiptKeys: Array<{ scope: string; key: string }> = [];

  const create = async (driver = BaseDriver) => {
    instance = await driver.create({
      instanceId: `post-turn-${randomUUID()}`,
      displayName: "Post Turn Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    return { instance, recorder };
  };

  const trackThread = () => {
    const threadId = `t-post-turn-${randomUUID()}`;
    threadIds.push(threadId);
    return threadId;
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    recorder?.stop();
    recorder = undefined;
    if (instance) {
      await instance.dispose();
      instance = undefined;
    }
    for (const threadId of threadIds.splice(0)) {
      discardNativeLog(threadId);
      rmSync(join(NATIVE_DIR, `${threadId}.ndjson`), { force: true });
    }
    for (const { scope, key } of receiptKeys.splice(0)) {
      promptSplit.deletePromptSplitReceipt(scope, key);
    }
  });

  it("reports a failed receipt removal without undoing the completed reply", async () => {
    const threadId = trackThread();
    vi.spyOn(promptSplit, "removePromptSplitReceipt").mockImplementationOnce(() => { throw new Error("EACCES"); });
    persistPromptSplitReceipt({ driverKind: "fixture", threadId, source: "fixture", failure: undefined,
      pendingSplitReceipt: null, continuationSplitKey: "k", usage: { compacted: true, last: null, peak: null } });
    await flushNativeLog(threadId);
    expect(readFileSync(join(NATIVE_DIR, threadId + ".ndjson"), "utf8")).toContain("EACCES");
  });

  it("preserves the completed reply when commitPromptSplitReceipt throws", async () => {
    const { instance: active, recorder: events } = await create();
    const threadId = trackThread();
    const commitSpy = vi.spyOn(promptSplit, "commitPromptSplitReceipt").mockImplementation(() => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    });

    const { turnId } = await active.adapter.sendTurn({
      threadId,
      text: "hello",
      system: "stable\n\nvolatile",
      systemStable: "stable",
      systemVolatile: "volatile",
    });
    const done = await events.until((event) => event.type === "turn.completed" && event.turnId === turnId);

    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(done).toMatchObject({ type: "turn.completed", ok: true, stopReason: null });
    expect(events.events.filter((event) => event.type === "runtime.error")).toEqual([]);
    const reply = events.events.find(
      (event) => event.type === "item.completed" && event.turnId === turnId && event.itemType === "assistant_text",
    );
    expect(reply).toMatchObject({ text: "hello from fake acp" });

    await flushNativeLog(threadId);
    const records = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { dir: string; source: string; msg: Record<string, unknown> });
    expect(records).toContainEqual(
      expect.objectContaining({
        dir: "out",
        source: BASE_SUPPORT.nativeSource,
        msg: { promptSplitReceiptError: { message: "ENOSPC: no space left on device" } },
      }),
    );
  });

  it("completes a follow-up turn on the same session after a receipt save failure", async () => {
    const { instance: active, recorder: events } = await create();
    const threadId = trackThread();
    const realCommit = promptSplit.commitPromptSplitReceipt;
    vi.spyOn(promptSplit, "commitPromptSplitReceipt")
      .mockImplementationOnce(() => {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      })
      .mockImplementation((...args) => realCommit(...args));

    const first = await active.adapter.sendTurn({
      threadId,
      text: "first turn",
      system: "stable\n\nvolatile",
      systemStable: "stable",
      systemVolatile: "volatile",
    });
    const firstDone = await events.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
    expect(firstDone).toMatchObject({ type: "turn.completed", ok: true, stopReason: null });

    const firstStarted = events.events.find(
      (event) => event.type === "session.started" && event.turnId === first.turnId,
    );
    expect(firstStarted?.type).toBe("session.started");
    const sessionId = firstStarted?.type === "session.started" ? firstStarted.sessionId : "";
    expect(sessionId).toBeTruthy();
    receiptKeys.push({ scope: BASE_SUPPORT.driverKind, key: JSON.stringify([threadId, sessionId]) });

    const second = await active.adapter.sendTurn({
      threadId,
      text: "follow-up turn",
      resumeCursor: sessionId,
      system: "stable\n\nvolatile",
      systemStable: "stable",
      systemVolatile: "volatile",
    });
    const secondDone = await events.until((event) => event.type === "turn.completed" && event.turnId === second.turnId);

    expect(secondDone).toMatchObject({ type: "turn.completed", ok: true, stopReason: null });
    expect(events.events.filter((event) => event.type === "runtime.error")).toEqual([]);
    const secondStarted = events.events.find(
      (event) => event.type === "session.started" && event.turnId === second.turnId,
    );
    expect(secondStarted).toMatchObject({ type: "session.started", sessionId });
    const secondReply = events.events.find(
      (event) => event.type === "item.completed" && event.turnId === second.turnId && event.itemType === "assistant_text",
    );
    expect(secondReply).toMatchObject({ text: "hello from fake acp" });
  });

  it("preserves the completed reply when promptTokens rejects after the prompt finishes", async () => {
    const FailingTokensDriver = createAcpDriver({
      ...BASE_SUPPORT,
      driverKind: "postTurnTokensErrorTest",
      promptTokens: async () => async () => {
        throw new Error("EACCES: permission denied reading usage log");
      },
    });
    const { instance: active, recorder: events } = await create(FailingTokensDriver);
    const threadId = trackThread();

    const { turnId } = await active.adapter.sendTurn({
      threadId,
      text: "hello",
    });
    const done = await events.until((event) => event.type === "turn.completed" && event.turnId === turnId);

    expect(done).toMatchObject({ type: "turn.completed", ok: true, stopReason: null });
    expect(events.events.filter((event) => event.type === "runtime.error")).toEqual([]);
    const reply = events.events.find(
      (event) => event.type === "item.completed" && event.turnId === turnId && event.itemType === "assistant_text",
    );
    expect(reply).toMatchObject({ text: "hello from fake acp" });

    await flushNativeLog(threadId);
    const records = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { dir: string; source: string; msg: Record<string, unknown> });
    expect(records).toContainEqual(
      expect.objectContaining({
        dir: "out",
        source: BASE_SUPPORT.nativeSource,
        msg: { promptTokensError: { message: "EACCES: permission denied reading usage log" } },
      }),
    );
  });
});
