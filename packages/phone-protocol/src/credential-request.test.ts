import { describe, expect, it } from "vitest";

import {
  CREDENTIAL_TARGETS,
  PROVIDER_CREDENTIAL_TARGETS,
  credentialConfigPatch,
  credentialIsConfigured,
  credentialResumeOutcome,
  credentialSaveRequest,
  desktopCredentialSlot,
  isConfigCredentialTarget,
  isCredentialTargetId,
  isPendingCredentialRequest,
  isProviderCredentialTarget,
  type ConfigCredentialTargetId,
  type CredentialTargetId,
} from "./credential-request.ts";

const TARGETS = Object.keys(CREDENTIAL_TARGETS) as CredentialTargetId[];

describe("a credential target id", () => {
  it("is only one of the names the contract declares, never a name it inherits", () => {
    for (const id of TARGETS) expect(isCredentialTargetId(id), id).toBe(true);
    for (const value of ["", "toString", "constructor", "hasOwnProperty", "__proto__", "OPENAIAPIKEY", "openaiApiKey ", 7, null, undefined, {}, ["openaiApiKey"]]) {
      expect(isCredentialTargetId(value), String(value)).toBe(false);
    }
  });

  it("sends the 1Password token to Logins and every other key to the settings file", () => {
    expect(credentialSaveRequest("onePasswordToken", "ops_1")).toEqual({ path: "/api/logins/1password", method: "POST", body: { token: "ops_1" } });
    expect(credentialSaveRequest("openaiApiKey", "sk-1")).toMatchObject({ path: "/api/config", method: "PUT" });
  });

  it("keeps the 1Password token out of the settings file and out of the provider list", () => {
    expect(isConfigCredentialTarget("onePasswordToken")).toBe(false);
    expect(desktopCredentialSlot("onePasswordToken")).toBeNull();
    expect(isProviderCredentialTarget("onePasswordToken")).toBe(false);
    for (const id of PROVIDER_CREDENTIAL_TARGETS) {
      expect(isProviderCredentialTarget(id), id).toBe(true);
      expect(isConfigCredentialTarget(id), id).toBe(true);
    }
  });
});

describe("a key the person saved", () => {
  it("reads back as configured for every key the settings file holds", () => {
    const ids = TARGETS.filter(isConfigCredentialTarget) as ConfigCredentialTargetId[];
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(credentialIsConfigured({}, id), id).toBe(false);
      expect(credentialIsConfigured(credentialConfigPatch(id, "value"), id), id).toBe(true);
    }
  });
});

describe("a credit request's card", () => {
  const card = (secret: Record<string, unknown> = {}) => ({ kind: "secret", secret: { target: "openaiApiKey", ...secret }, from: { botId: "bot-a" } });

  it("is pending only while it names the same target and nobody has settled it", () => {
    expect(isPendingCredentialRequest(card(), "openaiApiKey", "bot-a", false)).toBe(true);
    for (const settled of ["provided", "dismissed", "superseded"]) {
      expect(isPendingCredentialRequest(card({ [settled]: true }), "openaiApiKey", "bot-a", false), settled).toBe(false);
    }
    expect(isPendingCredentialRequest(card(), "anthropicApiKey", "bot-a", false)).toBe(false);
    expect(isPendingCredentialRequest({ kind: "text" }, "openaiApiKey", "bot-a", false)).toBe(false);
  });

  it("belongs to the bot that asked only in a room", () => {
    expect(isPendingCredentialRequest(card(), "openaiApiKey", "bot-b", false)).toBe(true);
    expect(isPendingCredentialRequest(card(), "openaiApiKey", "bot-a", true)).toBe(true);
    expect(isPendingCredentialRequest(card(), "openaiApiKey", "bot-b", true)).toBe(false);
  });
});

describe("resuming a card", () => {
  it("has an outcome only while it settled exactly one way", () => {
    expect(credentialResumeOutcome({ provided: true })).toBe("provided");
    expect(credentialResumeOutcome({ dismissed: true })).toBe("dismissed");
    expect(credentialResumeOutcome({})).toBeNull();
    expect(credentialResumeOutcome({ provided: true, dismissed: true })).toBeNull();
    expect(credentialResumeOutcome({ provided: "yes" })).toBeNull();
  });
});
