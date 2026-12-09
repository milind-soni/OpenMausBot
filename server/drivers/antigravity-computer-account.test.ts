import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { loginAt, nativeFixture, type NativeFixture } from "../testing/antigravity-native-fixture.ts";
import { recordEvents } from "../testing/events.ts";
import { antigravityProfileDirectory, prepareAntigravityProfile } from "./antigravity-acp.ts";
import { COMPUTER_LOGIN_CHOICE, computerLogin } from "./antigravity-computer-login.ts";
import { AntigravityDriver } from "./antigravity.ts";

const WINDOWS = process.platform === "win32";
const EMAIL = "person@example.test";
const BUILT_IN = "antigravity";
const ADDED = "antigravity-computer-added";
const scratch: string[] = [];
const instances: ProviderInstance[] = [];

function folder(): string {
  const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-computer-account-"));
  scratch.push(directory);
  return directory;
}

function keyring(signedIn = true): { directory: string; sign(): void; signedIn(): boolean } {
  const directory = folder();
  const file = join(directory, "shared");
  if (signedIn) writeFileSync(file, "{}");
  return { directory, sign: () => writeFileSync(file, "{}"), signedIn: () => existsSync(file) };
}

const cliEnvironment = (computer: { directory: string }) => ({ FAKE_AGY_VERSION: "1.5.26", FAKE_AGY_KEYRING: computer.directory, FAKE_AGY_KEYRING_SHARED: "1" });

beforeEach(() => {
  vi.spyOn(computerLogin, "available").mockReturnValue(true);
  vi.spyOn(computerLogin, "state").mockResolvedValue("present");
  vi.spyOn(computerLogin, "email").mockResolvedValue(EMAIL);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const instance of instances.splice(0)) await instance.dispose();
  for (const id of [BUILT_IN, ADDED]) rmSync(antigravityProfileDirectory(id), { recursive: true, force: true });
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

async function create(instanceId: string, fixture: NativeFixture, environment: Record<string, string>) {
  ensureDirs();
  const instance = await AntigravityDriver.create({
    instanceId, displayName: "Antigravity", enabled: true, config: { cli: fixture.executable, fullAuto: false },
    environment: { FAKE_AGY_LOG: fixture.log, ...environment },
  });
  instances.push(instance);
  return instance;
}

const choice = (instanceId: string) => join(antigravityProfileDirectory(instanceId), COMPUTER_LOGIN_CHOICE);
const ownToken = (instanceId: string) => join(antigravityProfileDirectory(instanceId), "antigravity-acp", "antigravity-oauth-token");

async function turn(instance: ProviderInstance, threadId: string, cwd: string) {
  const recorder = recordEvents(instance.adapter);
  const { turnId } = await instance.adapter.sendTurn({ threadId, text: "hello", approvalMode: "ask", cwd });
  const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId, 30_000);
  recorder.stop();
  return done;
}

