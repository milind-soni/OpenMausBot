import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs, NATIVE_DIR } from "../config.ts";
import { startupModelCachePath } from "../startup-model-catalog.ts";
import { recentTurnStarts } from "../perf/turn-starts.ts";
import { TurnNotStartedError, type ProviderInstance } from "../contracts.ts";
import { setNativeSkillEnabled } from "../native-skill-choices.ts";
import { formatQuestionAnswers } from "../../shared/ask-question.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { agy16, type AgyUpdate, CHILD_A, expectSubagentOutcomes } from "../testing/antigravity-subagents.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { lightModelFor } from "../suggested-reply/light-model.ts";
import * as procs from "../procs.ts";
import { botBox } from "../bot-box/box.ts";
import { dialRelay, openBoxRelay } from "../bot-box/relay.ts";
import * as envPath from "../env-path.ts";
import * as managedRuntime from "./antigravity-runtime.ts";
import {
  ANTIGRAVITY_AUTH_PREFIX,
  AntigravityAcpClient,
  antigravityPastedCallbackUrl,
  antigravityProfileAuthenticated,
  antigravityProfileDirectory,
  authorizationUrlFromLine,
  catalogFromAntigravityConfigOptions,
  isValidAntigravityInitializeResult,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
  probeAntigravityModels,
  validateAntigravityCallbackUrl,
  validateAntigravityRuntime,
} from "./antigravity-acp.ts";
import { AntigravityAuthController } from "./antigravity-auth.ts";
import { antigravityAgentsHome } from "./antigravity-agents-home.ts";
import {
  ANTIGRAVITY_RELEASE_VERSION,
  resolveAntigravityReleaseAsset,
} from "./antigravity-release.ts";
import { resolveAntigravityRuntime } from "./antigravity-runtime.ts";
import * as antigravityTemp from "./antigravity-temp.ts";
import { VERIFICATION_TEMP_KEY, antigravityTempDir, sweepAntigravityTemp } from "./antigravity-temp.ts";
import {
  AntigravityDriver,
  ANTIGRAVITY_WAIT_NOTE,
  STATIC_ANTIGRAVITY_MODELS,
  antigravityPermissionMode,
  normalizeAntigravityTurn,
} from "./antigravity.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-acp-cli.ts");
const FAKE_SIGNIN = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-antigravity-signin.ts");
const scratch: string[] = [];

/** `held`: the runtime answers nothing until the file `start` exists. */
function fakeRuntime(held = false): { directory: string; executable: string; harness: string; start: string } {
  const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-acp-"));
  scratch.push(directory);
  const executable = join(directory, "fake-antigravity.ts");
  const harness = join(directory, process.platform === "win32" ? "localharness_external.exe" : "localharness_external");
  const start = join(directory, "start");
  copyFileSync(FAKE_ACP, executable);
  if (held) {
    writeFileSync(executable, `#!/usr/bin/env node
import { existsSync } from 'node:fs';
const poll = setInterval(() => {
  if (!existsSync(${JSON.stringify(start)})) return;
  clearInterval(poll);
  void import(${JSON.stringify(pathToFileURL(FAKE_ACP).href)});
}, 20);
`);
  }
  copyFileSync(FAKE_ACP, harness);
  if (process.platform !== "win32") {
    chmodSync(executable, 0o755);
    chmodSync(harness, 0o755);
  }
  return { directory, executable, harness, start };
}

/** This process's timers keep their real pace until the returned function, once the model list's read has asked for
 * `model`, which never answers, moves them past the 15 s the read waits for it. */
function surveyClock(model: string): () => Promise<void> {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
  const requests = vi.spyOn(AntigravityAcpClient.prototype, "request");
  return async () => {
    await vi.waitFor(() => expect(requests).toHaveBeenCalledWith("session/set_config_option", expect.objectContaining({ value: model }), expect.any(Number)), 15_000);
    await vi.advanceTimersByTimeAsync(15_000);
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete process.env.FAKE_ACP_AUTH_METHOD;
  delete process.env.FAKE_ACP_MODELS;
  delete process.env.FAKE_ACP_MODES;
  delete process.env.FAKE_ACP_DUMP;
  delete process.env.FAKE_ACP_PAD_QUESTION_OPTION;
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

describe("official Antigravity catalog", () => {
  it("uses current Gemini 3.8 variants as the offline fallback", () => {
    expect(STATIC_ANTIGRAVITY_MODELS).toEqual({
      default: "gemini-3.8-flash",
      options: [
        {
          id: "gemini-3.8-flash",
          label: "Gemini 3.8 Flash",
          variants: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
      ],
    });
  });

  it("reads the authenticated account catalog from ACP config options", () => {
    const options = [{
      id: "model",
      type: "select",
      currentValue: "account-low",
      options: [
        { value: "account-high", name: "Account High" },
        { group: "More", options: [{ value: "account-low", name: "Account Low" }] },
      ],
    }, {
      id: "thinking_level",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    }];
    expect(catalogFromAntigravityConfigOptions(options, "missing")).toEqual({
      default: "account-low",
      options: [
        { id: "account-high", label: "Account High" },
        {
          id: "account-low",
          label: "Account Low",
          variants: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
      ],
    });
  });
});

describe("Antigravity sign-in lifecycle", () => {
  it("preserves failed setup errors until retry or external recovery, without reviving stale errors", async () => {
    if (!resolveAntigravityReleaseAsset()) return;
    const fake = fakeRuntime();
    const custom = join(fake.directory, "not-installed");
    const install = vi.spyOn(managedRuntime, "installAntigravityRuntime")
      .mockRejectedValueOnce(new Error("Antigravity initialization timed out: fixture failure"));
    const instance = await AntigravityDriver.create({
      instanceId: "failed-antigravity-install",
      displayName: "Antigravity fixture", enabled: true,
      config: { cli: custom, fullAuto: false },
      environment: {},
    });
    try {
      await expect(instance.installRuntime!()).rejects.toThrow("fixture failure");
      expect(await instance.snapshot()).toEqual({ state: "unavailable", reason: "Antigravity initialization timed out: fixture failure" });
      expect((await instance.snapshot()).reason).toContain("fixture failure");
      // A manual/shared install can recover without this instance retrying.
      copyFileSync(fake.executable, custom);
      if (process.platform !== "win32") chmodSync(custom, 0o755);
      expect((await instance.snapshot()).state).toBe("available");
      unlinkSync(custom);
      const unavailable = await instance.snapshot();
      expect(unavailable.state).toBe("unavailable");
      expect(unavailable.reason).not.toContain("fixture failure");
      install.mockRejectedValueOnce(new Error("Antigravity initialization timed out: fixture failure"));
      await expect(instance.installRuntime!()).rejects.toThrow("fixture failure");
      install.mockResolvedValueOnce({ executablePath: fake.executable, harnessPath: fake.harness, source: "managed", version: "1.1.1" });
      await instance.installRuntime!();
      expect((await instance.snapshot()).reason).not.toContain("fixture failure");
    } finally {
      await instance.dispose();
    }
  });

  it("signs out by forgetting only this account's stored Google sign-in", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const instanceId = "antigravity-sign-out";
    const profile = antigravityProfileDirectory(instanceId);
    const token = join(profile, "antigravity-acp", "acp_token.json");
    const other = join(antigravityProfileDirectory("antigravity-other"), "antigravity-acp", "acp_token.json");
    for (const file of [token, other]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "{}", { mode: 0o600 });
    }
    const instance = await AntigravityDriver.create({
      instanceId, displayName: "Antigravity", enabled: true,
      config: { cli: fake.executable, fullAuto: false },
      environment: { FAKE_ACP_AUTH_METHOD: "oauth-personal" },
    });
    try {
      expect((await instance.snapshot()).authenticated).toBe(true);
      expect(instance.signOut).toBeTypeOf("function");
      await instance.signOut!();
      expect(existsSync(token)).toBe(false);
      expect(existsSync(join(profile, "antigravity-acp", "settings.json"))).toBe(true);
      expect(existsSync(other)).toBe(true);
      expect((await instance.snapshot()).authenticated).toBe(false);
      await instance.signOut!();
    } finally {
      await instance.dispose();
      await removeTempDir(profile);
      await removeTempDir(antigravityProfileDirectory("antigravity-other"));
    }
  });

  it("uses the same discovered PATH for readiness and Google sign-in", async () => {
    const fake = fakeRuntime();
    const executable = join(fake.directory, process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par");
    copyFileSync(fake.executable, executable);
    if (process.platform !== "win32") chmodSync(executable, 0o755);
    vi.stubEnv("PATH", "");
    vi.spyOn(envPath, "augmentedPath").mockReturnValue(fake.directory);
    const authenticate = vi.spyOn(AntigravityAuthController.prototype, "start").mockResolvedValue({
      phase: "succeeded", flowId: null, authorizationUrl: null, expiresAt: null,
    });
    const instance = await AntigravityDriver.create({
      instanceId: "path-only-antigravity",
      displayName: "Antigravity fixture",
      enabled: true,
      config: { cli: "agy_acp_server" + (process.platform === "win32" ? ".exe" : ".par"), fullAuto: false },
      environment: { PATH: "" },
    });
    try {
      expect((await instance.snapshot()).state).toBe("available");
      await expect(instance.startAuthentication!()).resolves.toMatchObject({ phase: "succeeded" });
      expect(authenticate).toHaveBeenCalledWith(
        expect.objectContaining({ executablePath: executable }),
        expect.objectContaining({ environment: expect.objectContaining({ PATH: fake.directory }) }),
      );
    } finally {
      await instance.dispose();
    }
  });

  // Google's server announces the link on stderr, never stdout.
  it.each(["cancel", "provider failure"])("contains %s after handing the browser a sign-in URL", async (ending) => {
    const fake = fakeRuntime();
    const url = "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=fixture&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2F";
    writeFileSync(fake.executable, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'authenticate') {
    console.error(${JSON.stringify(ANTIGRAVITY_AUTH_PREFIX + url)});
    ${ending === "provider failure" ? `setTimeout(() => console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -1, message: 'Sign-in expired' } })), 100);` : ""}
  } else console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
});
`);
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({ instanceId: "auth-lifecycle", runtime, baseDir: fake.directory });
    const signedIn = vi.fn();
    const controller = new AntigravityAuthController(signedIn);
    try {
      const flow = await controller.start(runtime, profile);
      expect(flow.phase).toBe("waiting");
      if (ending === "cancel") controller.cancel();
      // Let rejected pending RPCs settle: Vitest must see no unhandled rejection.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await expect(controller.complete(flow.flowId!, "http://127.0.0.1:54321/?code=test&state=fixture"))
        .rejects.toThrow(/no longer active/u);
      expect(signedIn).not.toHaveBeenCalled();
    } finally {
      controller.cancel();
    }
  });

  it("delivers a redirect pasted from another computer to the runtime's own callback listener, and the sign-in finishes", async () => {
    const fake = fakeRuntime();
    writeFileSync(fake.executable, readFileSync(FAKE_SIGNIN));
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({ instanceId: "auth-pasted", runtime, baseDir: fake.directory });
    const signedIn = vi.fn();
    const controller = new AntigravityAuthController(signedIn);
    try {
      const flow = await controller.start(runtime, profile);
      const redirect = new URL(flow.authorizationUrl!).searchParams.get("redirect_uri")!;
      await controller.complete(flow.flowId!, `${redirect}?state=fixture&code=pasted`);
      expect(await antigravityProfileAuthenticated(profile)).toBe(true);
      expect(signedIn).toHaveBeenCalledOnce();
    } finally {
      controller.cancel();
    }
  });

  // A Cloud home runs the runtime in a bot box with its own network, where only the box's relay reaches its listener
  // (proved against a real box in antigravity-box.linux.test.ts); here the relay's box side runs in this process.
  it.skipIf(process.platform === "win32")("delivers the redirect through the box's relay when sign-in runs in a bot box, and closes the relay after", async () => {
    const fake = fakeRuntime();
    writeFileSync(fake.executable, readFileSync(FAKE_SIGNIN));
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({ instanceId: "auth-relayed", runtime, baseDir: fake.directory });
    const relay = await openBoxRelay(join(fake.directory, "relay.sock"));
    const inBox = dialRelay(relay.socketPath, 20);
    const reach = vi.spyOn(relay, "connect");
    vi.spyOn(botBox, "openRelay").mockResolvedValue(relay);
    const spawned = vi.spyOn(procs, "spawnCli");
    const controller = new AntigravityAuthController();
    try {
      const flow = await controller.start(runtime, profile);
      expect(spawned.mock.calls[0]![2]).toMatchObject({ box: { relay: relay.socketPath } });
      const redirect = new URL(new URL(flow.authorizationUrl!).searchParams.get("redirect_uri")!);
      await controller.complete(flow.flowId!, `${redirect.href}?state=fixture&code=pasted`);
      expect(reach).toHaveBeenCalledWith(Number(redirect.port));
      expect(await antigravityProfileAuthenticated(profile)).toBe(true);
      await vi.waitFor(() => expect(existsSync(relay.socketPath)).toBe(false));
    } finally {
      controller.cancel();
      inBox.close();
      relay.close();
    }
  });

  it("reports a sign-in Google finishes on its own, so the account's models are read", async () => {
    const fake = fakeRuntime();
    const url = "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=fixture&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2F";
    writeFileSync(fake.executable, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'authenticate') {
    console.error(${JSON.stringify(ANTIGRAVITY_AUTH_PREFIX + url)});
    setTimeout(() => console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })), 100);
  } else console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }));
});
`);
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({ instanceId: "auth-finishes", runtime, baseDir: fake.directory });
    let signedIn!: () => void;
    const reported = new Promise<void>((resolve) => { signedIn = resolve; });
    const controller = new AntigravityAuthController(() => signedIn());
    try {
      expect((await controller.start(runtime, profile)).phase).toBe("waiting");
      await expect(reported).resolves.toBeUndefined();
    } finally {
      controller.cancel();
    }
  });
});

