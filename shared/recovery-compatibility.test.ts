import { describe, expect, it } from "vitest";

import { recoveryCapabilityProblem, recoveryUseForBot, supportsWorkspaceFiles } from "./recovery-compatibility.ts";

describe("recovery compatibility", () => {
  it("knows which engines keep the bot's project folder", () => {
    expect(supportsWorkspaceFiles("claudeAgent")).toBe(true);
    expect(supportsWorkspaceFiles("codex")).toBe(true);
    expect(supportsWorkspaceFiles("grok")).toBe(false);
    expect(supportsWorkspaceFiles("openai-compat")).toBe(false);
  });

  it("refuses a backup that cannot keep the project folder", () => {
    expect(recoveryCapabilityProblem({ driverKind: "claudeAgent" }, { driverKind: "grok" })).toBe("workspace");
    expect(recoveryCapabilityProblem({ driverKind: "grok" }, { driverKind: "claudeAgent" })).toBe("workspace");
  });

  it("refuses a backup that lacks a tool the main AI has", () => {
    expect(recoveryCapabilityProblem(
      { driverKind: "codex", capabilities: { browserMcp: true } },
      { driverKind: "claudeAgent", capabilities: { browserMcp: false } },
    )).toBe("tools");
    expect(recoveryCapabilityProblem(
      { driverKind: "codex", capabilities: { browserMcp: true } },
      { driverKind: "claudeAgent", capabilities: { browserMcp: true } },
    )).toBeNull();
  });

  it("lets a Full-access-only backup take over unless This computer is needed below Full access", () => {
    const claude = { driverKind: "claudeAgent", capabilities: { localComputerMcp: true } };
    const grokBuild = { driverKind: "grokBuild", capabilities: { localComputerMcp: "full-access" } };
    expect(recoveryCapabilityProblem(claude, grokBuild)).toBe("tools");
    expect(recoveryCapabilityProblem(claude, grokBuild, { localComputer: false, approvalMode: "ask" })).toBeNull();
    expect(recoveryCapabilityProblem(claude, grokBuild, { localComputer: true, approvalMode: "ask" })).toBe("tools");
    expect(recoveryCapabilityProblem(claude, grokBuild, { localComputer: true, approvalMode: "full" })).toBeNull();
  });

  it("ignores tools the bot's own switches and tool selection leave out", () => {
    const full = { driverKind: "claudeAgent", capabilities: { browserMcp: true, composioMcp: true, dataMcp: true, emailMcp: true } };
    const bare = { driverKind: "codex", capabilities: {} };
    const use = recoveryUseForBot({
      toolsOff: ["data", "email"],
      browser: false,
      composio: false,
      toolScope: { allow: ["native:*"] },
    });
    expect(use).toMatchObject({ browser: false, composio: false, data: false, email: false });
    expect(recoveryCapabilityProblem(full, bare, use)).toBeNull();
    expect(recoveryCapabilityProblem(full, bare, recoveryUseForBot({}))).toBe("tools");
  });

  it("derives effective requirements from the bot's works-on place, task pin and tool selection", () => {
    expect(recoveryUseForBot({ computer: "local", approvalMode: "ask" })).toMatchObject({ localComputer: true, approvalMode: "ask" });
    expect(recoveryUseForBot({ computer: "cloud" }, { surface: "local" })).toMatchObject({ localComputer: true });
    expect(recoveryUseForBot({ computer: "off" }, { surface: "local" })).toMatchObject({ localComputer: false, browser: false });
    expect(recoveryUseForBot({ computer: "local" }, { surface: "browser" })).toMatchObject({ localComputer: false, browser: true });
    expect(recoveryUseForBot({ toolScope: { deny: ["mcp:browser:*", "mcp:composio:*"] } })).toMatchObject({ browser: false, composio: false });
  });
});
