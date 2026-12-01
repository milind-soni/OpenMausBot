// The shared setup points HOME at a throwaway dir, so these write ~/.gemini/oauth_creds.json there.
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { geminiAuthMethod, geminiIsAuthenticated } from "./gemini.ts";

const geminiDir = join(homedir(), ".gemini");
const credsPath = join(geminiDir, "oauth_creds.json");
const METHODS = [{ id: "oauth-personal" }, { id: "gemini-api-key" }, { id: "vertex-ai" }];

describe("gemini auth detection", () => {
  afterEach(() => {
    rmSync(geminiDir, { recursive: true, force: true });
  });

  it("counts an API key with no sign-in file present", () => {
    expect(geminiIsAuthenticated({ GEMINI_API_KEY: "AIza..." })).toBe(true);
    expect(geminiIsAuthenticated({ GOOGLE_API_KEY: "AIza..." })).toBe(true);
  });

  it("rejects blank API keys", () => {
    expect(geminiIsAuthenticated({ GEMINI_API_KEY: "  ", GOOGLE_API_KEY: "\t" })).toBe(false);
  });

  it("reads as signed out with no key and no sign-in file", () => {
    expect(geminiIsAuthenticated({})).toBe(false);
  });

  it.skipIf(process.platform === "win32")("counts the CLI's own sign-in file by its presence alone, never opening it", () => {
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(credsPath, "not for this app to read");
    chmodSync(credsPath, 0o000);
    expect(geminiIsAuthenticated({})).toBe(true);
    chmodSync(credsPath, 0o600);
  });
});

describe("the auth method a Gemini session sends", () => {
  afterEach(() => {
    rmSync(geminiDir, { recursive: true, force: true });
  });

  it("is a key method only when that key is set", () => {
    expect(geminiAuthMethod(METHODS, { GEMINI_API_KEY: "AIza..." })).toBe("gemini-api-key");
    expect(geminiAuthMethod(METHODS, { GOOGLE_API_KEY: "AIza..." })).toBe("vertex-ai");
    expect(geminiAuthMethod(METHODS, { GEMINI_API_KEY: " " })).toBeNull();
  });

  it("is the CLI's own Google sign-in only when the CLI stored one, so a turn never starts a browser sign-in", () => {
    expect(geminiAuthMethod(METHODS, {})).toBeNull();
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(credsPath, "{}");
    expect(geminiAuthMethod(METHODS, {})).toBe("oauth-personal");
    expect(geminiAuthMethod([{ id: "gemini-api-key" }], {})).toBeNull();
    expect(geminiAuthMethod([], { GEMINI_API_KEY: "AIza..." })).toBeNull();
  });
});
