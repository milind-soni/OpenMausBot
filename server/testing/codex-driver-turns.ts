// The fixture of drivers/codex.test.ts's turn tests, which are split over codex-turns.test.ts and its numbered siblings.
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, vi } from "vitest";
import { type ProviderInstance } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "./events.ts";
import { CodexDriver } from "../drivers/codex.ts";
import { CODEX_LINUX_SANDBOX_NOTE } from "../drivers/codex-instructions.ts";
import { removeTempDir } from "./cleanup.ts";
import * as codexProcess from "../drivers/codex-process.ts";

export const codexSandboxSuffix = process.platform === "linux" ? `\n\n${CODEX_LINUX_SANDBOX_NOTE}` : "";


export const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");

/** The launch's `-c` settings, then the thread's dotted `mcp_servers.*` config written the same way: a bot's own servers go there. */
export function launchSettings(seen: { argv: string[]; calls: Array<{ method: string; params: any }> }): string[] {
  const thread = [...seen.calls].reverse().find((call) => call.method === "thread/start" || call.method === "thread/resume");
  return [...seen.argv, ...Object.entries(thread?.params?.config ?? {}).filter(([key]) => key.startsWith("mcp_servers.")).flatMap(([key, value]) =>
    ["-c", `${key}=${value && typeof value === "object" && !Array.isArray(value) ? codexProcess.tomlInlineTable(value as Record<string, string>) : JSON.stringify(value)}`])];
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export const CONTROL_PLANE_FIXTURE = {
  OMB_CLOUD_READY_TOKEN: "ready-should-not-leak", OMB_CLOUD_BOOTSTRAP: "bootstrap-should-not-leak",
  OMB_LICENSE_KEY: "license-should-not-leak", OMB_INSTALLATION_CREDENTIAL: "fleet-should-not-leak",
};

/** The Codex driver on its fake CLI for one test at a time: `create` starts it, and each test's scratch folder,
 * environment and instance are cleared after it. The fields are read through getters, since `create` replaces them. */
export function useCodexTurns() {
  let instance!: ProviderInstance;
  let recorder!: EventRecorder;
  let scratch!: string;
  const create = async (
    opts: { mode?: string; fullAuto?: boolean; environment?: Record<string, string>; managed?: boolean; endpoint?: boolean; authMode?: "chatgpt-plan"; cli?: string; instanceId?: string } = {},
  ) => {
    if (opts.mode) process.env.FAKE_CODEX_MODE = opts.mode;
    instance = await CodexDriver.create({
      instanceId: opts.instanceId ?? "codex-test",
      displayName: "Codex Test",
      environment: {
        ...(opts.managed ? { HOME: scratch, USERPROFILE: scratch, CODEX_HOME: join(scratch, ".codex"), OPENMAUSBOT_COMPANY_API_KEY: "synthetic-company-fixture" } : {}),
        ...(opts.endpoint ? { CODEX_HOME: join(scratch, "endpoint"), OPENMAUSBOT_CODEX_API_KEY: "synthetic-endpoint-key" } : {}),
        ...opts.environment,
      },
      enabled: true,
      config: {
        cli: opts.cli ?? FAKE_CLI,
        fullAuto: opts.fullAuto ?? false,
        ...(opts.authMode ? { authMode: opts.authMode } : {}),
        ...(opts.endpoint ? { endpoint: { url: "http://127.0.0.1:1/v1", models: ["gateway-model"] } } : {}),
        ...(opts.managed ? { managed: { url: "http://127.0.0.1:1/v1", models: ["company-codex-model"] } } : {}),
      },
    });
    recorder = recordEvents(instance.adapter);
  };
  const record = (mount: string) => `OMB_REMOTE_MCP_CONFIG_${createHash("sha256").update(mount).digest("hex")}`;
  beforeEach(() => {
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-codex-test-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete process.env.FAKE_CODEX_MODE;
    delete process.env.FAKE_CODEX_REVIEW_EVENTS;
    delete process.env.FAKE_CODEX_REVIEW_AFTER_COMPLETION;
    delete process.env.FAKE_CODEX_APPROVAL_REQUEST;
    delete process.env.FAKE_CODEX_DUMP;
    delete process.env.FAKE_CODEX_ASK_HOLD;
    delete process.env.FAKE_CODEX_TRANSIENTS;
    delete process.env.FAKE_CODEX_PARTIAL_FAILS;
    delete process.env.FAKE_CODEX_STATE;
    delete process.env.FAKE_CODEX_RETRY_SCALE;
    delete process.env.FAKE_CODEX_LAUNCH_CRASHES;
    delete process.env.FAKE_CODEX_LAUNCH_KILLS;
    delete process.env.FAKE_CODEX_LAUNCH_SILENT;
    delete process.env.FAKE_CODEX_ACK_CRASH;
    delete process.env.FAKE_CODEX_EXIT_MID_TURN;
    delete process.env.FAKE_CODEX_EXIT_MID_TURN_KILL;
    delete process.env.FAKE_CODEX_VERSION;
    delete process.env.FAKE_CODEX_ASTRA;
    delete process.env.FAKE_CODEX_INSTRUCTIONS;
    delete process.env.FAKE_CODEX_RESUME_ERROR;
    delete process.env.FAKE_CODEX_START_ERROR;
    delete process.env.FAKE_CODEX_RESOLVED_SANDBOX;
    delete process.env.FAKE_CODEX_MCP_START;
    delete process.env.FAKE_CODEX_MCP_HANDSHAKE;
    vi.unstubAllEnvs();
    delete process.env.FAKE_CODEX_STEER_ERROR;
    delete process.env.FAKE_CODEX_STEER_ERROR_FILE;
    delete process.env.FAKE_CODEX_STEER_HANG;
    delete process.env.FAKE_CODEX_STEER_TIMEOUT_MS;
    delete process.env.FAKE_CODEX_INTERRUPT_SILENT;
    delete process.env.FAKE_CODEX_INTERRUPT_GRACE_MS;
    delete process.env.OPENAI_API_KEY;
    delete process.env.BOX_TOKEN;
    delete process.env.OMB_TTS_KEY;
    for (const name of Object.keys(CONTROL_PLANE_FIXTURE)) delete process.env[name];
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });
  return {
    get instance() { return instance; },
    set instance(value: ProviderInstance) { instance = value; },
    get recorder() { return recorder; },
    set recorder(value: EventRecorder) { recorder = value; },
    get scratch() { return scratch; },
    create,
    record,
  };
}
