// When may the harness answer a permission request with nobody watching? Full access is a standing decision to
// approve a provider's permission requests, so a driver may answer them itself — but only where the person granted
// that level, and never for a command the safety floor holds back.
//
// Each driver used to spell that rule on its own: Codex compared its own `approvalMode === "full"`, Muse compared a
// mode string of its own, and an ACP agent asked its own `allowsAlone` hook or looked at `fullAuto`. The rule was the
// same in all three and was written three times, so a change to one did not have to change the others.
//
// This is that rule, in one place.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bindSafetyFloor } from "../safety-floor-gate.ts";
import type { AppConfig } from "../config.ts";

import { acpMayAnswerAlone, mayAnswerAlone } from "./auto-approve-gate.ts";

const ON: AppConfig = { safetyFloor: { enabled: true } };
/** The server's platform is given to every bind that expects the floor to act, so these
 * tests say the same thing on a Windows runner, where the gate is inert. */
const HOST = "linux" as const;

beforeEach(() => { delete process.env.OMB_SAFETY_FLOOR; });
afterEach(() => bindSafetyFloor(() => ({})));

describe("when the harness may answer a permission request itself", () => {
  it("answers at Full access, which is the level the person granted", () => {
    expect(mayAnswerAlone({ approvalMode: "full" })).toBe(true);
  });

  it("never answers at any other level, because a person must decide there", () => {
    for (const mode of ["ask", "edits", "auto", "custom"] as const) {
      expect(mayAnswerAlone({ approvalMode: mode }), `${mode} needs a person`).toBe(false);
    }
  });

  it("never answers when the level is not set, because an unset level is not Full access", () => {
    expect(mayAnswerAlone({})).toBe(false);
    expect(mayAnswerAlone({ approvalMode: undefined })).toBe(false);
  });

  it("never answers a question, which is a person being asked, not a permission", () => {
    expect(mayAnswerAlone({ approvalMode: "full", isQuestion: true })).toBe(false);
  });

  it("never answers a command the safety floor holds back", () => {
    bindSafetyFloor(() => ON, undefined, HOST);
    // A command on the never-list is refused whatever the level is, so an automatic
    // allow becomes no answer at all.
    expect(mayAnswerAlone({ approvalMode: "full", command: "rm -rf ~" })).toBe(false);
    expect(mayAnswerAlone({ approvalMode: "full", command: "echo hello" })).toBe(true);
  });

  it("never answers a command it cannot read, because it cannot tell what would run", () => {
    bindSafetyFloor(() => ON, undefined, HOST);
    // A command the floor cannot read is not answered either: it cannot tell what
    // would run, so a person decides.
    expect(mayAnswerAlone({ approvalMode: "full", command: "x".repeat(200_000) })).toBe(false);
  });

  it("reads an argv as the shell would see it, so a never-list command in one is held back", () => {
    bindSafetyFloor(() => ON, undefined, HOST);
    // Codex's legacy approval sends argv rather than a line. The gate quotes each word
    // the way a shell would, so the floor reads the same command either way.
    expect(mayAnswerAlone({ approvalMode: "full", command: ["rm", "-rf", "/"] })).toBe(false);
    expect(mayAnswerAlone({ approvalMode: "full", command: ["echo", "hello"] })).toBe(true);
  });
});

describe("an ACP agent that answers its own permission requests", () => {
  it("answers when the agent's own hook says so", () => {
    expect(acpMayAnswerAlone({ agentSaysAlone: true, fullAuto: false, approvalMode: "full", isQuestion: false, rawInput: { command: "echo hi" } })).toBe(true);
  });

  it("answers when the turn runs at Full access with no explicit level", () => {
    expect(acpMayAnswerAlone({ agentSaysAlone: false, fullAuto: true, approvalMode: undefined, isQuestion: false, rawInput: { command: "echo hi" } })).toBe(true);
  });

  it("never answers when neither the hook nor the turn says the turn is at Full access", () => {
    expect(acpMayAnswerAlone({ agentSaysAlone: false, fullAuto: false, approvalMode: undefined, isQuestion: false, rawInput: { command: "echo hi" } })).toBe(false);
    // An explicit level that is not Full access is not Full access, even with fullAuto.
    expect(acpMayAnswerAlone({ agentSaysAlone: false, fullAuto: true, approvalMode: "ask", isQuestion: false, rawInput: { command: "echo hi" } })).toBe(false);
  });

  it("lets the agent's own hook decide at its own levels, not only at Full access", () => {
    // An agent that says it may answer a request alone knows which of its requests that
    // is: a file edit inside the turn's folder at Auto-accept edits, for one. The hook
    // has already decided that, so the shared gate must not narrow it to Full access.
    expect(acpMayAnswerAlone({ agentSaysAlone: true, fullAuto: false, approvalMode: "edits", isQuestion: false, rawInput: { kind: "edit", locations: [{ path: "/work/notes.md" }] } })).toBe(true);
  });

  it("never answers a question", () => {
    expect(acpMayAnswerAlone({ agentSaysAlone: true, fullAuto: true, approvalMode: undefined, isQuestion: true, rawInput: { command: "echo hi" } })).toBe(false);
  });

  it("reads the command under either spelling an agent uses", () => {
    bindSafetyFloor(() => ON, undefined, HOST);
    expect(acpMayAnswerAlone({ agentSaysAlone: true, fullAuto: true, approvalMode: undefined, isQuestion: false, rawInput: { CommandLine: "rm -rf ~" } })).toBe(false);
    expect(acpMayAnswerAlone({ agentSaysAlone: true, fullAuto: true, approvalMode: undefined, isQuestion: false, rawInput: { command: "rm -rf ~" } })).toBe(false);
    expect(acpMayAnswerAlone({ agentSaysAlone: true, fullAuto: true, approvalMode: undefined, isQuestion: false, rawInput: { CommandLine: "echo hi" } })).toBe(true);
  });
});