describe("the environment an account starts the CLI with", () => {
  const runtime = { executablePath: "/cli/antigravity", harnessPath: null, source: "path" as const, version: "1.5.26" };
  const remote = { HOME: "/home/someone", SSH_CONNECTION: "203.0.113.5 50000 203.0.113.9 22", SSH_CLIENT: "203.0.113.5 50000 22", SSH_TTY: "/dev/pts/1", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" };

  it("keeps the sign-in in the account's own file, as it always did, unless asked to follow the computer's", async () => {
    const profile = await prepareAntigravityProfile({ instanceId: BUILT_IN, runtime, baseEnv: remote, baseDir: folder() });
    expect(profile.computerLogin).toBe("none");
    expect(profile.environment).toMatchObject({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", GEMINI_HOME: profile.directory });
    expect(profile.environment.SSH_CONNECTION).not.toBe(remote.SSH_CONNECTION);
    expect(profile.environment.SSH_CONNECTION).toBeTruthy();
    const own = await prepareAntigravityProfile({ instanceId: BUILT_IN, runtime, baseEnv: remote, baseDir: folder(), followComputerLogin: false });
    expect(own.computerLogin).toBe("none");
    expect(own.environment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
  });

  it("leaves the keychain to the CLI for the account that follows the computer's sign-in, whatever the server's own session says", async () => {
    const profile = await prepareAntigravityProfile({ instanceId: BUILT_IN, runtime, baseEnv: remote, baseDir: folder(), followComputerLogin: true });
    expect(profile.computerLogin).toBe("following");
    for (const key of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"]) expect(profile.environment, key).not.toHaveProperty(key);
    expect(profile.environment).toMatchObject({ GEMINI_HOME: profile.directory, AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
  });

  it("does not follow it for an added account until that account asks, nor with an own sign-in, nor where the computer has none", async () => {
    const baseDir = folder();
    expect((await prepareAntigravityProfile({ instanceId: ADDED, runtime, baseEnv: remote, baseDir, followComputerLogin: true })).computerLogin).toBe("offered");
    const own = await prepareAntigravityProfile({ instanceId: BUILT_IN, runtime, baseEnv: remote, baseDir, followComputerLogin: true });
    writeFileSync(join(own.directory, "antigravity-acp", "antigravity-oauth-token"), "{}");
    expect((await prepareAntigravityProfile({ instanceId: BUILT_IN, runtime, baseEnv: remote, baseDir, followComputerLogin: true })).computerLogin).toBe("none");
    vi.mocked(computerLogin.state).mockResolvedValue("absent");
    const none = await prepareAntigravityProfile({ instanceId: "antigravity-elsewhere", runtime, baseEnv: remote, baseDir: folder(), followComputerLogin: true });
    expect(none.computerLogin).toBe("none");
    expect(none.environment.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
  });

  it("never follows it on the pinned runtime", async () => {
    const pinned = { executablePath: "/r/agy_acp_server.par", harnessPath: "/r/localharness_external", source: "managed" as const, version: "1.4.3" };
    expect((await prepareAntigravityProfile({ instanceId: BUILT_IN, runtime: pinned, baseEnv: {}, baseDir: folder(), followComputerLogin: true })).computerLogin).toBe("none");
  });
});

describe.skipIf(WINDOWS)("an account that runs on this computer's sign-in", () => {
  it("is signed in as the account this computer is, with no sign-in of its own, and runs a turn", async () => {
    const fixture = nativeFixture(folder());
    const computer = keyring();
    const instance = await create(BUILT_IN, fixture, cliEnvironment(computer));
    expect(await instance.snapshot()).toMatchObject({ state: "available", version: "1.5.26", nativeCli: true, authenticated: true, account: { method: "login", source: "computer", email: EMAIL } });
    expect(await instance.snapshot()).not.toHaveProperty("computerAccount");
    expect(existsSync(ownToken(BUILT_IN))).toBe(false);
    await instance.refreshModels!();
    expect(instance.models.options.map((option) => option.id)).toContain("fixture-account-model");
    expect(await turn(instance, "computer-turn", fixture.directory)).toMatchObject({ ok: true });
    expect(fixture.methods()).toContain("session/prompt");
    expect(fixture.methods()).not.toContain("authenticate");
  }, 120_000);

  it("says only that this computer is signed in when no address can be read", async () => {
    vi.mocked(computerLogin.email).mockResolvedValue(undefined);
    const instance = await create(BUILT_IN, nativeFixture(folder()), cliEnvironment(keyring()));
    const { account } = await instance.snapshot();
    expect(account).toEqual({ method: "login", source: "computer" });
  }, 120_000);

  it("is signed out, and names no account, where the computer's CLI refuses the sign-in the keychain holds", async () => {
    const instance = await create(BUILT_IN, nativeFixture(folder()), cliEnvironment(keyring(false)));
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ state: "available", authenticated: false });
    expect(snapshot).not.toHaveProperty("account");
    expect(snapshot).not.toHaveProperty("computerAccount");
  }, 120_000);

  it("offers an added account the computer's sign-in without running it on that sign-in before it asks", async () => {
    const instance = await create(ADDED, nativeFixture(folder()), cliEnvironment(keyring()));
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ authenticated: false, computerAccount: { email: EMAIL } });
    expect(snapshot).not.toHaveProperty("account");
  }, 120_000);

  it("leaves the computer's sign-in alone when it signs out, and is offered it again", async () => {
    const fixture = nativeFixture(folder());
    const computer = keyring();
    const instance = await create(BUILT_IN, fixture, cliEnvironment(computer));
    expect(await instance.snapshot()).toMatchObject({ authenticated: true });
    await instance.signOut!();
    expect(fixture.methods()).not.toContain("logout");
    expect(computer.signedIn()).toBe(true);
    expect(readFileSync(choice(BUILT_IN), "utf8")).toBe("left");
    const after = await instance.snapshot();
    expect(after).toMatchObject({ authenticated: false, computerAccount: { email: EMAIL } });
    expect(after).not.toHaveProperty("account");
    expect(await turn(instance, "computer-after-sign-out", fixture.directory)).toMatchObject({ ok: false, stopReason: "auth_required" });

    await instance.useComputerAccount!();
    expect(readFileSync(choice(BUILT_IN), "utf8")).toBe("joined");
    expect(await instance.snapshot()).toMatchObject({ authenticated: true, account: { source: "computer", email: EMAIL } });
    expect(await turn(instance, "computer-again", fixture.directory)).toMatchObject({ ok: true });
  }, 120_000);

  it("is only offered the sign-in when it is an added account, and runs on it once it asks", async () => {
    const fixture = nativeFixture(folder());
    const computer = keyring();
    const instance = await create(ADDED, fixture, cliEnvironment(computer));
    expect(await instance.snapshot()).toMatchObject({ authenticated: false, computerAccount: { email: EMAIL } });
    await instance.useComputerAccount!();
    expect(await instance.snapshot()).toMatchObject({ authenticated: true, account: { source: "computer", email: EMAIL } });
    expect(await turn(instance, "computer-added", fixture.directory)).toMatchObject({ ok: true });
    await instance.signOut!();
    expect(fixture.methods()).not.toContain("logout");
    expect(computer.signedIn()).toBe(true);
    expect(await instance.snapshot()).toMatchObject({ authenticated: false, computerAccount: { email: EMAIL } });
  }, 120_000);

  it("refuses to use the computer's sign-in where there is none to use, or the account already runs on it", async () => {
    const instance = await create(BUILT_IN, nativeFixture(folder()), cliEnvironment(keyring()));
    await expect(instance.useComputerAccount!()).rejects.toMatchObject({ status: 409 });
    vi.mocked(computerLogin.state).mockResolvedValue("absent");
    const added = await create(ADDED, nativeFixture(folder()), cliEnvironment(keyring(false)));
    await expect(added.useComputerAccount!()).rejects.toMatchObject({ status: 409 });
  }, 120_000);

  it("takes an own sign-in over the computer's, and signing out of that one signs out of the CLI's own file, not the computer", async () => {
    const fixture = nativeFixture(folder());
    const computer = keyring();
    const instance = await create(BUILT_IN, fixture, cliEnvironment(computer));
    expect(await loginAt(fixture, antigravityProfileDirectory(BUILT_IN), "fixture-code", { FAKE_AGY_VERSION: "1.5.26", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" })).toBe(0);
    expect(existsSync(ownToken(BUILT_IN))).toBe(true);
    instance.forgetAuthentication!();
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ authenticated: true });
    expect(snapshot).not.toHaveProperty("account");

    await instance.signOut!();
    expect(fixture.methods()).toContain("logout");
    expect(existsSync(ownToken(BUILT_IN))).toBe(false);
    expect(computer.signedIn()).toBe(true);
    expect(readFileSync(choice(BUILT_IN), "utf8")).toBe("left");
    expect(await instance.snapshot()).toMatchObject({ authenticated: false, computerAccount: { email: EMAIL } });
  }, 120_000);

  it("signs in to another Google account on its own file while it runs on the computer's, and keeps it", async () => {
    const fixture = nativeFixture(folder());
    const computer = keyring();
    const instance = await create(BUILT_IN, fixture, cliEnvironment(computer));
    expect(await instance.snapshot()).toMatchObject({ authenticated: true, account: { source: "computer" } });
    const started = await instance.startAuthentication!();
    expect(started).toMatchObject({ phase: "waiting", kind: "pasted-code" });
    await instance.completeAuthentication!(started.flowId!, "fixture-code");
    expect(existsSync(ownToken(BUILT_IN))).toBe(true);
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ authenticated: true });
    expect(snapshot).not.toHaveProperty("account");
    expect(computer.signedIn()).toBe(true);
  }, 120_000);

  it("behaves as before where this server may not look at the computer's sign-in", async () => {
    vi.mocked(computerLogin.available).mockReturnValue(false);
    const fixture = nativeFixture(folder());
    const instance = await create(BUILT_IN, fixture, cliEnvironment(keyring()));
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ state: "available", authenticated: false });
    expect(snapshot).not.toHaveProperty("account");
    expect(snapshot).not.toHaveProperty("computerAccount");
    expect(await turn(instance, "computer-unavailable", fixture.directory)).toMatchObject({ ok: false, stopReason: "auth_required" });
  }, 120_000);
});
