// Every process here is an offline fake `copilot` in a disposable HOME: no real Copilot CLI, no GitHub call, no credentials.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceSignInLink, deviceSignInPrompt, isDeviceSignInCode } from "../../../shared/device-sign-in.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { copilotSignedIn, CopilotAgentDriver, describeCopilotAccountError } from "./copilot.ts";

const CODE = "ABCD-1234";
const PAGE = "https://github.com/login/device";
// What Copilot CLI 1.0.103, 1.0.106 and 1.0.129 print on a server with no browser and no clipboard: the first two lines
// on stdout, the others on stderr, in either order.
const printed = (page: string, code = CODE) => [
  `Failed to copy to clipboard. Please visit ${page} and enter the code ${code} manually.`,
  `To authenticate, visit ${page} and enter code ${code}`,
  "Waiting for authorization...",
  `Failed to open browser. Please visit ${page} and enter the code ${code} manually.`,
  "",
].join("\n");

describe("GitHub Copilot device prompt", () => {
  it("reads GitHub's page and the code from the one line that has both", () => {
    expect(deviceSignInPrompt("copilot", printed(PAGE))).toEqual({ authorizationUrl: PAGE, userCode: CODE });
    expect(deviceSignInPrompt("copilot", printed("https://octo-corp.ghe.com/login/device")))
      .toEqual({ authorizationUrl: "https://octo-corp.ghe.com/login/device", userCode: CODE });
  });

  it("waits for the line to arrive whole", () => {
    expect(deviceSignInPrompt("copilot", `To authenticate, visit ${PAGE} and enter code ABCD-1234`)).toBeNull();
  });

  it.each([
    "http://github.com/login/device",
    "https://github.com.evil.test/login/device",
    "https://evilgithub.com/login/device",
    "https://gist.github.com/login/device",
    "https://user@github.com/login/device",
    "https://github.com:8443/login/device",
    "https://github.com/login/device#token",
    "https://github.com/login/device?user_code=ABCD-1234",
    "https://github.com/login/oauth/authorize",
    "https://ghe.com/login/device",
    "https://a.b.ghe.com/login/device",
  ])("never turns another page into a sign-in link: %s", (page) => {
    expect(deviceSignInPrompt("copilot", printed(page))).toBeNull();
    expect(deviceSignInLink("copilot", page, CODE)).toBeNull();
  });

  it("knows a code from other output", () => {
    expect(isDeviceSignInCode("copilot", CODE)).toBe(true);
    for (const other of ["manually.", "ABCD1234", "abcd-1234", "gho_FIXTURE", ""]) expect(isDeviceSignInCode("copilot", other)).toBe(false);
    expect(deviceSignInPrompt("copilot", printed(PAGE, "not-a-code"))).toBeNull();
  });
});

/** A stand-in for Copilot CLI 1.0.106 with no keychain. `login` prints the prompt and keeps the login in config.json only
 * when settings.json allows it; FAKE_MODE=denied is a declined sign-in. `--acp` answers session/new by that file. */
