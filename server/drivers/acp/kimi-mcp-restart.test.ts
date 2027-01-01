import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { KimiAgentDriver } from "./kimi.ts";

const FAKE_CLI = fileURLToPath(new URL("../../testing/fake-acp-cli.ts", import.meta.url));
const MODEL = "kimi-code/kimi-for-coding";

describe("Kimi MCP configuration changes", () => {
  let scratch: string;
  let instance: ProviderInstance;
  let recorder: EventRecorder;

  beforeEach(async () => {
    ensureDirs();
    scratch = mkdtempSync(join(tmpdir(), "omb-kimi-mcp-"));
    instance = await KimiAgentDriver.create({
      instanceId: "kimi-mcp-fixture", displayName: "Kimi", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
      environment: {
        HOME: scratch, USERPROFILE: scratch, KIMI_CODE_HOME: join(scratch, ".kimi-code"),
        FAKE_ACP_MODELS: MODEL,
        FAKE_ACP_DUMP: join(scratch, "launch.json"),
        FAKE_ACP_RPC_DUMP: join(scratch, "rpc.json"),
        FAKE_ACP_LAUNCH_COUNT_FILE: join(scratch, "launches.txt"),
      },
    });
    recorder = recordEvents(instance.adapter);
  });

  afterEach(async () => {
    recorder.stop();
    await instance.dispose();
    await removeTempDir(scratch);
  });

  const launches = () => Number(readFileSync(join(scratch, "launches.txt"), "utf8"));
  const methods = (): string[] => JSON.parse(readFileSync(join(scratch, "rpc.json"), "utf8"));
  const mountedEnv = () => (JSON.parse(readFileSync(join(scratch, "launch.json.mcp.json"), "utf8")) as Array<{ name: string; env: Array<{ name: string; value: string }> }>)
    .find((server) => server.name === "agents")?.env;

  async function run(text: string, token: string, resumeCursor?: unknown) {
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "kimi-mcp", text, model: MODEL, resumeCursor,
      integrations: { agents: { command: "node", args: ["agents-proxy"], env: { OMB_COMMS_TOKEN: token } } },
    });
    await expect(recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId))
      .resolves.toMatchObject({ ok: true });
    const started = recorder.events.findLast((event) => event.type === "session.started");
    return started?.type === "session.started" ? started.sessionId : undefined;
  }

  it("resumes the conversation in a new process when an MCP token changes between turns", async () => {
    const cursor = await run("hello", "turn-1-token");
    expect(cursor).toBeTruthy();
    expect(mountedEnv()).toContainEqual({ name: "OMB_COMMS_TOKEN", value: "turn-1-token" });
    const before = launches();

    await run("same configuration", "turn-1-token", cursor);
    expect(launches()).toBe(before);

    await run("follow up", "turn-2-token", cursor);
    expect(launches()).toBe(before + 1);
    expect(methods()).toContain("session/load");
    expect(methods()).not.toContain("session/new");
    expect(mountedEnv()).toContainEqual({ name: "OMB_COMMS_TOKEN", value: "turn-2-token" });
  });
});
