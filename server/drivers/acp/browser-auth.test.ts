import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { droidFixture } from "../../testing/droid-fixture.ts";
import { AcpBrowserAuth, type AcpBrowserSignInSpec } from "./browser-auth.ts";

const fakeCli = join(import.meta.dirname, "../../testing/fake-vibe-acp-signin.mjs");

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "acp-browser-auth-"));
}

function spec(overrides: Partial<AcpBrowserSignInSpec> = {}): AcpBrowserSignInSpec {
  return {
    product: "Mistral",
    methodId: (methods) => methods.some((method) => method.id === "browser-auth") ? "browser-auth" : null,
    failure: (stage, detail) => `${stage}${detail ? ` (${detail})` : ""}`,
    ...overrides,
  };
}

const homes: string[] = [];
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

const soon = { timeout: 10_000, interval: 100 };

describe("Droid browser sign-in", () => {
  it("pairs only on demand through exec -o acp and removes only the selected home's credentials", async () => {
    const droid = await droidFixture({ profile: "pair", settings: { modelFavorites: ["second"] } });
    const { instance, factory, home, calls } = droid;
    try {
      expect(instance.authenticationMethod).toBe("browser-url");
      expect(calls("authenticate")).toEqual([]);
      const started = await instance.startAuthentication!();
      expect(started.phase).toBe("waiting");
      await expect.poll(async () => (await instance.getAuthentication!(started.flowId!)).phase, soon).toBe("succeeded");
      expect(calls("authenticate")).toMatchObject([{ argv: ["exec", "-o", "acp"], params: { methodId: "device-pairing" } }]);
      await expect.poll(() => instance.models.options.map((model) => model.id), soon).toContain("second");
      expect(existsSync(join(factory, "auth.v2.loginkeychain"))).toBe(true);
      for (const name of ["auth.v2.file", "auth.v2.keyring"]) writeFileSync(join(factory, name), "fixture");
      mkdirSync(join(home, ".factory"), { recursive: true });
      const outside = join(home, ".factory", "auth.v2.file");
      writeFileSync(outside, "separate");
      await instance.signOut!();
      for (const name of ["auth.v2.file", "auth.v2.loginkeychain", "auth.v2.keyring"]) expect(existsSync(join(factory, name))).toBe(false);
      expect(readFileSync(outside, "utf8")).toBe("separate");
      expect(JSON.parse(readFileSync(join(factory, "settings.json"), "utf8"))).toEqual({ modelFavorites: ["second"] });
    } finally {
      await droid.dispose();
    }
  });

  it("refuses an API-key sign-out before removing any login", async () => {
    const droid = await droidFixture({ apiKey: "fixture" });
    try {
      const file = join(droid.factory, "auth.v2.loginkeychain");
      writeFileSync(file, "paired");
      await expect(droid.instance.signOut!()).rejects.toThrow("signed in by an API key");
      expect(readFileSync(file, "utf8")).toBe("paired");
    } finally {
      await droid.dispose();
    }
  });

  it("keeps the pairing flow ID on two consecutive waiting polls before success", async () => {
    const gateDir = tempHome();
    homes.push(gateDir);
    const gate = join(gateDir, "pair.gate");
    const droid = await droidFixture({ profile: "pair-hold", pairGate: gate });
    try {
      const started = await droid.instance.startAuthentication!();
      expect(started.phase).toBe("waiting");
      expect(started.flowId).toMatch(/^[0-9a-f-]{36}$/);
      const first = await droid.instance.getAuthentication!(started.flowId!);
      expect(first).toMatchObject({ phase: "waiting", flowId: started.flowId });
      const second = await droid.instance.getAuthentication!(started.flowId!);
      expect(second).toMatchObject({ phase: "waiting", flowId: started.flowId });
      writeFileSync(gate, "write");
      await expect.poll(async () => (await droid.instance.getAuthentication!(started.flowId!)).phase, soon).toBe("succeeded");
      expect((await droid.instance.getAuthentication!(started.flowId!)).flowId).toBe(started.flowId);
    } finally {
      await droid.dispose();
    }
  });

  it("does not try factory-api-key if the CLI lacks device pairing", async () => {
    const droid = await droidFixture({ profile: "legacy" });
    try {
      const started = await droid.instance.startAuthentication!();
      await expect.poll(async () => (await droid.instance.getAuthentication!(started.flowId!)).phase, soon).toBe("failed");
      expect(droid.calls("authenticate")).toEqual([]);
    } finally {
      await droid.dispose();
    }
  });

  it("does not short-circuit pairing when a pre-existing auth marker exists before start()", async () => {
    const gateDir = tempHome();
    homes.push(gateDir);
    const gate = join(gateDir, "pair.gate");
    const droid = await droidFixture({ profile: "pair-hold", pairGate: gate });
    try {
      writeFileSync(join(droid.factory, "auth.v2.loginkeychain"), "stale-marker");
      const started = await droid.instance.startAuthentication!();
      expect(started.phase).toBe("waiting");
      expect((await droid.instance.getAuthentication!(started.flowId!)).phase).toBe("waiting");
      await expect.poll(() => droid.calls("authenticate").length, soon).toBe(1);
      expect((await droid.instance.getAuthentication!(started.flowId!)).phase).toBe("waiting");

      writeFileSync(gate, "fail");
      await expect.poll(async () => (await droid.instance.getAuthentication!(started.flowId!)).phase, soon).toBe("failed");

      rmSync(gate, { force: true });
      const second = await droid.instance.startAuthentication!();
      await expect.poll(() => droid.calls("authenticate").length, soon).toBe(2);
      expect((await droid.instance.getAuthentication!(second.flowId!)).phase).toBe("waiting");
      writeFileSync(gate, "write");
      await expect.poll(async () => (await droid.instance.getAuthentication!(second.flowId!)).phase, soon).toBe("succeeded");
    } finally {
      await droid.dispose();
    }
  });

  it("does not succeed pairing when 1 of 2 old auth markers is deleted, and detects same-size rewrites with identical mtimeNs", async () => {
    const gateDir = tempHome();
    homes.push(gateDir);
    const gate = join(gateDir, "pair.gate");
    const droid = await droidFixture({ profile: "pair-hold", pairGate: gate });
    try {
      const oldFile = join(droid.factory, "auth.v2.file");
      const keychain = join(droid.factory, "auth.v2.loginkeychain");
      writeFileSync(oldFile, "old-file");
      writeFileSync(keychain, "old-token");
      const pinned = new Date(Math.floor(Date.now() / 1000) * 1000);
      utimesSync(keychain, pinned, pinned);
      const before = statSync(keychain, { bigint: true });

      const started = await droid.instance.startAuthentication!();
      await expect.poll(() => droid.calls("authenticate").length, soon).toBe(1);
      expect((await droid.instance.getAuthentication!(started.flowId!)).phase).toBe("waiting");

      // Deleting 1 of 2 pre-existing markers leaves the other untouched and must not succeed pairing.
      rmSync(oldFile, { force: true });
      expect((await droid.instance.getAuthentication!(started.flowId!)).phase).toBe("waiting");

      // A same-size rewrite whose mtime is restored still advances ctimeNs and completes pairing.
      writeFileSync(keychain, "new-token");
      utimesSync(keychain, pinned, pinned);
      const after = statSync(keychain, { bigint: true });
      expect(after.size).toBe(before.size);
      expect(after.mtimeNs).toBe(before.mtimeNs);
      await expect.poll(async () => (await droid.instance.getAuthentication!(started.flowId!)).phase, soon).toBe("succeeded");
    } finally {
      await droid.dispose();
    }
  });
});

