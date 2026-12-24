import { describe, expect, it } from "vitest";

import { recoveryCapabilityProblem, supportsWorkspaceFiles } from "./recovery-compatibility.ts";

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
});
