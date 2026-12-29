// Grok CLI native compaction: Compact now asks the kept session, and an auto-compact notice becomes context.compacted.
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { GrokAgentDriver } from "./grok.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const FAKE_ENV = ["FAKE_ACP_COMPACT", "FAKE_ACP_AUTO_COMPACT", "FAKE_ACP_RPC_APPEND_FILE", "FAKE_ACP_PROMPT_LOG"];

describe("Grok CLI native compaction", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-grok-compact-"));
  });

  afterEach(async () => {
    for (const name of FAKE_ENV) delete process.env[name];
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  const create = async () => {
    instance = await GrokAgentDriver.create({
      instanceId: "grok-compact",
      displayName: "Grok",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };

  it("declares native compaction and asks the kept session to compact", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    const rpc = join(scratch, "rpc.jsonl");
    process.env.FAKE_ACP_RPC_APPEND_FILE = rpc;
    await create();
    expect(instance.adapter.capabilities.nativeCompaction).toBe(true);
    expect(instance.adapter.compactSession).toEqual(expect.any(Function));

    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-compact", text: "keep this", cwd: scratch });
    await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
    const started = recorder.events.find((event) => event.turnId === turnId && event.type === "session.started");
    const session = started && "sessionId" in started && typeof started.sessionId === "string" ? started.sessionId : "";
    expect(session).toBeTruthy();

    await expect(instance.adapter.compactSession!("t-compact", { session })).resolves.toMatchObject({ ok: true });
    const methods = readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line).method as string);
    expect(methods.some((method) => method === "_x.ai/compact_conversation" || method === "x.ai/compact_conversation" || method === "session/prompt")).toBe(true);
  });

  it("maps Grok's auto-compact notice to context.compacted", async () => {
    process.env.FAKE_ACP_COMPACT = "1";
    process.env.FAKE_ACP_AUTO_COMPACT = "1";
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-auto", text: "grow", cwd: scratch });
    await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
    expect(recorder.events.filter((event) => event.turnId === turnId && event.type === "context.compacted")).toHaveLength(1);
  });
});