function makeAuth(home: string, ready: string, mode?: string): AcpBrowserAuth {
  return new AcpBrowserAuth(spec({ args: [fakeCli] }), {
    cli: process.execPath,
    environment: () => ({ ...process.env, HOME: home, FAKE_VIBE_READY: ready, ...(mode ? { FAKE_VIBE_MODE: mode } : {}) }),
    startupTimeoutMs: 30_000,
  });
}

describe.skipIf(process.platform === "win32")("AcpBrowserAuth", () => {
  it("holds authenticate open and succeeds once the readiness probe says signed in", async () => {
    const home = tempHome();
    homes.push(home);
    const ready = join(home, "ready");
    const auth = makeAuth(home, ready);
    const started = await auth.start();
    expect(started).toMatchObject({ phase: "waiting", authorizationUrl: null });
    const status = await auth.get(started.flowId!);
    expect(status.phase).toBe("waiting");
    expect(status.flowId).toBe(started.flowId);
    writeFileSync(ready, "signed-in");
    await expect.poll(async () => (await auth.get(started.flowId!)).phase, soon).toBe("succeeded");
    await auth.dispose();
  });

  it("keeps the Mistral Vibe flow ID on two consecutive waiting polls before success", async () => {
    const home = tempHome();
    homes.push(home);
    const ready = join(home, "ready");
    const auth = makeAuth(home, ready);
    const started = await auth.start();
    expect(started.phase).toBe("waiting");
    expect(started.flowId).toMatch(/^[0-9a-f-]{36}$/);
    const first = await auth.get(started.flowId!);
    expect(first).toMatchObject({ phase: "waiting", flowId: started.flowId });
    const second = await auth.get(started.flowId!);
    expect(second).toMatchObject({ phase: "waiting", flowId: started.flowId });
    writeFileSync(ready, "signed-in");
    await expect.poll(async () => (await auth.get(started.flowId!)).phase, soon).toBe("succeeded");
    expect((await auth.get(started.flowId!)).flowId).toBe(started.flowId);
    await auth.dispose();
  });

  it("holds the sign-in open past the startup window: the startup timer bounds the handshake, not the person's wait", async () => {
    const home = tempHome();
    homes.push(home);
    const ready = join(home, "ready");
    let failedMessage: string | null = null;
    const auth = new AcpBrowserAuth(spec({ args: [fakeCli], failure: (stage) => { failedMessage = stage; return stage; } }), {
      cli: process.execPath,
      environment: () => ({ ...process.env, HOME: home, FAKE_VIBE_READY: ready }),
      startupTimeoutMs: 8_000, lifetimeMs: 20_000,
    });
    const started = await auth.start();
    await new Promise((resolve) => setTimeout(resolve, 9_500));
    // The startup timer covers the handshake alone; authenticate keeps the flow open for the full window.
    expect((await auth.get(started.flowId!)).phase).toBe("waiting");
    expect(failedMessage).toBeNull();
    await auth.dispose();
  });

  it("cancel ends the held flow without success", async () => {
    const home = tempHome();
    homes.push(home);
    const auth = makeAuth(home, join(home, "ready"));
    const started = await auth.start();
    await auth.cancel();
    await expect(auth.get(started.flowId!)).resolves.toMatchObject({ phase: "cancelled" });
    await auth.dispose();
  });

  it("fails with the processEnded stage when the engine exits before answering", async () => {
    const home = tempHome();
    homes.push(home);
    const auth = makeAuth(home, join(home, "ready"), "exit-after-init");
    const started = await auth.start();
    await expect.poll(async () => (await auth.get(started.flowId!)).phase, soon).toBe("failed");
    await auth.dispose();
  });

  it("fails at the start stage when the engine offers no authentication methods", async () => {
    const home = tempHome();
    homes.push(home);
    const auth = makeAuth(home, join(home, "ready"), "no-methods");
    const started = await auth.start();
    await expect.poll(async () => (await auth.get(started.flowId!)).phase, soon).toBe("failed");
    await auth.dispose();
  });

  it("never leaks the engine's own refusal words — the stage decides the message", async () => {
    const home = tempHome();
    homes.push(home);
    const auth = makeAuth(home, join(home, "ready"), "refused");
    const started = await auth.start();
    await expect.poll(async () => (await auth.get(started.flowId!)).phase, soon).toBe("failed");
    const status = await auth.get(started.flowId!);
    expect(JSON.stringify(status)).not.toContain("secret-token-do-not-leak");
    await auth.dispose();
  });

  it("refuses an unknown flow id", async () => {
    const home = tempHome();
    homes.push(home);
    const auth = makeAuth(home, join(home, "ready"));
    await expect(auth.get("no-such-flow")).rejects.toThrow();
    await auth.dispose();
  });

  it("signOut runs the spec's removeCredentials", async () => {
    const home = tempHome();
    homes.push(home);
    const removed: string[] = [];
    const auth = new AcpBrowserAuth(spec({ removeCredentials: (env) => { removed.push(env.HOME!); } }), {
      cli: process.execPath,
      environment: () => ({ ...process.env, HOME: home }),
    });
    await auth.signOut();
    expect(removed).toEqual([home]);
    await auth.dispose();
  });

  it("refuses to sign out an engine an API key signs in, and removes nothing", async () => {
    const home = tempHome();
    homes.push(home);
    const removed: string[] = [];
    const auth = new AcpBrowserAuth(spec({
      removeCredentials: (env) => { removed.push(env.HOME!); },
      signedIn: () => true,
      signedInByApiKey: (env) => Boolean(env.MISTRAL_API_KEY),
    }), { cli: process.execPath, environment: () => ({ ...process.env, HOME: home, MISTRAL_API_KEY: "fixture-key" }) });
    await expect(auth.signOut()).rejects.toThrow("Mistral is signed in by an API key here");
    expect(removed).toEqual([]);
    await auth.dispose();
  });

  it("reports a sign-out the engine contradicts instead of success", async () => {
    const home = tempHome();
    homes.push(home);
    let signedIn = true;
    const removed: string[] = [];
    const auth = new AcpBrowserAuth(spec({ removeCredentials: (env) => { removed.push(env.HOME!); }, signedIn: () => signedIn }), {
      cli: process.execPath,
      environment: () => ({ ...process.env, HOME: home }),
    });
    await expect(auth.signOut()).rejects.toThrow("Mistral still reports a sign-in on this server");
    expect(removed).toEqual([home]);
    signedIn = false;
    removed.length = 0;
    await auth.signOut();
    expect(removed).toEqual([home]);
    await auth.dispose();
  });

  it("appends the server hint when the cli path is missing (ENOENT)", async () => {
    const home = tempHome();
    homes.push(home);
    const auth = new AcpBrowserAuth(
      spec({ serverHint: "this sign-in happens on the computer running OpenMausBot" }),
      { cli: join(home, "missing-cli"), environment: () => ({ ...process.env, HOME: home }) },
    );
    // A missing cli reports ENOENT asynchronously, after start has already resolved as waiting.
    const started = await auth.start();
    await expect.poll(async () => (await auth.get(started.flowId!)).phase, soon).toBe("failed");
    const status = await auth.get(started.flowId!);
    expect(status.message).toContain("computer running OpenMausBot");
    await auth.dispose();
  });

  it("reports authenticated through onAuthenticated", async () => {
    const home = tempHome();
    homes.push(home);
    const ready = join(home, "ready");
    let notified: string | null = null;
    const auth = new AcpBrowserAuth(spec({ args: [fakeCli] }), {
      cli: process.execPath,
      environment: () => ({ ...process.env, HOME: home, FAKE_VIBE_READY: ready }),
      startupTimeoutMs: 30_000,
      onAuthenticated: async () => { notified = "yes"; },
    });
    const started = await auth.start();
    writeFileSync(ready, "signed-in");
    await expect.poll(async () => (await auth.get(started.flowId!)).phase, soon).toBe("succeeded");
    expect(notified).toBe("yes");
    await auth.dispose();
  });
});