const FAKE_COPILOT = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const home = process.env.COPILOT_HOME || join(process.env.HOME, ".copilot");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("GitHub Copilot CLI 1.0.106."); process.exit(0); }
const read = (name) => { try { return JSON.parse(readFileSync(join(home, name), "utf8").replace(/^\\/\\/.*$/gm, "")); } catch { return {}; } };
appendFileSync(join(process.env.HOME, "calls.jsonl"), JSON.stringify({ args }) + "\\n");
if (args[0] === "login") {
  process.stderr.write("Failed to copy to clipboard. Please visit ${PAGE} and enter the code ${CODE} manually.\\n");
  process.stdout.write("To authenticate, visit ${PAGE} and enter code ${CODE}\\nWaiting for authorization...\\n");
  setTimeout(() => {
    if (process.env.FAKE_MODE === "denied") { process.stderr.write("Login failed: Error: denied token=secret\\n"); process.exit(1); }
    if (read("settings.json").storeTokenPlaintext !== true) { process.stderr.write("Login succeeded, but the token was not saved. Install a system keychain or rerun login and accept plaintext storage.\\n"); process.exit(1); }
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), "// This file is managed automatically.\\n" + JSON.stringify({ ...read("config.json"), authTokens: { fixture: {} } }), { mode: 0o600 });
    process.exit(0);
  }, 80);
} else {
  let buffer = "";
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    for (let at; (at = buffer.indexOf("\\n")) >= 0; buffer = buffer.slice(at + 1)) {
      const { id, method } = JSON.parse(buffer.slice(0, at));
      const answer = method === "initialize" ? { result: { protocolVersion: 1 } }
        : read("config.json").authTokens ? { result: { sessionId: "s", configOptions: [{ id: "model", category: "model", type: "select", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] }] } }
        : { error: { code: -32000, message: "Authentication required" } };
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...answer }) + "\\n");
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
`;

const onServer = (platform: NodeJS.Platform, desktop: boolean) => {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  vi.stubEnv("OMB_DESKTOP_PARENT", desktop ? "1" : "");
};

describe.skipIf(process.platform === "win32")("GitHub Copilot sign-in from Settings", () => {
  let home: string;
  let instances: ProviderInstance[];
  const cli = () => join(home, "copilot.cjs");
  const file = (name: string) => join(home, ".copilot", name);
  const env = (mode = "success") => ({ HOME: home, USERPROFILE: home, COPILOT_HOME: "", FAKE_MODE: mode, COPILOT_GITHUB_TOKEN: "" });
  const copilot = async (mode?: string) => {
    const instance = await CopilotAgentDriver.create({
      instanceId: "githubCopilot", displayName: "GitHub Copilot", enabled: true,
      config: CopilotAgentDriver.decodeConfig({ cli: cli() }), environment: env(mode),
    });
    instances.push(instance);
    return instance;
  };
  const ended = async (instance: ProviderInstance) => {
    const start = await instance.startAuthentication!();
    expect(start).toMatchObject({ phase: "waiting", authorizationUrl: PAGE, userCode: CODE });
    await expect.poll(async () => (await instance.getAuthentication!(start.flowId!)).phase, { timeout: 8_000 }).not.toBe("waiting");
    return instance.getAuthentication!(start.flowId!);
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "omb-copilot-device-"));
    instances = [];
    writeFileSync(cli(), FAKE_COPILOT);
    chmodSync(cli(), 0o755);
    onServer("linux", false);
  });
  afterEach(async () => {
    await Promise.all(instances.map((instance) => instance.dispose()));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeTempDir(home);
  });

  it("lets the CLI keep its login without a keychain, and confirms it at once though it was just seen signed out", async () => {
    expect(await copilotSignedIn({ ...process.env, ...env() }, { cli: cli() }, 8_000)).toBe(false);
    const instance = await copilot();
    expect(await ended(instance)).toMatchObject({ phase: "succeeded" });
    expect(JSON.parse(readFileSync(file("settings.json"), "utf8"))).toEqual({ storeTokenPlaintext: true });
    expect(statSync(file("settings.json")).mode & 0o777).toBe(0o600);
    // Copilot CLI 1.0.106 would otherwise write it in its first session, where a bot box binds the file, and exit.
    expect(readFileSync(file("config.json"), "utf8")).toMatch(/"firstLaunchAt":"\d{4}-/);
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
  });

  it("keeps the settings and comments already in settings.json", async () => {
    mkdirSync(join(home, ".copilot"));
    writeFileSync(file("settings.json"), '// Mine.\n{ "model": "gpt-5.6-luna", "storeTokenPlaintext": false }\n');
    expect(await ended(await copilot())).toMatchObject({ phase: "succeeded" });
    const text = readFileSync(file("settings.json"), "utf8");
    expect(text).toMatch(/^\/\/ Mine\.\n/);
    expect(JSON.parse(text.slice(text.indexOf("{")))).toEqual({ model: "gpt-5.6-luna", storeTokenPlaintext: true });
  });

  it("keeps the first launch and accounts config.json already has", async () => {
    mkdirSync(join(home, ".copilot"));
    writeFileSync(file("config.json"), '// This file is managed automatically.\n{ "firstLaunchAt": "2026-01-01T00:00:00.000Z", "loggedInUsers": ["fixture"] }\n');
    expect(await ended(await copilot())).toMatchObject({ phase: "succeeded" });
    const text = readFileSync(file("config.json"), "utf8");
    expect(JSON.parse(text.slice(text.indexOf("{")))).toMatchObject({ firstLaunchAt: "2026-01-01T00:00:00.000Z", loggedInUsers: ["fixture"] });
  });

  it.each(["{ not json", "[]"])("leaves a settings.json it cannot read alone, and starts no login: %s", async (text) => {
    mkdirSync(join(home, ".copilot"));
    writeFileSync(file("settings.json"), text);
    const instance = await copilot();
    await expect(instance.startAuthentication!()).rejects.toThrow("settings on this server could not be read or changed");
    expect(readFileSync(file("settings.json"), "utf8")).toBe(text);
    expect(existsSync(join(home, "calls.jsonl"))).toBe(false);
  });

  it("reports a declined sign-in in its own words, never the CLI's", async () => {
    const status = await ended(await copilot("denied"));
    expect(status).toMatchObject({ phase: "failed", message: "GitHub sign-in was declined in the browser. Start sign-in again to try once more." });
  });

  it("is offered on a Linux server only: a computer with a keychain keeps its terminal sign-in and settings", async () => {
    expect(describeCopilotAccountError("invalid_credentials")).toContain("Settings → AI → Providers");
    for (const [platform, desktop] of [["linux", true], ["darwin", false]] as const) {
      onServer(platform, desktop);
      expect((await copilot()).startAuthentication, `${platform} ${desktop}`).toBeUndefined();
      expect(describeCopilotAccountError("invalid_credentials")).toContain("copilot login");
    }
    expect(existsSync(file("settings.json"))).toBe(false);
  });
});
