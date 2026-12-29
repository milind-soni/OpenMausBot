// The fixture of drivers/claude.test.ts's turn tests, which are split over claude-turns.test.ts and its numbered siblings.
import { chmodSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, vi } from "vitest";
import { ensureDirs } from "../config.ts";
import { type ProviderInstance } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "./events.ts";
import { ClaudeDriver, type ClaudeConfig } from "../drivers/claude.ts";
import { removeTempDir } from "./cleanup.ts";

export const personalMemory = () => [join(homedir(), ".claude", "CLAUDE.md"), join(homedir(), ".claude", "rules", "**")];

export const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");
export const dumpedPid = (dump: string): number => JSON.parse(readFileSync(dump, "utf8")).pid;


/** The fake CLI asks these at the start of its next turn: a permission through the SDK's permission callback, or a call of
 * OpenMausBot's in-process question tool (`{server: "ogb", tool: "ask_user"}`). `log` gets each answer. */
export function fakeAsks(asks: unknown[], log?: string): void {
  vi.stubEnv("FAKE_CLAUDE_PERMISSION_ASKS", JSON.stringify(asks));
  if (log) vi.stubEnv("FAKE_CLAUDE_PERMISSION_LOG", log);
}
export function askAnswers(log: string): Array<{ tool: string; answer: any }> {
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

export const CONTROL_PLANE_FIXTURE = {
  OMB_CLOUD_READY_TOKEN: "ready-should-not-leak", OMB_CLOUD_BOOTSTRAP: "bootstrap-should-not-leak",
  OMB_LICENSE_KEY: "license-should-not-leak", OMB_INSTALLATION_CREDENTIAL: "fleet-should-not-leak",
};

/** The Claude driver on its fake CLI for one test at a time: `create` starts it, and each test's scratch folder,
 * environment and instance are cleared after it. The fields are read through getters, since `create` replaces them. */
export function useClaudeTurns() {
  let instance!: ProviderInstance;
  let recorder!: EventRecorder;
  let scratch!: string;
  const create = async (
    mode?: string,
    environment: Record<string, string> = {},
    config: Partial<ClaudeConfig> = {},
  ) => {
    if (mode) process.env.FAKE_CLAUDE_MODE = mode;
    instance = await ClaudeDriver.create({
      instanceId: "claude-test",
      displayName: "Claude Test",
      environment,
      enabled: true,
      config: {
        ...config,
        cli: config.cli ?? FAKE_CLI,
        permissionMode: config.permissionMode ?? "acceptEdits",
      },
    });
    recorder = recordEvents(instance.adapter);
  };
  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-claude-test-"));
  });
  afterEach(async () => {
    delete process.env.OMB_CLAUDE_USER_HOOKS;
    delete process.env.FAKE_CLAUDE_MODE;
    delete process.env.FAKE_CLAUDE_AUTO_UNAVAILABLE_MODELS;
    delete process.env.FAKE_CLAUDE_DUMP;
    delete process.env.FAKE_CLAUDE_PROMPTS;
    delete process.env.FAKE_CLAUDE_TRANSIENTS;
    delete process.env.FAKE_CLAUDE_PARTIAL_FAILS;
    delete process.env.FAKE_CLAUDE_ANSWERED_FAILS;
    delete process.env.FAKE_CLAUDE_STATE;
    delete process.env.FAKE_CLAUDE_RETRY_SCALE;
    delete process.env.FAKE_CLAUDE_TEXT_HANG;
    delete process.env.FAKE_CLAUDE_STEER_GRACE_SCALE;
    delete process.env.FAKE_CLAUDE_STEER_SILENCE_SCALE;
    vi.unstubAllEnvs();
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.XAI_API_KEY;
    delete process.env.COMPOSIO_API_KEY;
    delete process.env.BOX_TOKEN;
    delete process.env.OPENCODE_API_KEY;
    delete process.env.OMB_TTS_KEY;
    for (const name of Object.keys(CONTROL_PLANE_FIXTURE)) delete process.env[name];
    delete process.env.OMB_CLAUDE_SESSION_IDLE_MS;
    delete process.env.OMB_CLAUDE_SESSION_IDLE_MIN_MS;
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
  };
}
