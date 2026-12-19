import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { describe, expect, it, vi } from "vitest";
import { CodexDriver, codexNativeIncomingLogMessage } from "./codex.ts";
import { CodexRpcError, codexInvalidEncryptedContent, codexResumeRebuild, codexUserError } from "./codex-errors.ts";
import { FAKE_CLI } from "../testing/codex-driver-turns.ts";

vi.mock("./codex-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./codex-release.ts")>(),
  readLatestCodexRelease: async () => "0.156.1",
}));

// The turn tests on the fake CLI are in codex-turns.test.ts and its numbered siblings.
describe("CodexDriver.decodeConfig", () => {
  it("makes plan/provider failures actionable without changing billing", () => {
    expect(codexUserError("provider_not_configured", "own")).toContain("Continue with ChatGPT");
    expect(codexUserError("provider_not_configured", "plan")).toContain("API billing will not be used");
    expect(codexUserError("x".repeat(500) + "subscription_sharing_usage_limit_exceeded", "plan")).toMatch(/^subscription_sharing_usage_limit_exceeded:/);
    const refusal = "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.";
    expect(codexUserError(refusal, "plan")).toBe("This model isn't available on your ChatGPT plan, so it's now hidden from this account's model list. Pick another model.");
    expect(codexUserError(refusal, "own")).toBe(refusal);
    expect(() => CodexDriver.decodeConfig({ authMode: "chatgpt-plan", managed: {} })).toThrow("cannot be combined");
  });
  it("keeps direct API configuration and refuses mixed authentication modes", () => {
    expect(CodexDriver.decodeConfig({ endpoint: { url: "https://gateway.example/v1", models: ["gateway-model"] } }))
      .toMatchObject({ endpoint: { url: "https://gateway.example/v1", models: ["gateway-model"] } });
    expect(() => CodexDriver.decodeConfig({ endpoint: { url: "http://gateway.example/v1", models: ["m"] } })).toThrow();
    expect(() => CodexDriver.decodeConfig({ authMode: "chatgpt-plan", endpoint: { url: "https://gateway.example", models: ["m"] } })).toThrow();
    expect(() => CodexDriver.decodeConfig({ managed: {}, endpoint: {} })).toThrow();
  });
  it("defaults to the codex binary with fullAuto off", () => {
    expect(CodexDriver.decodeConfig({})).toEqual({ cli: "codex", fullAuto: false });
    expect(CodexDriver.decodeConfig(undefined)).toEqual({ cli: "codex", fullAuto: false });
    expect(CodexDriver.decodeConfig({ fullAuto: true }).fullAuto).toBe(true);
    expect(CodexDriver.decodeConfig({ fullAuto: "yes" }).fullAuto).toBe(false);
  });

  it("allows Company endpoints over HTTPS, and over HTTP only on loopback", () => {
    expect(CodexDriver.decodeConfig({ managed: { url: "https://company.example/v1", models: ["m"] } }))
      .toMatchObject({ managed: { url: "https://company.example/v1", models: ["m"] } });
    expect(CodexDriver.decodeConfig({ managed: { url: "http://127.0.0.1:1/v1", models: ["m"] } }))
      .toMatchObject({ managed: { url: "http://127.0.0.1:1/v1" } });
    expect(CodexDriver.decodeConfig({ managed: { url: "http://localhost:1/v1", models: ["m"] } }))
      .toMatchObject({ managed: { url: "http://localhost:1/v1" } });
    expect(() => CodexDriver.decodeConfig({ managed: { url: "http://company.example/v1", models: ["m"] } }))
      .toThrow("Invalid Company Codex endpoint.");
  });
});

describe("codex encrypted-content errors", () => {
  it("recognizes invalid_encrypted_content in error messages, details, and RPC data", () => {
    expect(codexInvalidEncryptedContent({ message: `${"a".repeat(450)} invalid_encrypted_content` })).toBe(true);
    expect(codexInvalidEncryptedContent({
      message: "Bad Request",
      additionalDetails: "The encrypted content for item rs_0123 could not be verified. Reason: Encrypted content could not be decrypted or parsed.",
    })).toBe(true);
    expect(codexInvalidEncryptedContent(new CodexRpcError({ code: -32600, message: "request failed", data: { code: "invalid_encrypted_content" } }))).toBe(true);
    expect(codexInvalidEncryptedContent({ message: "encrypted file upload failed" })).toBe(false);
  });

  it("rebuilds from the chat when thread/resume rejects encrypted reasoning content", () => {
    const rpc = new CodexRpcError({ code: -32600, message: "invalid_encrypted_content: could not verify item" });
    expect(codexResumeRebuild(rpc, "thr_1", "History\nUser: hi")).toEqual({ busy: false });
    expect(codexResumeRebuild(new Error("invalid_encrypted_content"), "thr_1", "History\nUser: hi")).toBeNull();
  });
});

describe("Codex native diagnostic sanitization", () => {
  it("omits a late config/read response even after its pending promise timed out", () => {
    const late = {
      jsonrpc: "2.0",
      id: 17,
      result: { config: { mcp_servers: { example: { env: { LABEL: "late-innocuous-secret" } } } } },
    };
    const logged = codexNativeIncomingLogMessage(late, new Set([17]));
    expect(logged).toEqual({ jsonrpc: "2.0", id: 17, result: "[effective config omitted]" });
    expect(JSON.stringify(logged)).not.toContain("late-innocuous-secret");
    expect(codexNativeIncomingLogMessage({
      jsonrpc: "2.0",
      id: 17,
      error: { code: -1, message: "secret-bearing provider error" },
    }, new Set([17]))).toEqual({
      jsonrpc: "2.0",
      id: 17,
      error: "[config/read error omitted]",
    });
  });
});

// The fake must report what codex-cli 0.160.1's config/read does, or a test pins a policy the driver never meets.
describe("fake app-server shell policy", () => {
  const readPolicy = async (args: string[], policy: unknown) => {
    const child = spawn(process.execPath, [FAKE_CLI, "app-server", ...args], {
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("FAKE_CODEX_"))), FAKE_CODEX_SHELL_ENVIRONMENT_POLICY: JSON.stringify(policy) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      const lines = createInterface({ input: child.stdout });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "config/read", params: { includeLayers: false } })}\n`);
      for await (const line of lines) {
        const frame = JSON.parse(line);
        if (frame.id === 1) return frame.result.config.shell_environment_policy;
      }
    } finally {
      child.kill();
    }
  };

  it("lets a `-c exclude` override drop the lower layers' filters but keep their include_only", async () => {
    const policy = await readPolicy(["-c", 'shell_environment_policy.exclude=["OPENMAUSBOT_CHATGPT_TOKEN"]'],
      { filters: { "USER_SECRET_*": "exclude" }, include_only: ["PATH", "HOME"] });
    expect(policy).toMatchObject({ exclude: ["OPENMAUSBOT_CHATGPT_TOKEN"], filters: null, include_only: ["PATH", "HOME"] });
    expect(await readPolicy([], { filters: { "USER_SECRET_*": "exclude" } })).toMatchObject({ exclude: null, filters: { "USER_SECRET_*": "exclude" } });
  });
});