describe("stopping the runtime before touching its files", () => {
  it.skipIf(process.platform === "win32")("waits through forced shutdown when the verified runtime ignores EOF and TERM", async () => {
    const fake = fakeRuntime();
    // Stays up after its input ends, so close() must go on to force it.
    writeFileSync(fake.executable, `#!/usr/bin/env node\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1 << 30);\nawait import(${JSON.stringify(pathToFileURL(FAKE_ACP).href)});\n`);
    const runtime = await resolveAntigravityRuntime(fake.executable);
    vi.stubEnv("FAKE_ACP_AGENT_NAME", "Google Antigravity");
    vi.stubEnv("FAKE_ACP_AGENT_VERSION", "1.5.7");
    vi.stubEnv("FAKE_ACP_AUTH_METHOD", "oauth-personal");
    const spawned = vi.spyOn(procs, "spawnCli");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const validated = validateAntigravityRuntime(runtime, "1.5.7");
      void validated.catch(() => {});
      await vi.waitFor(() => expect(spawned.mock.results[0]?.value.stdin.writableEnded).toBe(true), 15_000);
      // Five seconds to leave on its own, then five after TERM.
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      await expect(validated).resolves.toBeUndefined();
      expect(spawned.mock.results[0]!.value.signalCode).toBe("SIGKILL");
    } finally {
      vi.useRealTimers();
      await Promise.all(spawned.mock.results.map(({ value }) => procs.killCliTree(value, 0)));
    }
  }, 20_000);

  it("ends the runtime's input and lets it exit by itself before any forced stop", async () => {
    // On Windows a forced stop skips the runtime's cleanup of what it unpacked; its own exit removes them.
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({ instanceId: "graceful-close", runtime, baseDir: fake.directory });
    const client = new AntigravityAcpClient(runtime, profile, fake.directory);
    await client.initialize();
    const kill = vi.spyOn(procs, "killCliTree");
    client.close();
    expect(client.child.stdin?.writableEnded).toBe(true);
    expect(kill).not.toHaveBeenCalled();
    expect(await client.closeAndWait()).toBe(true);
    // Exit code 0 and no signal: not SIGTERM (POSIX) and not taskkill's 1.
    expect(client.child.exitCode).toBe(0);
    expect(client.child.signalCode).toBeNull();
  });

  it("validates a real fake runtime and waits for its process to close before returning", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    vi.stubEnv("FAKE_ACP_AGENT_NAME", "Google Antigravity");
    vi.stubEnv("FAKE_ACP_AGENT_VERSION", "1.5.7");
    vi.stubEnv("FAKE_ACP_AUTH_METHOD", "oauth-personal");
    let sawClose = false;
    const spawn = procs.spawnCli;
    const spawned = vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      const child = spawn(...args);
      child.once("close", () => { sawClose = true; });
      return child;
    });
    await validateAntigravityRuntime(runtime, "1.5.7");
    expect(spawned).toHaveBeenCalledTimes(1);
    expect(sawClose).toBe(true);
    const child = spawned.mock.results[0]!.value;
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it("closeAndWait resolves only once the process is gone, so a rename on Windows cannot hit a running executable", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({ instanceId: "close-and-wait", runtime, baseDir: fake.directory });
    const client = new AntigravityAcpClient(runtime, profile, fake.directory);
    await client.initialize();
    expect(client.child.exitCode).toBeNull();
    expect(await client.closeAndWait()).toBe(true);
    expect(client.child.exitCode !== null || client.child.signalCode !== null).toBe(true);
    expect(await client.closeAndWait(100)).toBe(true);
  });
});

