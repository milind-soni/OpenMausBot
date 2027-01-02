import { describe, expect, it } from "vitest";
import { projectTurnBot, recoveryAttempts, recoveryCapabilityError, recoveryUseForBot, startupBackups, untriedBackups } from "./automatic-recovery.ts";
import { threadModelFallback, type ThreadEngine } from "./thread-model.ts";

describe("automatic recovery capabilities", () => {
  const engine = { driverKind: "qwenAgent", capabilities: {
    sessionModelSwitch: "unsupported" as const, agentsMcp: true, browserMcp: true,
    customMcp: true, dataMcp: true, emailMcp: true, images: true,
  } };
  it("keeps a compatible local workspace and rejects losing a tool or attachment", () => {
    expect(recoveryCapabilityError(engine, { ...engine, driverKind: "claudeAgent" })).toBeUndefined();
    for (const key of ["agentsMcp", "browserMcp", "customMcp", "dataMcp", "emailMcp", "images"] as const) {
      expect(recoveryCapabilityError(engine, { ...engine, capabilities: { ...engine.capabilities, [key]: false } })).toMatch(/tools or attachments/);
    }
  });
  it("lets a limited Claude bot carry on with an engine that has every tool but a USB phone", () => {
    const claude = { driverKind: "claudeAgent", capabilities: { sessionModelSwitch: "in-session" as const, agentsMcp: true, customMcp: true,
      computerMcp: true, composioMcp: true, phoneMcp: true, browserMcp: true, dataMcp: true, emailMcp: true, deviceMcp: true, images: true } };
    const { phoneMcp: _phone, ...rest } = claude.capabilities;
    const opencode = { driverKind: "opencodeAgent", capabilities: { ...rest, sessionModelSwitch: "unsupported" as const, localComputerMcp: true } };
    expect(recoveryCapabilityError(claude, opencode)).toBeUndefined();
    expect(recoveryCapabilityError(claude, { ...opencode, capabilities: { ...opencode.capabilities, browserMcp: false } })).toMatch(/tools or attachments/);
  });
  it("does not silently move work to a file-less engine", () => {
    expect(recoveryCapabilityError(engine, { ...engine, driverKind: "openai-compat" })).toMatch(/project folder \(chat-only model\)/);
  });

  it("names the chat-only primary when the backup keeps a project folder", () => {
    const chatOnly = { driverKind: "openai-compat", capabilities: { sessionModelSwitch: "unsupported" as const } };
    const withFiles = { driverKind: "claudeAgent", capabilities: { sessionModelSwitch: "unsupported" as const } };
    expect(recoveryCapabilityError(chatOnly, withFiles)).toMatch(/This AI can't keep a project folder/);
    expect(recoveryCapabilityError(withFiles, chatOnly)).toMatch(/This backup can't continue work in the same project folder/);
  });

  it("lets Grok Build take over unless This computer is needed below Full access", () => {
    const capabilities = { sessionModelSwitch: "unsupported" as const, agentsMcp: true, browserMcp: true, composioMcp: true, dataMcp: true, emailMcp: true, images: true };
    const claude = { driverKind: "claudeAgent", capabilities: { ...capabilities, localComputerMcp: true } };
    const grokBuild = { driverKind: "grokBuild", capabilities: { ...capabilities, localComputerMcp: "full-access" as const } };
    expect(recoveryCapabilityError(claude, grokBuild, recoveryUseForBot({ approvalMode: "ask" }))).toBeUndefined();
    expect(recoveryCapabilityError(claude, grokBuild, recoveryUseForBot({ approvalMode: "ask", computer: "local" }))).toMatch(/tools or attachments/);
    expect(recoveryCapabilityError(claude, grokBuild, recoveryUseForBot({ approvalMode: "full", computer: "local" }))).toBeUndefined();
    expect(recoveryCapabilityError(claude, grokBuild, { localComputer: true, approvalMode: "ask" })).toMatch(/tools or attachments/);
  });

  it("does not require tools the bot has switched off or left out of its selection", () => {
    const claude = { driverKind: "claudeAgent", capabilities: { ...engine.capabilities, localComputerMcp: true, composioMcp: true } };
    const noConnectedApps = { driverKind: "codex", capabilities: { ...engine.capabilities, localComputerMcp: true, composioMcp: false } };
    expect(recoveryCapabilityError(claude, noConnectedApps)).toMatch(/tools or attachments/);
    expect(recoveryCapabilityError(claude, noConnectedApps, recoveryUseForBot({ composio: false }))).toBeUndefined();
    expect(recoveryCapabilityError(claude, noConnectedApps, recoveryUseForBot({ toolScope: { deny: ["mcp:composio:*"] } }))).toBeUndefined();
  });
});

describe("startup backups", () => {
  const own = [{ instanceId: "codex", model: "gpt-5.5" }, { instanceId: "gemini", model: "gemini-3-pro" }];
  const app = { instanceId: "qwen", model: "qwen3-coder" };
  it("tries a bot's own backups in order whether or not Automatic recovery is on", () => {
    expect(startupBackups({ fallback: own }, { enabled: false })).toEqual(own);
    expect(startupBackups({ fallback: own }, { enabled: false, backup: app })).toEqual(own);
    expect(startupBackups({ fallback: own }, { enabled: true, backup: app })).toEqual(own);
    expect(startupBackups({ fallback: own })).toEqual(own);
  });
  it("uses the installation's backup only while Automatic recovery is on, for a bot with none of its own", () => {
    expect(startupBackups({ fallback: [] }, { enabled: true, backup: app })).toEqual([app]);
    expect(startupBackups({}, { enabled: true, backup: app })).toEqual([app]);
    expect(startupBackups({}, { enabled: false, backup: app })).toEqual([]);
    expect(startupBackups({}, { enabled: false })).toEqual([]);
    expect(startupBackups({})).toEqual([]);
  });
});

it("keeps a different provider of the same model and skips previous attempts even when reordered", () => {
  const first = { instanceId: "provider-a", model: "shared" };
  const second = { instanceId: "provider-b", model: "shared" };
  const third = { instanceId: "provider-b", model: "other" };
  expect(untriedBackups([second], first)).toEqual([second]);
  expect(untriedBackups([third, first, second], second, [first])).toEqual([third]);
  expect(untriedBackups([third, first, second], third, [first, second])).toEqual([]);
});

it("advances past an unavailable backup when thread healing returns to the failing primary", () => {
  const primary = { instanceId: "primary", model: "sonnet" };
  const unavailable = { ...primary, instanceId: "offline" };
  const healthy = { ...primary, instanceId: "healthy" };
  const engine = (instanceId: string): ThreadEngine => ({
    instanceId, driverKind: "claudeAgent", enabled: true,
    models: { default: "sonnet", options: [{ id: "sonnet", label: "Sonnet" }] },
    snapshot: instanceId === unavailable.instanceId
      ? { state: "unavailable", reason: "missing" }
      : { state: "available", authenticated: true },
  });
  const backups = [unavailable, healthy];
  const [selected] = untriedBackups(backups, primary);
  expect(threadModelFallback(selected, primary, engine)).toBe("unavailable");
  const givesWay = (candidate: typeof primary) => threadModelFallback(candidate, primary, engine);
  expect(untriedBackups(backups, primary, [], givesWay)).toEqual([healthy]);
  const attempts = recoveryAttempts(undefined, primary, selected);
  expect(untriedBackups(backups, primary, attempts)).toEqual([healthy]);
});

describe("model selection before dispatch", () => {
  const primary = { instanceId: "a", model: "main" };
  const backup = { instanceId: "b", model: "backup" };
  const attempts = recoveryAttempts(undefined, primary, backup);

  it("defers a reset until the next ordinary turn", () => {
    let modelSelection = backup;
    const restore = () => { modelSelection = primary; };
    const project = () => ({ modelSelection });
    expect(projectTurnBot(attempts, restore, project)?.modelSelection).toEqual(backup);
    expect(projectTurnBot(undefined, restore, project)?.modelSelection).toEqual(primary);
  });

  it.each([primary, { ...backup, instanceId: "another" }])("refuses a retry after projection changes to %j", modelSelection => {
    expect(() => projectTurnBot(attempts, () => {}, () => ({ modelSelection }))).toThrow(/model changed/);
  });
});
