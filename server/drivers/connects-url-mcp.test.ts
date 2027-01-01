// For which AIs the app's own try of a URL server's address says anything: only those that reach it by the app's own plain connection.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { AnyProviderDriver, ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { GeminiAgentDriver } from "./acp/gemini.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { MuseCodeDriver } from "./muse-code.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";
import { PiDriver } from "./pi.ts";

const PROXY = "http://proxy.example.test:3128";
const created: ProviderInstance[] = [];
let home: string;
beforeEach(() => {
  ensureDirs();
  home = mkdtempSync(join(tmpdir(), "omb-connects-"));
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) vi.stubEnv(name, "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const instance of created.splice(0)) await instance.dispose();
  await removeTempDir(home);
});

async function connectsOf(driver: AnyProviderDriver, environment: Record<string, string> = {}, config: object = {}) {
  const instance = await driver.create({
    instanceId: `connects-${driver.driverKind}`, displayName: "Connects", enabled: true,
    environment: { HOME: home, CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi"), ...environment },
    config: { ...driver.defaultConfig(), ...config },
  });
  created.push(instance);
  return instance.adapter.connectsUrlMcp?.("wiki", { type: "http", url: "https://wiki.example.test/mcp", headers: {} });
}
function save(folder: string, name: string, text: string) {
  mkdirSync(join(home, folder), { recursive: true });
  writeFileSync(join(home, folder, name), text);
}

it("is said of Codex, Pi and API models, and not of an AI that connects itself or may have a proxy of its own", async () => {
  for (const driver of [CodexDriver, PiDriver, OpenAICompatDriver]) expect(await connectsOf(driver), driver.driverKind).toBe(true);
  for (const driver of [GeminiAgentDriver, MuseCodeDriver]) expect(await connectsOf(driver), driver.driverKind).toBeUndefined();
  expect(await connectsOf(ClaudeDriver), "before a turn waited for the server in vain").toBe(false);
  expect(await connectsOf(OpenAICompatDriver, {}, { tools: false })).toBeUndefined();
});

it("is not so through a proxy the app or that AI is given", async () => {
  expect(await connectsOf(CodexDriver, { HTTPS_PROXY: PROXY })).toBe(false);
  expect(await connectsOf(PiDriver, { HTTPS_PROXY: PROXY })).toBe(false);
  vi.stubEnv("HTTPS_PROXY", PROXY);
  for (const driver of [CodexDriver, PiDriver, OpenAICompatDriver]) expect(await connectsOf(driver), driver.driverKind).toBe(false);
  expect(await connectsOf(PiDriver, { HTTPS_PROXY: "" }), "its mounts still get the app's proxy").toBe(false);
});

it("is not so with a proxy in Pi's settings, nor for a server Codex's own config.toml names", async () => {
  save(".pi", "settings.json", JSON.stringify({ httpProxy: PROXY }));
  expect(await connectsOf(PiDriver)).toBe(false);
  save(".codex", "config.toml", '[mcp_servers.other]\nurl = "https://wiki.example.test/mcp"\n');
  expect(await connectsOf(CodexDriver)).toBe(true);
  save(".codex", "config.toml", '[mcp_servers.wiki]\nurl = "https://wiki.example.test/mcp"\n');
  expect(await connectsOf(CodexDriver)).toBe(false);
});