describe("official Antigravity runtime", () => {
  it("pins Google's release metadata for this supported host", () => {
    const asset = resolveAntigravityReleaseAsset();
    if (!asset) return;
    expect(ANTIGRAVITY_RELEASE_VERSION).toBe("1.4.3");
    expect(asset.version).toBe(ANTIGRAVITY_RELEASE_VERSION);
    expect(asset.url).toMatch(/^https:\/\/dl\.google\.com\/agy-extensions\/releases\//u);
    expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(asset.archiveBytes).toBeGreaterThan(100_000_000);
  });

  it("publishes Google's official runtime for Intel Macs like the other Mac and PC builds", () => {
    const intelMac = resolveAntigravityReleaseAsset("darwin", "x64");
    expect(intelMac).toMatchObject({
      version: ANTIGRAVITY_RELEASE_VERSION,
      url: "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.3-darwin-x86_64.zip",
      sha256: "9392dbbdad7f0663dbfb5a0bf641297b0cf80d2ee9cd2d49a616bbbc7378731d",
      archiveBytes: 119_801_100,
    });
    expect(intelMac?.executable.name).toBe(resolveAntigravityReleaseAsset("darwin", "arm64")?.executable.name);
    expect(intelMac?.harness.name).toBe(resolveAntigravityReleaseAsset("darwin", "arm64")?.harness.name);
  });

  function testValidatesAcpInitializeResults() {
    const basePayload = {
      protocolVersion: 1,
      agentInfo: { name: "antigravity-acp", version: "1.1.1" },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: true },
        auth: { logout: true },
      },
      authMethods: [{ id: "oauth-personal" }],
    };

    expect(isValidAntigravityInitializeResult(basePayload, "agy_acp_server_1.1.1")).toBe(true);
    expect(isValidAntigravityInitializeResult(basePayload, "1.1.1")).toBe(true);

    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentInfo: { name: "antigravity-acp", version: "agy_acp_server_1.1.1" },
    }, "agy_acp_server_1.1.1")).toBe(true);

    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentInfo: { name: "Google Antigravity", version: "1.1.1" },
    }, "agy_acp_server_1.1.1")).toBe(true);

    expect(isValidAntigravityInitializeResult({ ...basePayload, protocolVersion: 2 }, "1.1.1")).toBe(false);

    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentInfo: { name: "rogue-agent", version: "1.1.1" },
    }, "1.1.1")).toBe(false);

    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentInfo: { name: "antigravity-acp", version: "2.0.0" },
    }, "1.1.1")).toBe(false);

    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentCapabilities: { loadSession: false, sessionCapabilities: { resume: true }, auth: { logout: true } },
    }, "1.1.1")).toBe(false);

    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      authMethods: [{ id: "api-key" }],
    }, "1.1.1")).toBe(false);

    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentInfo: { name: "antigravity-acp", version: 1 },
    }, "1.1.1")).toBe(false);
    expect(isValidAntigravityInitializeResult({
      ...basePayload,
      agentInfo: { name: "antigravity-acp", version: null },
    }, "1.1.1")).toBe(false);

    expect(isValidAntigravityInitializeResult(null, "1.1.1")).toBe(false);
    expect(isValidAntigravityInitializeResult(undefined, "1.1.1")).toBe(false);
  }

  it("validates ACP initialize results from official Antigravity releases", testValidatesAcpInitializeResults);

  // Captured from the SHA-256-pinned Google 1.4.3 Windows x64 binary, unauthenticated: optional operations are objects.
  const officialInitialize = {
    protocolVersion: 1,
    agentInfo: { name: "antigravity-acp", title: "Google Antigravity", version: "1.4.3" },
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { list: {}, resume: {} },
      auth: { logout: {} },
    },
    authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
  };

  it("accepts the official runtime's object-shaped capabilities", () => {
    expect(isValidAntigravityInitializeResult(officialInitialize, ANTIGRAVITY_RELEASE_VERSION)).toBe(true);
  });

  it.each([undefined, null, false, [], "true", 1])("rejects malformed operation capabilities: %j", (value) => {
    for (const capabilities of [
      { ...officialInitialize.agentCapabilities, sessionCapabilities: { resume: value } },
      { ...officialInitialize.agentCapabilities, auth: { logout: value } },
    ]) {
      expect(isValidAntigravityInitializeResult({ ...officialInitialize, agentCapabilities: capabilities }, ANTIGRAVITY_RELEASE_VERSION)).toBe(false);
    }
  });

  it("requires the official executable and harness as a pair", async () => {
    const fake = fakeRuntime();
    await expect(resolveAntigravityRuntime(fake.executable)).resolves.toMatchObject({
      executablePath: fake.executable,
      harnessPath: fake.harness,
      source: "override",
    });
    rmSync(fake.harness, { force: true });
    await expect(resolveAntigravityRuntime(fake.executable)).rejects.toMatchObject({
      message: expect.stringMatching(/localharness_external/u),
      status: 409,
    });
  });

  it.each([
    "agy.cmd",
    "C:\\Users\\Someone\\AppData\\Roaming\\npm\\agy.cmd",
    "C:\\Tools\\agy.exe",
    "C:\\Tools\\agy.bat",
    "C:\\Tools\\agy.ps1",
    "/opt/homebrew/bin/agy",
    "/Users/someone/.local/bin/agy",
  ])("takes the saved legacy CLI path %s for the CLI this app installs, never a Classic runtime on PATH", async (legacyPath) => {
    const fake = fakeRuntime();
    const officialExecutable = join(fake.directory, process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par");
    copyFileSync(fake.executable, officialExecutable);
    if (process.platform !== "win32") chmodSync(officialExecutable, 0o755);
    await expect(resolveAntigravityRuntime(legacyPath, { PATH: fake.directory }, fake.directory)).rejects.toThrow(/Google Antigravity CLI is not installed yet/);
  });

  it("preserves a valid explicitly selected official runtime even if named agy", async () => {
    const fake = fakeRuntime();
    const custom = join(fake.directory, "agy");
    copyFileSync(fake.executable, custom);
    if (process.platform !== "win32") chmodSync(custom, 0o755);
    await expect(resolveAntigravityRuntime(custom, { PATH: "" }, fake.directory))
      .resolves.toMatchObject({ executablePath: custom, source: "override" });
  });

  it("does not silently replace an unrecognized custom executable", async () => {
    const fake = fakeRuntime();
    await expect(resolveAntigravityRuntime(join(fake.directory, "custom-acp"), { PATH: "" }, fake.directory))
      .rejects.toThrow(/custom Antigravity ACP executable/);
  });

  it("atomically prepares one complete profile for concurrent callers", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profileDirectory = join(fake.directory, "profile");
    await Promise.all(Array.from({ length: 8 }, () => prepareAntigravityProfile({
      instanceId: "shared",
      runtime,
      baseEnv: {},
      profileDirectory,
    })));
    const acpDirectory = join(profileDirectory, "antigravity-acp");
    expect(JSON.parse(readFileSync(join(acpDirectory, "settings.json"), "utf8"))).toEqual({
      auth: { type: "oauth-personal" },
    });
    expect(readdirSync(join(acpDirectory, "omb-skills"))).toEqual([]);
    expect(readdirSync(join(profileDirectory, "omb-skills"))).toEqual([]);
    expect(readdirSync(acpDirectory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it.each(["antigravity-acp", "antigravity-acp/omb-skills", "omb-skills"])("refuses a link at %s during profile preparation", async (path) => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profileDirectory = join(fake.directory, "profile");
    const outside = join(fake.directory, "outside");
    const link = join(profileDirectory, path);
    mkdirSync(dirname(link), { recursive: true });
    mkdirSync(outside);
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    await expect(prepareAntigravityProfile({ instanceId: "linked-staging", runtime, baseEnv: {}, profileDirectory }))
      .rejects.toThrow("Antigravity staging path must be a real directory.");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("keeps the existing Google sign-in when the runtime version changes", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const input = { instanceId: "persistent", runtime, baseEnv: {}, baseDir: fake.directory };
    const before = await prepareAntigravityProfile(input);
    writeFileSync(before.tokenPath, '{"fixture":"existing-login"}', { mode: 0o600 });
    const after = await prepareAntigravityProfile({ ...input, runtime: { ...runtime, version: "new-version" } });
    expect(after.tokenPath).toBe(before.tokenPath);
    expect(readFileSync(after.tokenPath, "utf8")).toBe('{"fixture":"existing-login"}');
    expect(await antigravityProfileAuthenticated(after)).toBe(true);
  });

  it("discovers account models when the packaged runtime takes over five seconds to start", async () => {
    const fake = fakeRuntime(true);
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({
      instanceId: "slow-start", runtime, baseDir: fake.directory,
      baseEnv: { PATH: process.env.PATH, FAKE_ACP_AUTH_METHOD: "oauth-personal", FAKE_ACP_MODELS: "account-model" },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const probed = probeAntigravityModels({ runtime, profile, fallbackDefault: "account-model" });
    void probed.catch(() => {});
    await vi.advanceTimersByTimeAsync(5_500);
    vi.useRealTimers();
    writeFileSync(fake.start, "");
    await expect(probed).resolves.toMatchObject({ options: [{ id: "account-model" }] });
  }, 20_000);

  it("discovers thinking levels for every account model, not only the one a new session starts on", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const levels = [{ value: "low", name: "Low" }, { value: "high", name: "High" }];
    const profile = await prepareAntigravityProfile({
      instanceId: "thinking-levels", runtime, baseDir: fake.directory,
      baseEnv: {
        PATH: process.env.PATH,
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-flash,gemini-argon,gemini-plain",
        FAKE_ACP_VARIANTS: JSON.stringify({
          "gemini-flash": { id: "thought_level", currentValue: "low", options: levels },
          "gemini-argon": { id: "thought_level", currentValue: "high", options: levels },
        }),
      },
    });
    const variants = [{ id: "low", label: "Low" }, { id: "high", label: "High" }];
    await expect(probeAntigravityModels({ runtime, profile, fallbackDefault: "gemini-flash" })).resolves.toEqual({
      default: "gemini-flash",
      options: [
        { id: "gemini-flash", label: "gemini-flash", variants },
        { id: "gemini-argon", label: "gemini-argon", variants },
        { id: "gemini-plain", label: "gemini-plain" },
      ],
    });
  }, 20_000);

  it("offers Gemini 4 Neon from the account's own list with its thinking levels, keeping the bundled default", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const levels = [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }];
    const profile = await prepareAntigravityProfile({
      instanceId: "neon-catalog", runtime, baseDir: fake.directory,
      baseEnv: {
        PATH: process.env.PATH,
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-4-neon,gemini-3.8-flash",
        FAKE_ACP_VARIANTS: JSON.stringify({ "gemini-4-neon": { id: "thought_level", currentValue: "high", options: levels } }),
      },
    });
    const catalog = await probeAntigravityModels({ runtime, profile, fallbackDefault: "gemini-3.8-flash" });
    expect(catalog.default).toBe("gemini-3.8-flash");
    expect(catalog.options.find((option) => option.id === "gemini-4-neon")).toEqual({
      id: "gemini-4-neon", label: "gemini-4-neon", variants: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }],
    });
    await expect(probeAntigravityModels({ runtime, profile, fallbackDefault: "gemini-9-flash" })).resolves.toMatchObject({ default: "gemini-4-neon" });
  }, 20_000);

  it("isolates profiles by instance and strips ambient Google credentials", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const first = await prepareAntigravityProfile({
      instanceId: "work",
      runtime,
      baseEnv: { HOME: "/tmp/home", GEMINI_API_KEY: "must-not-leak", GOOGLE_API_KEY: "also-no" },
    });
    const second = await prepareAntigravityProfile({ instanceId: "personal", runtime, baseEnv: {} });
    expect(first.directory).not.toBe(second.directory);
    expect(first.environment.GEMINI_API_KEY).toBeUndefined();
    expect(first.environment.GOOGLE_API_KEY).toBeUndefined();
    expect(first.environment.GEMINI_HOME).toBe(first.directory);
    expect(first.environment.ANTIGRAVITY_HARNESS_PATH).toBe(fake.harness);
  });

  it("points TEMP on Windows at one stable folder per instance under DATA_DIR/tmp", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const input = {
      instanceId: "work",
      runtime,
      baseDir: fake.directory,
      platform: "win32" as const,
      baseEnv: { Temp: "C:\\Users\\ada\\AppData\\Local\\Temp", tmp: "C:\\Temp", PATH: process.env.PATH },
    };
    const first = await prepareAntigravityProfile(input);
    const again = await prepareAntigravityProfile(input);
    const expected = antigravityTempDir(fake.directory, "work");
    expect(first.tempDirectory).toBe(expected);
    expect(first.environment.TEMP).toBe(expected);
    expect(first.environment.TMP).toBe(expected);
    expect(Object.keys(first.environment).filter((key) => /^(?:temp|tmp)$/iu.test(key)).sort()).toEqual(["TEMP", "TMP"]);
    expect(statSync(expected).isDirectory()).toBe(true);
    expect(again.environment).toEqual(first.environment);
    expect(expected.startsWith(join(fake.directory, "tmp", "agy"))).toBe(true);
    expect(expected.startsWith(first.directory)).toBe(false);
    const other = await prepareAntigravityProfile({ ...input, instanceId: "personal" });
    expect(other.environment.TEMP).not.toBe(expected);
  });

  it("leaves TEMP alone on macOS and Linux", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    for (const platform of ["darwin", "linux"] as const) {
      const profile = await prepareAntigravityProfile({
        instanceId: "work", runtime, baseDir: fake.directory, platform, baseEnv: { TEMP: "/inherited", TMPDIR: "/inherited-dir" },
      });
      expect(profile.tempDirectory).toBeUndefined();
      expect(profile.environment.TEMP).toBe("/inherited");
      expect(profile.environment.TMPDIR).toBe("/inherited-dir");
    }
    expect(existsSync(join(fake.directory, "tmp"))).toBe(false);
  });

  it("clears what an earlier run of this instance left behind when the driver starts", async () => {
    ensureDirs();
    const instanceId = "antigravity-leftovers";
    // Owned by an ID no process can have, so it is certainly abandoned.
    const abandoned = join(antigravityTempDir(DATA_DIR, instanceId), `_MEI7ffffff02`);
    // And one a runtime verification left when its runtime would not stop.
    const verification = join(antigravityTempDir(DATA_DIR, VERIFICATION_TEMP_KEY), `_MEI7ffffff03`);
    for (const folder of [abandoned, verification]) {
      mkdirSync(join(folder, "google3"), { recursive: true });
      writeFileSync(join(folder, "google3", "payload.bin"), "unpacked");
    }
    const scheduled = vi.spyOn(antigravityTemp, "scheduleAntigravityTempSweep");
    const instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity fixture",
      enabled: true,
      config: { cli: join(DATA_DIR, "not-installed"), fullAuto: false },
      environment: {},
    });
    try {
      expect(scheduled).toHaveBeenCalledWith(instanceId);
      expect(scheduled).toHaveBeenCalledWith(VERIFICATION_TEMP_KEY);
      await sweepAntigravityTemp(instanceId);
      await sweepAntigravityTemp(VERIFICATION_TEMP_KEY);
      expect(existsSync(abandoned)).toBe(false);
      expect(existsSync(verification)).toBe(false);
    } finally {
      await instance.dispose();
    }
  });

  it("bounds model discovery with one deadline", async () => {
    const fake = fakeRuntime();
    const runtime = await resolveAntigravityRuntime(fake.executable);
    const profile = await prepareAntigravityProfile({
      instanceId: "slow-models",
      runtime,
      baseEnv: { ...process.env, FAKE_ACP_MODE: "hang-initialize" },
    });
    const started = Date.now();
    await expect(probeAntigravityModels({
      runtime,
      profile,
      fallbackDefault: STATIC_ANTIGRAVITY_MODELS.default,
      timeoutMs: 100,
    })).rejects.toThrow(/timed out/u);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("Antigravity OAuth validation", () => {
  const state = "state-123";
  const redirectUri = "http://127.0.0.1:8765/";
  const authorizationUrl = `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`;

  it("accepts only Google's exact loopback authorization request", () => {
    expect(ANTIGRAVITY_AUTH_PREFIX).toContain("authenticate the ACP server");
    expect(parseAntigravityAuthorizationUrl(authorizationUrl)).toEqual({ authorizationUrl, redirectUri, state });
    expect(() => parseAntigravityAuthorizationUrl(authorizationUrl.replace("accounts.google.com", "example.com"))).toThrow(/invalid/u);
    expect(() => parseAntigravityAuthorizationUrl(authorizationUrl.replace("127.0.0.1", "localhost"))).toThrow(/invalid/u);
  });

  it("reads the sign-in link from either announcement Google makes", () => {
    expect(authorizationUrlFromLine(`__OPENMAUS_ANTIGRAVITY_AUTH_URL__${JSON.stringify(authorizationUrl)}`))
      .toBe(authorizationUrl);
    expect(authorizationUrlFromLine(`${ANTIGRAVITY_AUTH_PREFIX}${authorizationUrl}`)).toBe(authorizationUrl);
  });

  it("ignores ordinary server logs, including ones quoting a link", () => {
    expect(authorizationUrlFromLine("I0905 11:02:06.473720 8283299200 main.py:80] Starting AGY ACP Server...")).toBeNull();
    expect(authorizationUrlFromLine(`I0905 credential_manager.py:553] ${ANTIGRAVITY_AUTH_PREFIX}${authorizationUrl}`)).toBeNull();
    expect(authorizationUrlFromLine("__OPENMAUS_ANTIGRAVITY_AUTH_URL__not-json")).toBeNull();
    expect(authorizationUrlFromLine("")).toBeNull();
  });

  it("ties a pasted remote callback to the active state and loopback port", () => {
    expect(validateAntigravityCallbackUrl(
      { redirectUri, state },
      `${redirectUri}?code=secret&state=${state}&iss=${encodeURIComponent("https://accounts.google.com")}`,
    ).searchParams.get("code")).toBe("secret");
    expect(() => validateAntigravityCallbackUrl(
      { redirectUri, state },
      `${redirectUri}?code=secret&state=wrong`,
    )).toThrow(/does not belong/u);
  });

  it("accepts a pasted bare code only together with this sign-in's state", () => {
    const pending = { redirectUri, state };
    expect(antigravityPastedCallbackUrl(pending, `4/0Asecret ${state}`))
      .toBe(`${redirectUri}?code=4%2F0Asecret&state=${state}`);
    expect(antigravityPastedCallbackUrl(pending, `${redirectUri}?code=pasted&state=${state}`))
      .toBe(`${redirectUri}?code=pasted&state=${state}`);
    // A bare code alone carries nothing that ties it to this sign-in.
    expect(() => antigravityPastedCallbackUrl(pending, "4/0Asecret")).toThrow(/does not identify this sign-in/u);
    expect(() => antigravityPastedCallbackUrl(pending, `4/0Asecret other-state`)).toThrow(/does not belong to this sign-in/u);
    expect(() => antigravityPastedCallbackUrl(pending, `4/0Asecret ${state} extra`)).toThrow(/full address/u);
    expect(() => antigravityPastedCallbackUrl(pending, "")).toThrow(/full address/u);
    expect(() => antigravityPastedCallbackUrl(pending, `4/0Asecret ${state} ${"&".repeat(2_100)}`)).toThrow(/full address/u);
    expect(() => antigravityPastedCallbackUrl(pending, "not a code; inject")).toThrow(/full address/u);
  });
});

describe("Antigravity driver over shared ACP", () => {
  let instance: ProviderInstance | null = null;
  let recorder: EventRecorder | null = null;

  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
  });

  it("uses managed setup and defaults to approval cards", () => {
    expect(AntigravityDriver.defaultConfig()).toEqual({ cli: "agy", fullAuto: false, workspace: undefined });
    expect(AntigravityDriver.install?.docsUrl).toContain("antigravity-acp");
    // The native CLI is opt-in: by default the card offers the pinned runtime with its download size, as before it.
    expect(AntigravityDriver.install?.managed).toEqual({ label: "Install official Antigravity", downloadBytes: resolveAntigravityReleaseAsset()?.archiveBytes ?? 0, sizeUnknown: true });
    expect(antigravityPermissionMode(false)).toBe("default");
    expect(antigravityPermissionMode(false, "ask")).toBe("default");
    expect(antigravityPermissionMode(false, "auto")).toBe("auto");
    expect(antigravityPermissionMode(false, "edits")).toBe("auto_edit");
    expect(antigravityPermissionMode(false, "full")).toBe("yolo");
    expect(antigravityPermissionMode(true)).toBe("yolo");
    expect(antigravityPermissionMode(true, "edits")).toBe("yolo");
  });

  it("sends the selected Hydrogen model to the Antigravity background prompt", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const dump = join(fake.directory, "dump.json");
    const instanceId = "antigravity-hydrogen-background";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId, displayName: "Antigravity", enabled: true, config: { cli: fake.executable, fullAuto: false },
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal", FAKE_ACP_MODELS: "gemini-4-neon,gemini-4-carbon,gemini-4-hydrogen",
        FAKE_ACP_MODES: "default,yolo,auto_edit", FAKE_ACP_TEXT_REPLY: "Send it to Priya too", FAKE_ACP_DUMP: dump,
      },
    });
    await instance.refreshModels!();
    const light = lightModelFor(instance);
    expect(light).toEqual({ model: "gemini-4-hydrogen", call: "background" });
    expect(await instance.generateMemoryText!("Suggest the next message.", {
      model: light!.model, fallback: { model: light!.model, refused: new Set(), onRefused: () => {} }, timeoutMs: 10_000,
    })).toBe("Send it to Priya too");
    const prompts = readFileSync(`${dump}.prompts.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(prompts).toEqual([expect.objectContaining({ model: "gemini-4-hydrogen" })]);
    const session = JSON.parse(readFileSync(`${dump}.session.json`, "utf8"));
    expect(session.mcpServers).toEqual([]);
    expect(existsSync(session.cwd)).toBe(false);
  });

  it("returns staging failures as rejected promises before dispatch", async () => {
    const fake = fakeRuntime();
    instance = await AntigravityDriver.create({
      instanceId: "antigravity-staging-failure", displayName: "Antigravity",
      environment: {}, enabled: true, config: { cli: fake.executable, fullAuto: false },
    });
    const file = join(fake.directory, "missing-skill", "SKILL.md");
    const pending = instance.adapter.sendTurn({
      threadId: "staging-failure", text: "Read " + JSON.stringify(file), skillFiles: [file], cwd: fake.directory,
    });
    await expect(pending).rejects.toThrow("Antigravity skill folders must be real directories.");
  });

  it.each(["ask", "edits", "auto", "full"] as const)("runs an authenticated %s turn with explicit mode and session-scoped MCP", async (approvalMode) => {
    ensureDirs();
    const fake = fakeRuntime();
    const dump = join(fake.directory, "dump.json");
    const instanceId = "antigravity-work";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    const spill = (session: string) => join(realpathSync.native(tokenDirectory), "brain", session, ".system_generated", "steps", "1", "output.txt");
    for (const session of ["fake-acp-session", "other-session"]) {
      mkdirSync(dirname(spill(session)), { recursive: true });
      writeFileSync(spill(session), `full output of ${session}`);
    }
    const notes = join(realpathSync.native(tokenDirectory), "brain", "fake-acp-session", "notes.md");
    writeFileSync(notes, "not tool output");
    const replies = new Map<string, any>();
    let initializeParams: any;
    let received!: () => void;
    const fileRequestsFinished = new Promise<void>((resolve) => { received = resolve; });
    const spawn = procs.spawnCli;
    vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      const child = spawn(...args);
      const write = child.stdin.write.bind(child.stdin);
      vi.spyOn(child.stdin, "write").mockImplementation((...writeArgs) => {
        const message = JSON.parse(String(writeArgs[0]));
        if (message.method === "initialize") initializeParams = message.params;
        if (message.method === "session/prompt") {
          const path = JSON.parse(message.params.prompt[0].text.slice(5)) as string;
          const calls = [
            { id: "skill-read", method: "fs/read_text_file", path },
            { id: "reference-read", method: "fs/read_text_file", path: join(dirname(path), "references", "guide.md") },
            { id: "skill-write", method: "fs/write_text_file", path, content: "unreviewed" },
            { id: "cwd-write", method: "fs/write_text_file", path: join(fake.directory, "blocked.txt"), content: "blocked" },
            { id: "token-read", method: "fs/read_text_file", path: join(tokenDirectory, "acp_token.json") },
            { id: "spill-read", method: "fs/read_text_file", path: spill("fake-acp-session") },
            { id: "other-spill-read", method: "fs/read_text_file", path: spill("other-session") },
            { id: "brain-read", method: "fs/read_text_file", path: notes },
            { id: "spill-write", method: "fs/write_text_file", path: spill("fake-acp-session"), content: "rewritten" },
          ];
          for (const call of calls) child.stdout.emit("data", Buffer.from(JSON.stringify({
            jsonrpc: "2.0", id: call.id, method: call.method, params: { sessionId: message.params.sessionId, path: call.path, content: call.content },
          }) + "\n"));
        } else if (["skill-read", "reference-read", "skill-write", "cwd-write", "token-read", "spill-read", "other-spill-read", "brain-read", "spill-write"].includes(message.id)) {
          replies.set(message.id, message);
          if (replies.size === 9) received();
        }
        return write(...writeArgs);
      });
      return child;
    });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity Work",
      environment: {
        GEMINI_API_KEY: "must-not-leak",
        GOOGLE_API_KEY: "also-must-not-leak",
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash",
        FAKE_ACP_VARIANTS: JSON.stringify({
          "gemini-3.8-flash": {
            id: "thinking_level",
            currentValue: "medium",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        }),
        FAKE_ACP_MODES: "default,yolo,auto_edit",
        FAKE_ACP_DUMP: dump,
        FAKE_ACP_DUMP_PROMPT: "1",
        // Inherited temp folders: replaced on Windows, passed through elsewhere.
        TEMP: fake.directory,
        TMP: fake.directory,
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const skillDirectory = join(DATA_DIR, "workspaces", "skill-bot", "skills", ".revisions", "a".repeat(64));
    mkdirSync(join(skillDirectory, "references"), { recursive: true });
    const skillFile = join(skillDirectory, "SKILL.md");
    writeFileSync(skillFile, "Read references/guide.md.");
    writeFileSync(join(skillDirectory, "references", "guide.md"), "Reviewed instructions");
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "thread-antigravity",
      text: "Read " + JSON.stringify(skillFile),
      skillFiles: [skillFile],
      approvalMode,
      resumeCursor: "fake-acp-session",
      // Existing bots can have the pre-variant fallback ID saved. The official
      // runtime only accepts the base model plus its thinking-level option.
      model: "gemini-3.8-flash-high",
      integrations: {
        custom: { docs: { command: "docs-mcp", args: ["serve"], env: { TOKEN: "scoped" } } },
      },
      cwd: fake.directory,
    });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const events = recorder.events.filter((event) => event.turnId === turnId);
    expect(events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    const prompt = JSON.parse(readFileSync(`${dump}.prompt.json`, "utf8"));
    expect(prompt.at(-1)).toEqual({ type: "text", text: ANTIGRAVITY_WAIT_NOTE });
    const stagedFile = JSON.parse(prompt[0].text.slice(5)) as string;
    expect(stagedFile.startsWith(join(realpathSync.native(tokenDirectory), "omb-skills") + sep)).toBe(true);
    expect(readFileSync(stagedFile, "utf8")).toBe("Read references/guide.md.");
    expect(readFileSync(join(dirname(stagedFile), "references", "guide.md"), "utf8")).toBe("Reviewed instructions");
    await fileRequestsFinished;
    expect(initializeParams.clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: false });
    expect(replies.get("skill-read").result).toEqual({ content: "Read references/guide.md." });
    expect(replies.get("reference-read").result).toEqual({ content: "Reviewed instructions" });
    expect(replies.get("skill-write").error.message).toContain("disabled");
    expect(replies.get("cwd-write").error.message).toContain("disabled");
    expect(existsSync(join(fake.directory, "blocked.txt"))).toBe(false);
    expect(replies.get("token-read").error.message).toContain("outside");
    expect(replies.get("spill-read").result).toEqual({ content: "full output of fake-acp-session" });
    expect(replies.get("other-spill-read").error.message).toContain("outside");
    expect(replies.get("brain-read").error.message).toContain("outside");
    expect(replies.get("spill-write").error.message).toContain("disabled");
    expect(readFileSync(spill("fake-acp-session"), "utf8")).toBe("full output of fake-acp-session");
    const dumpState = JSON.parse(readFileSync(dump, "utf8"));
    const turnSpawn = vi.mocked(procs.spawnCli).mock.calls.find((call) => call[2].cwd === fake.directory);
    expect(turnSpawn?.[2].box).toMatchObject({ rw: [tokenDirectory], ro: [join(tokenDirectory, "omb-skills"), join(dirname(tokenDirectory), "omb-skills")] });
    expect(dumpState.argv).toEqual(process.platform === "linux" ? ["--uid="] : []);
    expect(dumpState.env.GEMINI_HOME).toBe(antigravityProfileDirectory(instanceId));
    expect(dumpState.env.GEMINI_API_KEY).toBeUndefined();
    expect(dumpState.env.GOOGLE_API_KEY).toBeUndefined();
    expect(dumpState.env.AGY_ACP_DEFAULT_MODEL).toBeUndefined();
    const calls = JSON.parse(readFileSync(`${dump}.config.json`, "utf8"));
    expect(calls).toEqual([
      { method: "session/set_config_option", params: { sessionId: "fake-acp-session", configId: "mode", value: approvalMode === "full" ? "yolo" : approvalMode === "edits" ? "auto_edit" : "default" } },
      { method: "session/set_config_option", params: { sessionId: "fake-acp-session", configId: "thinking_level", value: "high" } },
    ]);
    const mcp = JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8")) as Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>;
    // Under a schema profile (the Gemini engine) the person's stdio server goes through the MCP gate.
    const docs = mcp.find((server) => server.name === "docs");
    expect(docs).toBeDefined();
    expect(docs!.command).toBe(process.execPath);
    expect(docs!.args[0]).toContain("mcp-gate");
    const upstream = JSON.parse(docs!.env.find((entry) => entry.name === "OMB_GATE_UPSTREAM")!.value) as { command: string; args: string[]; env: Record<string, string> };
    expect(upstream).toEqual({ command: "docs-mcp", args: ["serve"], env: { TOKEN: "scoped" } });
    // Checked on every OS, so the macOS and Linux runs prove the dump carries TEMP.
    const expectedTemp = process.platform === "win32" ? antigravityTempDir(DATA_DIR, instanceId) : fake.directory;
    expect([dumpState.env.TEMP, dumpState.env.TMP]).toEqual([expectedTemp, expectedTemp]);
  });

  const legacyPickTurn = async (instanceId: string, sessionModels: string, model: string) => {
    ensureDirs();
    const fake = fakeRuntime();
    const dump = join(fake.directory, "dump.json");
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: sessionModels,
        FAKE_ACP_VARIANTS: JSON.stringify(Object.fromEntries(["gemini-3.8-flash", "gemini-4-argon", "gemini-4-neon"].map((id) => [id, {
          id: "thinking_level",
          currentValue: "high",
          options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }],
        }]))),
        FAKE_ACP_MODES: "default,yolo,auto_edit",
        FAKE_ACP_DUMP: dump,
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({ threadId: "thread-legacy-pick", text: "hello", approvalMode: "ask", model, cwd: fake.directory });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const events = recorder.events.filter((event) => event.turnId === turnId);
    expect(events.filter((event) => event.type === "runtime.error")).toEqual([]);
    expect(done).toMatchObject({ ok: true });
    return {
      events,
      calls: JSON.parse(readFileSync(`${dump}.config.json`, "utf8")),
      selection: JSON.parse(readFileSync(`${dump}.selection.json`, "utf8")),
    };
  };

  it("runs a saved Gemini 3.8 Flash (Medium) pick as the base model at Medium thinking when the runtime offers only the base", async () => {
    const { events, calls, selection } = await legacyPickTurn("antigravity-legacy-medium", "gemini-3.8-flash", "gemini-3.8-flash-medium");
    expect(selection).toEqual({ sessionId: expect.any(String), model: "gemini-3.8-flash", variant: "medium" });
    // The session already runs the base model, so only the thinking level is set; never the retired id.
    expect(calls.filter((call: any) => call.params.configId !== "mode")).toEqual([
      { method: "session/set_config_option", params: { sessionId: selection.sessionId, configId: "thinking_level", value: "medium" } },
    ]);
    expect(events.find((event) => event.type === "session.started")).toMatchObject({ model: "gemini-3.8-flash" });
    // Thought options are still reported under the bot's saved pick, which the picker matches on.
    expect(events.filter((event) => event.type === "session.model-variants").at(-1)).toMatchObject({
      model: "gemini-3.8-flash-medium",
      variants: { currentValue: "medium" },
    });
  });

  it("runs a saved Gemini 4 Argon (High) pick as the base model at High thinking when the runtime offers only the base", async () => {
    const { calls, selection } = await legacyPickTurn("antigravity-legacy-argon", "gemini-3.8-flash,gemini-4-argon", "gemini-4-argon-high");
    expect(selection).toEqual({ sessionId: expect.any(String), model: "gemini-4-argon", variant: "high" });
    expect(calls.some((call: any) => call.params.value === "gemini-4-argon-high")).toBe(false);
  });

  it("runs a Gemini 4 Neon (High) pick as the base model at High thinking when the runtime offers only the base", async () => {
    const { calls, selection } = await legacyPickTurn("antigravity-legacy-neon", "gemini-3.8-flash,gemini-4-neon", "gemini-4-neon-high");
    expect(selection).toEqual({ sessionId: expect.any(String), model: "gemini-4-neon", variant: "high" });
    expect(calls.some((call: any) => call.params.value === "gemini-4-neon-high")).toBe(false);
  });

  it("keeps a suffixed Gemini 3.8 Flash pick unchanged when the runtime still offers it", async () => {
    const { calls, selection } = await legacyPickTurn("antigravity-suffixed-offered", "gemini-3.8-flash,gemini-3.8-flash-medium", "gemini-3.8-flash-medium");
    expect(selection).toEqual({ sessionId: expect.any(String), model: "gemini-3.8-flash-medium" });
    expect(calls.filter((call: any) => call.params.configId !== "mode")).toEqual([]);
  });

  it("maps only a retired suffixed id the session lacks, and never overrides a chosen thinking level", () => {
    const turn = { threadId: "t", text: "hi", model: "gemini-3.8-flash-low" };
    expect(normalizeAntigravityTurn(turn, ["gemini-3.8-flash"])).toEqual({ ...turn, model: "gemini-3.8-flash", variant: "low" });
    expect(normalizeAntigravityTurn(turn, ["gemini-3.8-flash", "gemini-3.8-flash-low"])).toBe(turn);
    expect(normalizeAntigravityTurn(turn, ["gemini-3.7-flash"])).toBe(turn);
    expect(normalizeAntigravityTurn({ ...turn, variant: "high" }, ["gemini-3.8-flash"])).toMatchObject({ model: "gemini-3.8-flash-low", variant: "high" });
    expect(normalizeAntigravityTurn({ ...turn, model: "gemini-4-argon-medium" }, ["gemini-3.8-flash", "gemini-4-argon"])).toEqual({ ...turn, model: "gemini-4-argon", variant: "medium" });
    expect(normalizeAntigravityTurn({ ...turn, model: "gemini-4-argon-high" }, ["gemini-4-argon", "gemini-4-argon-high"])).toEqual({ ...turn, model: "gemini-4-argon-high" });
    expect(normalizeAntigravityTurn({ ...turn, model: "gemini-4-argon-high" }, ["gemini-3.8-flash"])).toEqual({ ...turn, model: "gemini-4-argon-high" });
  });

  it("splits a suffixed id only at a thinking level the catalog gives its base model", () => {
    const turn = { threadId: "t", text: "hi", model: "gemini-4-neon-high" };
    const catalog = { default: "gemini-3.8-flash", options: [
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
      { id: "gemini-4-neon", label: "Gemini 4 Neon", variants: [{ id: "extra-low", label: "Extra Low" }, { id: "high", label: "High" }] },
    ] };
    const offered = ["gemini-3.8-flash", "gemini-4-neon"];
    expect(normalizeAntigravityTurn(turn, offered, catalog)).toEqual({ ...turn, model: "gemini-4-neon", variant: "high" });
    expect(normalizeAntigravityTurn({ ...turn, model: "gemini-4-neon-extra-low" }, offered, catalog)).toEqual({ ...turn, model: "gemini-4-neon", variant: "extra-low" });
    expect(normalizeAntigravityTurn({ ...turn, model: "gemini-4-neon-medium" }, offered, catalog)).toEqual({ ...turn, model: "gemini-4-neon-medium" });
  });

  it("keeps one process across approval and model changes, starting on OMB's model", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const dump = join(fake.directory, "dump.json");
    const launches = join(fake.directory, "launches");
    const instanceId = "antigravity-pooled";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      environment: {
        AGY_ACP_DEFAULT_MODEL: "ambient-must-not-win",
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.7-flash-high,gemini-3.8-flash-high,gemini-3.8-flash-low",
        FAKE_ACP_MODES: "default,yolo,auto_edit",
        FAKE_ACP_DUMP: dump,
        FAKE_ACP_LAUNCH_COUNT_FILE: launches,
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
    });
    await instance.startupModelRefresh;
    rmSync(launches, { force: true });
    recorder = recordEvents(instance.adapter);
    const run = async (approvalMode: "ask" | "full" | "edits", model: string, threadId = "thread-pooled") => {
      const { turnId } = await instance!.adapter.sendTurn({
        threadId, text: "hello", approvalMode, model, cwd: fake.directory,
      });
      expect(await recorder!.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    };
    // An earlier conversation's session lists the models this account offers.
    await run("ask", "gemini-3.8-flash-high", "thread-earlier");
    await run("ask", "gemini-3.8-flash-high");
    await run("full", "gemini-3.8-flash-high");
    await run("edits", "gemini-3.8-flash-low");
    expect(Number(readFileSync(launches, "utf8"))).toBe(2);
    expect(JSON.parse(readFileSync(dump, "utf8")).env.AGY_ACP_DEFAULT_MODEL).toBe("gemini-3.8-flash-high");
    expect(JSON.parse(readFileSync(`${dump}.config.json`, "utf8")).map((call: any) => [call.params.configId, call.params.value])).toEqual([
      ["mode", "default"],
      ["mode", "yolo"],
      ["model", "gemini-3.8-flash-low"],
      ["mode", "auto_edit"],
    ]);
  });

  it("sends an unchanged permission mode and thinking level once per live session, and a change at once", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const dump = join(fake.directory, "dump.json");
    const instanceId = "antigravity-config-once";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    const levels = [{ value: "low", name: "Low" }, { value: "high", name: "High" }];
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash",
        FAKE_ACP_VARIANTS: JSON.stringify({ "gemini-3.8-flash": { id: "thought_level", currentValue: "low", options: levels } }),
        FAKE_ACP_MODES: "default,yolo,auto_edit",
        FAKE_ACP_DUMP: dump,
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
    });
    await instance.startupModelRefresh;
    recorder = recordEvents(instance.adapter);
    const configCalls = () => (JSON.parse(readFileSync(`${dump}.config.json`, "utf8")) as Array<{ params: { configId: string; value: string } }>)
      .map((call) => [call.params.configId, call.params.value]);
    const run = async (approvalMode: "ask" | "full", variant: string, extra: { sessionReset?: true } = {}) => {
      const { turnId } = await instance!.adapter.sendTurn({
        threadId: "thread-config-once", text: "hello", approvalMode, model: "gemini-3.8-flash", variant, cwd: fake.directory,
        resumeCursor: "fake-acp-session", ...extra,
      });
      expect(await recorder!.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    };
    await run("ask", "high");
    await run("ask", "high");
    await run("ask", "high");
    expect(configCalls()).toEqual([["mode", "default"], ["thought_level", "high"]]);
    await run("full", "high");
    await run("full", "low");
    await run("full", "low");
    expect(configCalls()).toEqual([["mode", "default"], ["thought_level", "high"], ["mode", "yolo"], ["thought_level", "low"]]);
    // A reset session (here in a new process, whose record starts empty) confirms nothing yet: both are sent again.
    await run("full", "low", { sessionReset: true });
    expect(configCalls()).toEqual([["mode", "yolo"], ["thought_level", "low"]]);
    await run("full", "low");
    expect(configCalls()).toEqual([["mode", "yolo"], ["thought_level", "low"]]);
  });

  describe("after a restart with a saved model list from another build", () => {
    const levels = [{ value: "low", name: "Low" }, { value: "high", name: "High" }];
    const seed = (instanceId: string, models: string[]) => {
      ensureDirs();
      writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "bot-restart" }]));
      const path = startupModelCachePath(instanceId)!;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ default: models[0], options: models.map((id) => ({ id, label: id })), checkedAt: Date.now() - 60_000, build: "0.0.0-older" }));
      const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
      mkdirSync(tokenDirectory, { recursive: true });
      writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    };
    afterEach(() => rmSync(join(DATA_DIR, "bots.json"), { force: true }));

    it("runs the first turn on the saved list while the list is read again in the background", async () => {
      const fake = fakeRuntime();
      const outlastSurvey = surveyClock("gemini-4-argon");
      seed("antigravity-restart-standin", ["gemini-3.8-flash", "gemini-4-argon"]);
      instance = await AntigravityDriver.create({
        instanceId: "antigravity-restart-standin",
        displayName: "Antigravity",
        environment: {
          FAKE_ACP_AUTH_METHOD: "oauth-personal",
          FAKE_ACP_MODELS: "gemini-3.8-flash,gemini-4-argon",
          FAKE_ACP_VARIANTS: JSON.stringify({ "gemini-3.8-flash": { id: "thought_level", currentValue: "low", options: levels } }),
          FAKE_ACP_MODES: "default,yolo",
          // The background read's thinking-level survey hangs on this model until its budget runs out.
          FAKE_ACP_HANG_ON_MODEL: "gemini-4-argon",
        },
        enabled: true,
        config: { cli: fake.executable, fullAuto: false },
      });
      expect(instance.startupModelRefresh).toBeDefined();
      let refreshed = false;
      const refresh = instance.startupModelRefresh!.then(() => { refreshed = true; });
      recorder = recordEvents(instance.adapter);
      const { turnId } = await instance.adapter.sendTurn({ threadId: "thread-restart", text: "hello", approvalMode: "ask", model: "gemini-3.8-flash", variant: "high", cwd: fake.directory });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId, 8_000)).toMatchObject({ ok: true });
      expect(refreshed).toBe(false);
      await outlastSurvey();
      await refresh;
    }, 40_000);

    it("reads the list and tries once more when the agent refuses a model the stale list still named", async () => {
      const fake = fakeRuntime();
      const rpc = join(fake.directory, "rpc.jsonl");
      seed("antigravity-restart-stale", ["gemini-retired", "gemini-3.8-flash"]);
      instance = await AntigravityDriver.create({
        instanceId: "antigravity-restart-stale",
        displayName: "Antigravity",
        environment: {
          FAKE_ACP_AUTH_METHOD: "oauth-personal",
          FAKE_ACP_MODELS: "gemini-3.8-flash",
          FAKE_ACP_MODES: "default,yolo",
          FAKE_ACP_RPC_APPEND_FILE: rpc,
          FAKE_ACP_DUMP: join(fake.directory, "dump.json"),
        },
        enabled: true,
        config: { cli: fake.executable, fullAuto: false },
      });
      recorder = recordEvents(instance.adapter);
      const { turnId } = await instance.adapter.sendTurn({ threadId: "thread-stale", text: "hello", approvalMode: "ask", model: "gemini-retired", cwd: fake.directory });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId, 15_000)).toMatchObject({ ok: false });
      await instance.startupModelRefresh;
      // The stale id never reached the runtime as its unchecked launch default.
      expect(JSON.parse(readFileSync(join(fake.directory, "dump.json"), "utf8")).env.AGY_ACP_DEFAULT_MODEL).toBeUndefined();
      const turnSelects = readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; cwd: string })
        .filter((line) => line.method === "session/set_config_option" && realpathSync(line.cwd) === realpathSync(fake.directory));
      expect(turnSelects).toHaveLength(2);
      expect(instance.models.options.map((option) => option.id)).not.toContain("gemini-retired");
      expect(recorder.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
    }, 40_000);
  });

  it("writes one start-timing line per turn: a cold one, a warm one, and one refused for sign-in", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const instanceId = "antigravity-turn-starts";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId, displayName: "Antigravity", enabled: true, config: { cli: fake.executable, fullAuto: false },
      environment: { FAKE_ACP_AUTH_METHOD: "oauth-personal", FAKE_ACP_MODELS: "gemini-3.8-flash", FAKE_ACP_MODES: "default,yolo" },
    });
    await instance.startupModelRefresh;
    recorder = recordEvents(instance.adapter);
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const engineAdmission = vi.fn(async () => { now += 1; });
    const run = async () => {
      const { turnId } = await instance!.adapter.sendTurn({ threadId: "thread-starts", text: "hello", approvalMode: "ask", model: "gemini-3.8-flash", cwd: fake.directory, resumeCursor: "fake-acp-session", engineAdmission });
      await recorder!.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return recentTurnStarts().at(-1)!;
    };
    expect(await run()).toMatch(/^\[perf\] engine turn antigravityAgent: new process, models waited \d+ ms, room waited 1 ms, spawn to initialize \d+ ms, authenticate \d+ ms, session (?:new|resume) \d+ ms, config 1 call \d+ ms, prompt to first update \d+ ms, total \d+ ms, ended end_turn$/u);
    expect(await run()).toMatch(/^\[perf\] engine turn antigravityAgent: kept process, models waited \d+ ms, session live, config 0 calls 0 ms, prompt to first update \d+ ms, total \d+ ms, ended end_turn$/u);
    rmSync(join(tokenDirectory, "acp_token.json"));
    expect(await run()).toMatch(/: no process, .*no prompt, total \d+ ms, ended auth_required$/u);
    expect(engineAdmission).toHaveBeenCalledTimes(1);
  });

  it("ends a stale-model turn at once when the person stops it while the model list is read", async () => {
    ensureDirs();
    writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "bot-restart" }]));
    try {
      const fake = fakeRuntime();
      const outlastSurvey = surveyClock("gemini-4-argon");
      const instanceId = "antigravity-restart-stale-stop";
      const path = startupModelCachePath(instanceId)!;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ default: "gemini-retired", options: [{ id: "gemini-retired", label: "Retired" }, { id: "gemini-3.8-flash", label: "Flash" }], checkedAt: Date.now() - 60_000, build: "0.0.0-older" }));
      const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
      mkdirSync(tokenDirectory, { recursive: true });
      writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
      const levels = [{ value: "low", name: "Low" }, { value: "high", name: "High" }];
      instance = await AntigravityDriver.create({
        instanceId, displayName: "Antigravity", enabled: true, config: { cli: fake.executable, fullAuto: false },
        environment: {
          FAKE_ACP_AUTH_METHOD: "oauth-personal", FAKE_ACP_MODELS: "gemini-3.8-flash,gemini-4-argon", FAKE_ACP_MODES: "default,yolo",
          FAKE_ACP_VARIANTS: JSON.stringify({ "gemini-4-argon": { id: "thought_level", currentValue: "low", options: levels } }),
          // The read's survey hangs here until its budget runs out, so the turn is still waiting when it is stopped.
          FAKE_ACP_HANG_ON_MODEL: "gemini-4-argon",
        },
      });
      recorder = recordEvents(instance.adapter);
      const { turnId } = await instance.adapter.sendTurn({ threadId: "thread-stale-stop", text: "hello", approvalMode: "ask", model: "gemini-retired", cwd: fake.directory });
      await vi.waitFor(() => expect(instance!.adapter.hasSession("thread-stale-stop")).toBe(true));
      // Refused once, now waiting for the read.
      await vi.waitFor(() => expect(readFileSync(join(NATIVE_DIR, "thread-stale-stop.ndjson"), "utf8")).toContain('"close":"stale-models"'), 10_000);
      await instance.adapter.interruptTurn("thread-stale-stop");
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId, 2_000)).toMatchObject({ ok: true, stopReason: "cancelled" });
      await outlastSurvey();
      await instance.startupModelRefresh;
      expect(recorder.events.filter((event) => event.type === "turn.completed" && event.turnId === turnId)).toHaveLength(1);
    } finally {
      rmSync(join(DATA_DIR, "bots.json"), { force: true });
    }
  }, 40_000);

  it("never starts a session on a model this account has not offered", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const dump = join(fake.directory, "dump.json");
    const instanceId = "antigravity-unavailable";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.7-flash-high,gemini-3.8-flash-low",
        FAKE_ACP_MODES: "default,yolo,auto_edit",
        FAKE_ACP_DUMP: dump,
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    const run = async (threadId: string, model: string) => {
      const { turnId } = await instance!.adapter.sendTurn({ threadId, text: "hello", approvalMode: "ask", model, cwd: fake.directory });
      const done = await recorder!.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return { done, events: recorder!.events.filter((event) => event.turnId === turnId) };
    };
    expect((await run("thread-known", "gemini-3.8-flash-low")).done).toMatchObject({ ok: true });
    // a tier-locked model, and OMB's static default the account lacks
    for (const [index, model] of ["gemini-3.8-pro-high", STATIC_ANTIGRAVITY_MODELS.default].entries()) {
      const { done, events } = await run(`thread-unavailable-${index}`, model);
      expect(done).toMatchObject({ ok: false });
      expect(JSON.parse(readFileSync(dump, "utf8")).env.AGY_ACP_DEFAULT_MODEL).toBeUndefined();
      expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ message: expect.stringContaining(model) });
      expect(events.some((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toBe(false);
    }
    expect((await run("thread-offered", "gemini-3.8-flash-low")).done).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(dump, "utf8")).env.AGY_ACP_DEFAULT_MODEL).toBe("gemini-3.8-flash-low");
  });

  it("fails closed when Antigravity does not confirm its permission mode", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const instanceId = "antigravity-unconfirmed-mode";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: undefined,
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash-high",
        FAKE_ACP_MODES: "default,yolo",
        FAKE_ACP_EMPTY_MODE_ACK: "1",
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "thread-unconfirmed-mode",
      text: "hello",
      cwd: fake.directory,
    });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({
      ok: false,
    });
    expect(recorder.events.some(
      (event) => event.type === "runtime.error" && /did not apply yolo permission mode/u.test(event.message),
    )).toBe(true);
  });

  it("succeeds when ACP server does not advertise the mode config option", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const instanceId = "antigravity-unadvertised-mode";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: undefined,
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash-high",
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({
      threadId: "thread-unadvertised-mode",
      text: "hello",
      cwd: fake.directory,
    });
    expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({
      ok: true,
    });
  });

  it("runs each turn of a pooled session under that turn's own permission mode", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const dump = join(fake.directory, "dump.json");
    const rpcDump = join(fake.directory, "rpc.json");
    const launches = join(fake.directory, "launches");
    const instanceId = "antigravity-mode-per-turn";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash-high",
        FAKE_ACP_MODES: "default,yolo,auto_edit",
        FAKE_ACP_DUMP: dump,
        FAKE_ACP_RPC_DUMP: rpcDump,
        FAKE_ACP_LAUNCH_COUNT_FILE: launches,
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: true },
    });
    await instance.startupModelRefresh;
    rmSync(launches, { force: true });
    recorder = recordEvents(instance.adapter);
    const promptModes = () => readFileSync(`${dump}.prompts.jsonl`, "utf8").trim().split("\n")
      .map((line) => JSON.parse(line).mode as string);
    const sequence = [
      ["full", "yolo"], ["full", "yolo"], ["ask", "default"], ["auto", "default"],
      ["ask", "default"], ["full", "yolo"], ["edits", "auto_edit"], ["ask", "default"],
    ] as const;
    for (const [index, [approvalMode, native]] of sequence.entries()) {
      const { turnId } = await instance.adapter.sendTurn({
        threadId: "thread-mode-per-turn",
        text: `turn ${index}`,
        approvalMode,
        model: "gemini-3.8-flash-high",
        cwd: fake.directory,
        // A rotated MCP bearer starts a fresh process; this test keeps one bearer so it can exercise a pooled resume.
        ...(index ? { resumeCursor: "fake-acp-session" } : {}),
        integrations: { agents: { command: "agents-mcp", args: [], env: { TOKEN: "stable-token" } } },
      });
      expect(await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
      expect(promptModes()).toHaveLength(index + 1);
      expect([approvalMode, promptModes().at(-1)]).toEqual([approvalMode, native]);
    }
    expect(Number(readFileSync(launches, "utf8"))).toBe(1);
    // Same bearer keeps the live session, so later turns do not go through session/resume.
    expect((JSON.parse(readFileSync(rpcDump, "utf8")) as string[]).filter((method) => method === "session/resume"))
      .toHaveLength(0);
  });

  it("starts a fresh Antigravity process when the app's MCP bearer changes, since a live session/resume keeps the old one", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const launches = join(fake.directory, "launches");
    const instanceId = "antigravity-mcp-bearer";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash-high",
        FAKE_ACP_MODES: "default,yolo",
        FAKE_ACP_LAUNCH_COUNT_FILE: launches,
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
    });
    await instance.startupModelRefresh;
    rmSync(launches, { force: true });
    recorder = recordEvents(instance.adapter);
    const agents = (token: string) => ({ command: "agents-mcp", args: [], env: { TOKEN: token } });
    const turn = async (text: string, token: string, resume: boolean) => {
      const { turnId } = await instance!.adapter.sendTurn({
        threadId: "thread-mcp-bearer",
        text,
        approvalMode: "ask",
        model: "gemini-3.8-flash-high",
        cwd: fake.directory,
        ...(resume ? { resumeCursor: "fake-acp-session" } : {}),
        integrations: { agents: agents(token) },
      });
      expect(await recorder!.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
    };
    await turn("open the portal", "token-one", false);
    const afterFirst = Number(readFileSync(launches, "utf8"));
    await turn("signed in, carry on", "token-two", true);
    expect(Number(readFileSync(launches, "utf8"))).toBe(afterFirst + 1);
    await turn("same bearer", "token-two", true);
    expect(Number(readFileSync(launches, "utf8"))).toBe(afterFirst + 1);
  });

  it.each([
    { change: "the app bearer", agentsToken: (turn: number) => `bearer-${turn}`, computerToken: () => "pc-stable", fresh: true },
    { change: "only a lent PC's per-turn key", agentsToken: () => "bearer-stable", computerToken: (turn: number) => `pc-${turn}`, fresh: false },
  ])("after $change changes, rebuilds the Antigravity session from history: $fresh", async ({ agentsToken, computerToken, fresh }) => {
    ensureDirs();
    const fake = fakeRuntime();
    const rpcDump = join(fake.directory, "rpc.json");
    const instanceId = `antigravity-bearer-rebuild-${fresh}`;
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity",
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash-high",
        FAKE_ACP_MODES: "default,yolo",
        FAKE_ACP_RPC_DUMP: rpcDump,
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: false },
    });
    await instance.startupModelRefresh;
    recorder = recordEvents(instance.adapter);
    const turn = async (index: number) => {
      const { turnId } = await instance!.adapter.sendTurn({
        threadId: "thread-bearer-rebuild",
        text: `turn ${index}`,
        approvalMode: "ask",
        model: "gemini-3.8-flash-high",
        cwd: fake.directory,
        ...(index ? { resumeCursor: "fake-acp-session", recoveryText: "user: turn 0\nassistant: done" } : {}),
        integrations: {
          agents: { command: "agents-mcp", args: [], env: { OMB_COMMS_TOKEN: agentsToken(index) } },
          localComputer: { command: "computer-mcp", args: [], env: { CUA_KEY: computerToken(index) } },
        },
      });
      const started = await recorder!.until((event) => event.type === "session.started" && event.turnId === turnId);
      expect(await recorder!.until((event) => event.type === "turn.completed" && event.turnId === turnId)).toMatchObject({ ok: true });
      return started;
    };
    await turn(0);
    const second = await turn(1);
    const methods = JSON.parse(readFileSync(rpcDump, "utf8")) as string[];
    expect(methods.includes("session/resume")).toBe(!fresh);
    expect((second as { rebuilt?: boolean }).rebuilt === true).toBe(fresh);
  });

  it.each(["empty", "error"] as const)(
    "never prompts a pooled session whose stricter mode was not confirmed (%s answer), and replaces its process",
    async (answer) => {
      ensureDirs();
      const fake = fakeRuntime();
      const dump = join(fake.directory, "dump.json");
      const launches = join(fake.directory, "launches");
      const modeAck = join(fake.directory, "mode-ack");
      const instanceId = `antigravity-unconfirmed-downgrade-${answer}`;
      const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
      mkdirSync(tokenDirectory, { recursive: true });
      writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
      instance = await AntigravityDriver.create({
        instanceId,
        displayName: "Antigravity",
        environment: {
          FAKE_ACP_AUTH_METHOD: "oauth-personal",
          FAKE_ACP_MODELS: "gemini-3.8-flash-high",
          FAKE_ACP_MODES: "default,yolo",
          FAKE_ACP_DUMP: dump,
          FAKE_ACP_LAUNCH_COUNT_FILE: launches,
          FAKE_ACP_MODE_ACK_FILE: modeAck,
        },
        enabled: true,
        config: { cli: fake.executable, fullAuto: false },
      });
      await instance.startupModelRefresh;
      rmSync(launches, { force: true });
      recorder = recordEvents(instance.adapter);
      const promptModes = () => existsSync(`${dump}.prompts.jsonl`)
        ? readFileSync(`${dump}.prompts.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line).mode as string)
        : [];
      const turn = (approvalMode: "full" | "ask", index: number, startupRecovery = false) => instance!.adapter.sendTurn({
        threadId: "thread-unconfirmed-downgrade",
        text: `turn ${index}`,
        approvalMode,
        model: "gemini-3.8-flash-high",
        cwd: fake.directory,
        ...(index ? { resumeCursor: "fake-acp-session" } : {}),
        ...(startupRecovery ? { startupRecovery } : {}),
      });
      const run = async (approvalMode: "full" | "ask", index: number) => {
        const { turnId } = await turn(approvalMode, index);
        return recorder!.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      };
      expect(await run("full", 0)).toMatchObject({ ok: true });
      expect(promptModes()).toEqual(["yolo"]);
      // The owner switches to Ask; the runtime does not confirm the switch.
      writeFileSync(modeAck, answer);
      expect(await run("ask", 1)).toMatchObject({ ok: false });
      expect(promptModes()).toEqual(["yolo"]);
      writeFileSync(modeAck, "");
      expect(await run("ask", 2)).toMatchObject({ ok: true });
      expect(promptModes()).toEqual(["yolo", "default"]);
      expect(Number(readFileSync(launches, "utf8"))).toBe(2);
      expect(await run("full", 3)).toMatchObject({ ok: true });
      writeFileSync(modeAck, answer);
      await expect(turn("ask", 4, true)).rejects.toBeInstanceOf(TurnNotStartedError);
      expect(promptModes()).toEqual(["yolo", "default", "yolo"]);
      writeFileSync(modeAck, "");
      expect(await run("ask", 5)).toMatchObject({ ok: true });
      expect(promptModes()).toEqual(["yolo", "default", "yolo", "default"]);
      expect(Number(readFileSync(launches, "utf8"))).toBe(3);
    },
  );

  it.each([
    ["question", undefined, undefined],
    ["question", "full", undefined],
    ["permission", "full", undefined],
    ["permission", "ask", "CommandLine"],
    ["permission", "ask", "conflicting commands"],
  ] as const)("keeps Antigravity %s requests interactive with mode %s and input %s", async (requestKind, approvalMode, commandInput) => {
    ensureDirs();
    const fake = fakeRuntime();
    const command = "  printf 'synthetic permission'\n  pwd  ";
    const commandCwd = join(fake.directory, "native-shell");
    if (commandInput) mkdirSync(commandCwd);
    const instanceId = "antigravity-question";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: undefined,
      environment: {
        FAKE_ACP_MODE: requestKind,
        FAKE_ACP_PAD_QUESTION_OPTION: "1",
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash-high",
        FAKE_ACP_MODES: "default,yolo",
        ...(commandInput ? { FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify({
          kind: "execute", title: "Truncated command preview", rawInput: {
            CommandLine: command, Cwd: commandCwd,
            ...(commandInput === "conflicting commands" ? { command: "different command" } : {}),
          },
        }) } : {}),
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "thread-question", text: "ask me", cwd: fake.directory, approvalMode });
    const opened = await recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({ requestType: requestKind });
    if (commandInput) expect(opened).toHaveProperty("command", commandInput === "CommandLine" ? { command, cwd: commandCwd } : undefined);
    if (requestKind === "question") expect(opened).toMatchObject({ summary: "Which color?", choices: ["Blue", "Green"] });
    await instance.adapter.respondToRequest("thread-question", (opened as { requestId: string }).requestId, {
      behavior: requestKind === "question" ? "answer" : "allow",
      message: "Green",
    });
    expect(await recorder.until((event) => event.type === "request.resolved")).toMatchObject({
      behavior: requestKind === "question" ? "answer" : "allow",
      source: "user",
    });
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
  });

  it("rewrites Run update_steps into ACP plan lines when enabled and preserves raw tool calls when disabled", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const updatesFile = join(fake.directory, "updates.json");
    const childSession = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    writeFileSync(updatesFile, JSON.stringify([
      { update: { sessionUpdate: "tool_call", toolCallId: "steps_1", title: "Run update_steps", kind: "other", status: "pending" } },
      { update: { sessionUpdate: "tool_call_update", toolCallId: "steps_1", status: "in_progress", rawInput: { steps: [{ title: "Audit code", status: "done" }, { title: "Ship patch", status: "in_progress" }] } } },
      { update: { sessionUpdate: "tool_call_update", toolCallId: "steps_1", status: "completed" } },
      { update: { sessionUpdate: "tool_call", toolCallId: `${childSession}:steps_child`, title: "Run update_steps", kind: "other", status: "completed", rawInput: { steps: [{ title: "Child checklist", status: "in_progress" }] } } },
    ]));
    const instanceId = "antigravity-update-steps";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: "Antigravity Plans",
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash",
        FAKE_ACP_MODES: "default,yolo",
        FAKE_ACP_UPDATES_FILE: updatesFile,
        FAKE_ACP_TEXT_REPLY: "&_a_m_p_;_Done.",
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);

    vi.stubEnv("OMB_ACP_PLAN_LINES", "1");
    const enabled = await instance.adapter.sendTurn({ threadId: "plans-on", text: "plan on", cwd: fake.directory, approvalMode: "full" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === enabled.turnId);
    const onEvents = recorder.events.filter((event) => event.turnId === enabled.turnId);
    const onTools = onEvents.filter((event) => event.type === "item.started" && event.itemType === "tool") as Array<{ title?: string; itemId?: string }>;
    expect(onTools.map((tool) => tool.title)).toEqual([
      "Plan: 1 of 2 done — Ship patch",
    ]);
    expect(onTools.some((tool) => tool.itemId === `${childSession}:steps_child`)).toBe(false);
    expect(onEvents.find((event) => event.type === "item.completed" && event.itemType === "assistant_text")).toMatchObject({ text: "Done." });

    vi.stubEnv("OMB_ACP_PLAN_LINES", "0");
    const disabled = await instance.adapter.sendTurn({ threadId: "plans-off", text: "plan off", cwd: fake.directory, approvalMode: "full" });
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === disabled.turnId);
    const offTools = recorder.events
      .filter((event) => event.turnId === disabled.turnId && event.type === "item.started" && event.itemType === "tool") as Array<{ title?: string; itemId?: string }>;
    expect(offTools.map((tool) => tool.itemId)).toEqual(["steps_1"]);
    expect(offTools.every((tool) => tool.title === "Run update_steps")).toBe(true);
  });

  it("runs each bot's child with a home of its own whose ~/.agents/skills links only what stays on for it", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const person = mkdtempSync(join(tmpdir(), "omb-agy-person-"));
    scratch.push(person);
    const skills = join(person, ".agents", "skills");
    for (const name of ["pdf", "review", "learned"]) {
      mkdirSync(join(skills, name), { recursive: true });
      writeFileSync(join(skills, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
    }
    const [botA, botB] = ["bot-anna", "bot-ben"];
    setNativeSkillEnabled(botA, "review", false);
    const instanceId = "antigravity-agents-home";
    const profile = resolve(antigravityProfileDirectory(instanceId));
    const tokenDirectory = join(profile, "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    const dump = join(fake.directory, "dump.json");
    instance = await AntigravityDriver.create({
      instanceId, displayName: "Antigravity", enabled: true,
      config: { cli: fake.executable, fullAuto: false },
      environment: {
        HOME: person, USERPROFILE: person,
        FAKE_ACP_AUTH_METHOD: "oauth-personal", FAKE_ACP_MODELS: "gemini-3.8-flash", FAKE_ACP_DUMP: dump,
      },
    });
    recorder = recordEvents(instance.adapter);
    try {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "thread-anna", text: "hello", botId: botA, approvalMode: "ask", model: "gemini-3.8-flash", cwd: fake.directory });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      const homeA = antigravityAgentsHome(profile, botA);
      const childEnv = JSON.parse(readFileSync(dump, "utf8")).env;
      expect(childEnv.HOME).toBe(homeA);
      expect(childEnv.USERPROFILE).toBe(homeA);
      const linkedA = join(homeA, ".agents", "skills");
      expect(readdirSync(linkedA).sort()).toEqual(["learned", "pdf"]);
      expect(resolve(readlinkSync(join(linkedA, "pdf")).replace(/^\\\\\?\\/, ""))).toBe(resolve(join(skills, "pdf")));
      const { turnId: turnB } = await instance.adapter.sendTurn({ threadId: "thread-ben", text: "hello", botId: botB, approvalMode: "ask", model: "gemini-3.8-flash", cwd: fake.directory });
      await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnB);
      const homeB = antigravityAgentsHome(profile, botB);
      expect(JSON.parse(readFileSync(dump, "utf8")).env.HOME).toBe(homeB);
      expect(readdirSync(join(homeB, ".agents", "skills")).sort()).toEqual(["learned", "pdf", "review"]);
    } finally {
      rmSync(join(DATA_DIR, "skill-state", botA), { recursive: true, force: true });
      rmSync(join(DATA_DIR, "skill-state", botB), { recursive: true, force: true });
    }
  });

  async function runSubagentTurn(updates: AgyUpdate[], fail = false) {
    ensureDirs();
    const fake = fakeRuntime();
    const instanceId = fail ? "antigravity-subagent-failure" : "antigravity-parallel";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    const updatesFile = join(fake.directory, "updates.json");
    const failureFile = join(fake.directory, "failure.json");
    writeFileSync(updatesFile, JSON.stringify(updates));
    if (fail) writeFileSync(failureFile, JSON.stringify({ code: -32603, message: "Subagent prompt failed" }));
    instance = await AntigravityDriver.create({
      instanceId, displayName: undefined, enabled: true,
      environment: {
        FAKE_ACP_AUTH_METHOD: "oauth-personal", FAKE_ACP_MODELS: "gemini-3.8-flash-high", FAKE_ACP_MODES: "default,yolo",
        FAKE_ACP_AGENT_NAME: "Antigravity ACP Server", FAKE_ACP_AGENT_VERSION: "1.6.0",
        FAKE_ACP_UPDATES_FILE: updatesFile, FAKE_ACP_TEXT_REPLY: "Done",
        ...(fail ? { FAKE_ACP_RPC_FAILURE_FILE: failureFile, FAKE_ACP_RPC_FAILURE_AFTER_USAGE: "1" } : {}),
      },
      config: { cli: fake.executable, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn({ threadId: instanceId, text: "Review", cwd: fake.directory, approvalMode: "full" });
    const completed = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(completed).toMatchObject(fail ? { ok: false, stopReason: "rpc_error" } : { ok: true });
    return recorder.events.filter((event) => event.turnId === turnId);
  }

  it("routes buffered agy 1.6.x children on out-of-order bindings before completing the turn", async () => {
    const events = await runSubagentTurn([
      ...agy16.pending, ...agy16.inputs, ...agy16.children,
      agy16.bindings[2]!, agy16.bindings[0]!, agy16.bindings[1]!,
    ]);
    const parentTools = events.filter((event) => event.type === "item.started" && event.itemType === "tool");
    expect(parentTools.map((event) => event.itemId)).toEqual(["invoke-a", "invoke-b", "invoke-c"]);
    expect(events.filter((event) => event.type === "subagent.updated")).toMatchObject([
      { agentId: "invoke-c", entries: [{ itemId: "read-Gamma", ok: true }] },
      { agentId: "invoke-a", entries: [{ itemId: "read-Alpha", ok: true }] },
      { agentId: "invoke-b", entries: [{ itemId: "read-Beta", ok: true }] },
    ]);
    expectSubagentOutcomes(events, { "invoke-a": "done", "invoke-b": "done", "invoke-c": "done" });
  });

  it("fails the active agy 1.6.x child before completing a turn rejected by session/prompt", async () => {
    const events = await runSubagentTurn([
      agy16.pending[0]!, agy16.inputs[0]!, agy16.bindings[0]!,
      { update: { sessionUpdate: "tool_call", toolCallId: `${CHILD_A}:scan`, title: "Scan", status: "in_progress" } },
    ], true);
    expect(events.filter((event) => event.type === "subagent.updated")).toMatchObject([
      { agentId: "invoke-a", entries: [{ itemId: "scan" }] },
    ]);
    expectSubagentOutcomes(events, { "invoke-a": "failed" });
  });

  it("projects Antigravity invoke_subagent launches and suppresses forwarded child updates from the parent feed", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const instanceId = "antigravity-subagents";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: undefined,
      environment: {
        FAKE_ACP_MODE: "agy-subagents",
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash-high",
        FAKE_ACP_MODES: "default,yolo",
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "thread-subagents", text: "research it", cwd: fake.directory, approvalMode: "full" });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    expect(completed).toMatchObject({ ok: true });

    const started = recorder.events.filter((event) => event.type === "subagent.started");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      agentId: "sub-launch-1",
      parentItemId: "sub-launch-1",
      description: "Codebase Researcher",
      subagentType: "research",
      model: "flash",
    });
    expect(JSON.stringify(started[0])).not.toContain("sk-live-secret-9999");

    const updated = recorder.events.filter((event) => event.type === "subagent.updated");
    expect(updated.some((event) => event.agentId === "sub-launch-1" && event.liveText === "reading lines 1-40")).toBe(true);
    expect(updated.some((event) =>
      event.agentId === "sub-launch-1"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "child-read-1" && entry.ok === true),
    )).toBe(true);
    expect(updated.some((event) =>
      event.agentId === "sub-launch-1"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee:gc-search-1" && entry.ok === true),
    )).toBe(true);

    const subCompletedIndex = recorder.events.findIndex((event) => event.type === "subagent.completed" && event.agentId === "sub-launch-1");
    const turnCompletedIndex = recorder.events.findIndex((event) => event.type === "turn.completed");
    expect(subCompletedIndex).toBeGreaterThan(-1);
    expect(subCompletedIndex).toBeLessThan(turnCompletedIndex);
    expect(recorder.events[subCompletedIndex]).toMatchObject({ status: "done" });

    // Parent feed keeps the native launch call and the MCP call, never the forwarded child/grandchild calls.
    const parentToolIds = recorder.events
      .filter((event): event is Extract<typeof event, { type: "item.started" }> => event.type === "item.started" && event.itemType === "tool")
      .map((event) => event.itemId);
    expect(parentToolIds).toEqual(["sub-launch-1", "mcp-sub-1"]);
  });

  it("projects Antigravity swarm add workers, formats swarm parent tool titles, and suppresses worker tool noise", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const instanceId = "antigravity-swarm";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: undefined,
      environment: {
        FAKE_ACP_MODE: "agy-swarm",
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash-high",
        FAKE_ACP_MODES: "default,yolo",
      },
      enabled: true,
      config: { cli: fake.executable, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "thread-swarm", text: "run swarm", cwd: fake.directory, approvalMode: "full" });
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });

    const started = recorder.events.filter((event) => event.type === "subagent.started");
    expect(started).toMatchObject([
      { agentId: "swarm-add-1#1", parentItemId: "swarm-add-1", description: "@worker-1", subagentType: "swarm" },
      { agentId: "swarm-add-1#2", parentItemId: "swarm-add-1", description: "@worker-2", subagentType: "swarm" },
    ]);

    const updated = recorder.events.filter((event) => event.type === "subagent.updated");
    expect(updated.some((event) => event.agentId === "swarm-add-1#1" && event.model === "gemini-4-neon-high")).toBe(true);
    expect(updated.some((event) => event.agentId === "swarm-add-1#2" && event.model === "gemini-4-neon-medium")).toBe(true);
    expect(updated.some((event) =>
      event.agentId === "swarm-add-1#1"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "w1-read" && entry.ok === true),
    )).toBe(true);
    expect(updated.some((event) =>
      event.agentId === "swarm-add-1#2"
      && event.entries?.some((entry) => entry.kind === "tool" && entry.itemId === "w2-test" && entry.ok === true),
    )).toBe(true);

    const finished = recorder.events.filter((event) => event.type === "subagent.completed");
    expect(finished).toMatchObject([
      { agentId: "swarm-add-1#1", status: "done" },
      { agentId: "swarm-add-1#2", status: "done" },
    ]);

    const parentTools = recorder.events.filter(
      (event): event is Extract<typeof event, { type: "item.started" }> => event.type === "item.started" && event.itemType === "tool",
    );
    expect(parentTools.map((event) => ({ itemId: event.itemId, title: event.title }))).toEqual([
      { itemId: "swarm-add-1", title: "Add 2 swarm workers (@worker-1..2)" },
      { itemId: "board-read-1", title: "Read #ops" },
      { itemId: "board-wait-1", title: "Wait for swarm board" },
      { itemId: "swarm-kill-1", title: "Stop swarm worker @worker-1" },
    ]);
  });

  it("advertises elicitation.form only and round-trips Antigravity ask_question through QuestionCard under Full access", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const dump = join(fake.directory, "dump.json");
    const answerFile = join(fake.directory, "elicitation-answer.json");
    const instanceId = "antigravity-elicitation-roundtrip";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });
    const otherField = { type: "string", title: "Other", description: "Optional free-form answer" };
    instance = await AntigravityDriver.create({
      instanceId,
      displayName: undefined,
      enabled: true,
      config: { cli: fake.executable, fullAuto: true },
      environment: {
        FAKE_ACP_MODE: "ask-question",
        FAKE_ACP_AUTH_METHOD: "oauth-personal",
        FAKE_ACP_MODELS: "gemini-3.8-flash-high",
        FAKE_ACP_MODES: "default,yolo",
        FAKE_ACP_DUMP: dump,
        FAKE_ACP_ASK_METHOD: "elicitation/create",
        FAKE_ACP_ASK_ANSWER: answerFile,
        FAKE_ACP_ASK_PARAMS: JSON.stringify({
          mode: "form",
          message: "The agent has 3 questions.",
          requestedSchema: {
            type: "object",
            properties: {
              q1: {
                type: "string",
                title: "Which environment?",
                oneOf: [
                  { const: "1", title: "staging" },
                  { const: "2", title: "production" },
                ],
              },
              q1_other: otherField,
              q10: {
                type: "string",
                title: "Ship it?",
                oneOf: [{ const: "1", title: "Yes" }],
              },
              q10_other: otherField,
              q2: {
                type: "array",
                title: "Which checks?",
                items: {
                  anyOf: [
                    { const: "1", title: "Type checking" },
                    { const: "2", title: "Linting" },
                    { const: "3", title: "Fuzzing" },
                  ],
                },
              },
              q2_other: otherField,
            },
          },
        }),
      },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "thread-elicit", text: "deploy", cwd: fake.directory, approvalMode: "full" });
    const opened = await recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      tool: "ask_user",
      declinable: true,
      requiresExplicitApproval: true,
      questions: [
        { header: "Question 1", question: "Which environment?", optional: true, options: [{ label: "staging" }, { label: "production" }] },
        { header: "Question 2", question: "Which checks?", multiSelect: true, optional: true, options: [{ label: "Type checking" }, { label: "Linting" }, { label: "Fuzzing" }] },
        { header: "Question 3", question: "Ship it?", optional: true, options: [{ label: "Yes" }] },
      ],
    });
    const initialize = JSON.parse(readFileSync(`${dump}.initialize.json`, "utf8"));
    expect(initialize.clientCapabilities.elicitation).toEqual({ form: {} });
    expect(initialize.clientCapabilities.elicitation).not.toHaveProperty("url");

    const message = formatQuestionAnswers(
      (opened as Extract<typeof opened, { type: "request.opened" }>).questions!,
      [["production"], ["Type checking", "Fuzzing", "Smoke test"], ["Hold off"]],
    );
    const outcome = await instance.adapter.respondToRequest(
      "thread-elicit",
      (opened as { requestId: string }).requestId,
      { behavior: "answer", message },
    );
    expect(outcome).toBe("answered");
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(answerFile, "utf8"))).toEqual({
      result: {
        action: "accept",
        content: {
          q1: "2",
          q2: ["1", "3"],
          q2_other: "Smoke test",
          q10_other: "Hold off",
        },
      },
    });
  });

  it("declines URL elicitations with a notice, nests legacy session/elicitation replies, and cancels mid-turn/idle elicitations", async () => {
    ensureDirs();
    const fake = fakeRuntime();
    const instanceId = "antigravity-elicitation-edge-cases";
    const tokenDirectory = join(antigravityProfileDirectory(instanceId), "antigravity-acp");
    mkdirSync(tokenDirectory, { recursive: true });
    writeFileSync(join(tokenDirectory, "acp_token.json"), "{}", { mode: 0o600 });

    const runCase = async (threadId: string, env: Record<string, string>) => {
      recorder?.stop();
      await instance?.dispose();
      const answerFile = join(fake.directory, `${threadId}.json`);
      instance = await AntigravityDriver.create({
        instanceId,
        displayName: undefined,
        enabled: true,
        config: { cli: fake.executable, fullAuto: false },
        environment: {
          FAKE_ACP_MODE: "ask-question",
          FAKE_ACP_AUTH_METHOD: "oauth-personal",
          FAKE_ACP_MODELS: "gemini-3.8-flash-high",
          FAKE_ACP_MODES: "default,yolo",
          FAKE_ACP_ASK_ANSWER: answerFile,
          ...env,
        },
      });
      recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({ threadId, text: "go", cwd: fake.directory });
      return answerFile;
    };

    // 1. URL elicitation declines with runtime.notice (not JSON-RPC -32602).
    const urlAnswer = await runCase("thread-elicit-url", {
      FAKE_ACP_ASK_METHOD: "elicitation/create",
      FAKE_ACP_ASK_PARAMS: JSON.stringify({ mode: "url", url: "https://example.com/oauth", message: "Sign in" }),
    });
    expect(await recorder!.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(urlAnswer, "utf8"))).toEqual({ result: { action: "decline" } });
    expect(recorder!.events.some((event) => event.type === "runtime.notice")).toBe(true);
    expect(recorder!.events.some((event) => event.type === "request.opened")).toBe(false);

    // 2. Legacy session/elicitation wraps the response under { action }.
    const legacyAnswer = await runCase("thread-elicit-legacy", {
      FAKE_ACP_ASK_METHOD: "session/elicitation",
      FAKE_ACP_ASK_PARAMS: JSON.stringify({
        mode: "form",
        message: "The agent has 1 question.",
        requestedSchema: {
          type: "object",
          properties: {
            q1: { type: "string", title: "Proceed?", oneOf: [{ const: "1", title: "Yes" }] },
            q1_other: { type: "string", title: "Other" },
          },
        },
      }),
    });
    const openedLegacy = await recorder!.until((event) => event.type === "request.opened");
    await instance!.adapter.respondToRequest("thread-elicit-legacy", (openedLegacy as { requestId: string }).requestId, {
      behavior: "answer",
      message: "Yes",
    });
    expect(await recorder!.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(legacyAnswer, "utf8"))).toEqual({
      result: { action: { action: "accept", content: { q1: "1" } } },
    });

    // 3. Mid-turn cancel replies { action: "cancel" }.
    const cancelAnswer = await runCase("thread-elicit-cancel", {
      FAKE_ACP_ASK_METHOD: "elicitation/create",
      FAKE_ACP_ASK_PARAMS: JSON.stringify({
        mode: "form",
        message: "The agent has 1 question.",
        requestedSchema: {
          type: "object",
          properties: {
            q1: { type: "string", title: "Continue?", oneOf: [{ const: "1", title: "Yes" }] },
            q1_other: { type: "string", title: "Other" },
          },
        },
      }),
    });
    await recorder!.until((event) => event.type === "request.opened");
    await instance!.adapter.interruptTurn!("thread-elicit-cancel");
    expect(await recorder!.until((event) => event.type === "turn.completed")).toMatchObject({ stopReason: "cancelled" });
    for (let i = 0; i < 80 && !existsSync(cancelAnswer); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(JSON.parse(readFileSync(cancelAnswer, "utf8"))).toEqual({ result: { action: "cancel" } });

    // 4. Between-turns elicitation replies { action: "cancel" }.
    const idleAnswer = await runCase("thread-elicit-idle", {
      FAKE_ACP_ASK_METHOD: "elicitation/create",
      FAKE_ACP_ASK_TIMING: "after-result",
      FAKE_ACP_ASK_PARAMS: JSON.stringify({
        mode: "form",
        message: "Late question",
        requestedSchema: { type: "object", properties: { q1: { type: "string", title: "Late?", oneOf: [{ const: "1", title: "Yes" }] } } },
      }),
    });
    expect(await recorder!.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    for (let i = 0; i < 80 && !existsSync(idleAnswer); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(JSON.parse(readFileSync(idleAnswer, "utf8"))).toEqual({ result: { action: "cancel" } });
    expect(recorder!.events.some((event) => event.type === "request.opened")).toBe(false);
  });
});
