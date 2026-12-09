import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import {
  COMPUTER_LOGIN_CHOICE,
  computerLogin,
  computerLoginUse,
  createComputerLogin,
  emailOfStoredLogin,
  leaveComputerLogin,
  rejoinComputerLogin,
  serverMayUseComputerLogin,
  type ProcessResult,
  type RunProcess,
} from "./antigravity-computer-login.ts";

const scratch: string[] = [];

function folder(): string {
  const directory = mkdtempSync(join(tmpdir(), "omb-antigravity-computer-login-"));
  scratch.push(directory);
  return directory;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

const stored = (document: Record<string, unknown>) => `go-keyring-base64:${Buffer.from(JSON.stringify(document)).toString("base64")}\n`;
const login = { auth_method: "consumer", id_token_email: "person@example.test", token: { access_token: "synthetic-access", refresh_token: "synthetic-refresh" } };

const attributes = (modified = "20261209122128Z") => [
  'keychain: "/Users/someone/Library/Keychains/login.keychain-db"',
  "version: 512",
  'class: "genp"',
  "attributes:",
  '    "acct"<blob>="antigravity"',
  '    "cdat"<timedate>=0x32303236313132363037313732395A00  "20261126071729Z\\000"',
  `    "mdat"<timedate>=0x32303236313230393132323132385A00  "${modified}\\000"`,
  '    "svce"<blob>="gemini"',
].join("\n");

const done = (stdout = "", code: number | null = 0): ProcessResult => ({ code, stdout, timedOut: false });

interface Keychain {
  item?: "missing" | "found" | "timeout" | "error";
  modified?: string;
  locked?: boolean;
  secret?: ProcessResult;
}

function system(keychain: Keychain) {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const run: RunProcess = async (file, args) => {
    calls.push({ file, args });
    if (file === "/usr/bin/osascript") return done(keychain.locked ? "locked\n" : "unlocked\n");
    if (args.includes("-w")) return keychain.secret ?? done(stored(login));
    switch (keychain.item ?? "found") {
      case "missing": return done("", 44);
      case "timeout": return { code: null, stdout: "", timedOut: true };
      case "error": return done("", 1);
      default: return done(attributes(keychain.modified));
    }
  };
  const secretReads = () => calls.filter((call) => call.args.includes("-w")).length;
  return { run, calls, secretReads };
}

function computer(keychain: Keychain, options: { home?: string; platform?: NodeJS.Platform; allowed?: boolean; now?: () => number } = {}) {
  const fake = system(keychain);
  return { ...fake, login: createComputerLogin({ platform: options.platform ?? "darwin", run: fake.run, home: () => options.home ?? folder(), now: options.now ?? (() => 0), allowed: () => options.allowed ?? true }) };
}

describe("the email a stored sign-in names", () => {
  it("reads id_token_email from go-keyring's base64 form, its hex form, and plain JSON", () => {
    const json = JSON.stringify(login);
    expect(emailOfStoredLogin(stored(login))).toBe("person@example.test");
    expect(emailOfStoredLogin(`go-keyring-encoded:${Buffer.from(json).toString("hex")}`)).toBe("person@example.test");
    expect(emailOfStoredLogin(json)).toBe("person@example.test");
    expect(emailOfStoredLogin(Buffer.from(stored(login).trim()).toString("hex"))).toBe("person@example.test");
  });

  it("falls back to the verified email of the id_token's claims, and to nothing when they are not verified", () => {
    const token = (claims: object) => `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
    expect(emailOfStoredLogin(stored({ id_token: token({ email: "claims@example.test", email_verified: true }) }))).toBe("claims@example.test");
    expect(emailOfStoredLogin(stored({ token: { id_token: token({ email: "nested@example.test", email_verified: true }) } }))).toBe("nested@example.test");
    expect(emailOfStoredLogin(stored({ id_token: token({ email: "claims@example.test", email_verified: false }) }))).toBeUndefined();
    expect(emailOfStoredLogin(stored({ id_token: token({ email: "claims@example.test" }) }))).toBeUndefined();
  });

  it("names nothing for what is not a sign-in, not an email, or not whole", () => {
    for (const text of ["", "not json", "[]", "null", "go-keyring-base64:@@@@", "go-keyring-encoded:zz", stored({ id_token_email: "not an email" }), stored({ id_token_email: 7 }), stored({ id_token_email: `${"x".repeat(400)}@example.test` }), stored({})]) {
      expect(emailOfStoredLogin(text), text.slice(0, 30)).toBeUndefined();
    }
    expect(emailOfStoredLogin(stored({ ...login, padding: "x".repeat(70_000) }))).toBeUndefined();
  });
});

describe("what this computer's keychain holds", () => {
  it("is present when the item is there and its keychain is unlocked, and asked for its attributes and nothing more", async () => {
    const { login: source, calls, secretReads } = computer({});
    expect(await source.state()).toBe("present");
    expect(calls.map((call) => call.file)).toEqual(["/usr/bin/security", "/usr/bin/osascript"]);
    expect(calls[0]!.args).toEqual(["find-generic-password", "-s", "gemini", "-a", "antigravity"]);
    expect(calls[1]!.args).toContain("--");
    expect(calls[1]!.args.at(-1)).toBe("/Users/someone/Library/Keychains/login.keychain-db");
    expect(secretReads()).toBe(0);
  });

  it("is absent when the item is not there, without asking whether the keychain is locked", async () => {
    const { login: source, calls } = computer({ item: "missing" });
    expect(await source.state()).toBe("absent");
    expect(calls.map((call) => call.file)).toEqual(["/usr/bin/security"]);
  });

  it("is unknown when the keychain is locked, did not answer, or failed, so nothing is started that could raise its dialog", async () => {
    for (const keychain of [{ locked: true }, { item: "timeout" as const }, { item: "error" as const }]) {
      const { login: source, secretReads } = computer(keychain);
      expect(await source.state(), JSON.stringify(keychain)).toBe("unknown");
      expect(await source.email(), JSON.stringify(keychain)).toBeUndefined();
      expect(secretReads()).toBe(0);
    }
  });

  it("is looked at nowhere but on macOS, and nowhere this server is shared, boxed or sealed", async () => {
    for (const options of [{ platform: "linux" as const }, { platform: "win32" as const }, { allowed: false }]) {
      const { login: source, calls } = computer({}, options);
      expect(source.available(), JSON.stringify(options)).toBe(false);
      expect(await source.state()).toBe("absent");
      expect(await source.email()).toBeUndefined();
      expect(calls).toEqual([]);
    }
  });

  it("is asked once for callers that come together, and again only after a few seconds", async () => {
    let now = 0;
    const { login: source, calls } = computer({}, { now: () => now });
    await Promise.all([source.state(), source.state(), source.email()]);
    const first = calls.filter((call) => call.file === "/usr/bin/security" && !call.args.includes("-w")).length;
    expect(first).toBe(1);
    now = 4_000;
    await source.state();
    expect(calls.filter((call) => call.file === "/usr/bin/security" && !call.args.includes("-w")).length).toBe(1);
    now = 6_000;
    await source.state();
    expect(calls.filter((call) => call.file === "/usr/bin/security" && !call.args.includes("-w")).length).toBe(2);
  });
});

describe("the account of this computer's sign-in", () => {
  it("is the email the stored sign-in names, read once for each rewrite of the item", async () => {
    let now = 0;
    const keychain: Keychain = { modified: "20261209122128Z" };
    const { login: source, secretReads } = computer(keychain, { now: () => now });
    expect(await source.email()).toBe("person@example.test");
    expect(await source.email()).toBe("person@example.test");
    expect(secretReads()).toBe(1);
    now = 10_000;
    expect(await source.email()).toBe("person@example.test");
    expect(secretReads()).toBe(1);
    keychain.modified = "20261209130000Z";
    keychain.secret = done(stored({ ...login, id_token_email: "other@example.test" }));
    now = 20_000;
    expect(await source.email()).toBe("other@example.test");
    expect(secretReads()).toBe(2);
  });

  it("is asked for once when callers come together", async () => {
    const { login: source, secretReads } = computer({});
    expect(await Promise.all([source.email(), source.email(), source.email()])).toEqual(["person@example.test", "person@example.test", "person@example.test"]);
    expect(secretReads()).toBe(1);
  });

  it("falls back to the address the Antigravity app last signed in with, and does not ask the keychain again for an item it refused", async () => {
    const home = folder();
    const storage = join(home, "Library", "Application Support", "Antigravity");
    mkdirSync(storage, { recursive: true });
    writeFileSync(join(storage, "app_storage.json"), JSON.stringify({ "agy.onboarding.lastLoginUsername": "app@example.test", other: "x" }));
    let now = 0;
    const { login: source, secretReads } = computer({ secret: done("", 51) }, { home, now: () => now });
    expect(await source.email()).toBe("app@example.test");
    now = 30_000;
    expect(await source.email()).toBe("app@example.test");
    expect(secretReads()).toBe(1);
    const timedOut = computer({ secret: { code: null, stdout: "", timedOut: true } }, { home });
    expect(await timedOut.login.email()).toBe("app@example.test");
  });

  it("is nothing when neither the sign-in nor the app names one, and when the app's file is not a plain small JSON with an email", async () => {
    const home = folder();
    expect(await computer({ secret: done("", 51) }, { home }).login.email()).toBeUndefined();
    const storage = join(home, "Library", "Application Support", "Antigravity");
    mkdirSync(storage, { recursive: true });
    for (const text of ["not json", "[]", JSON.stringify({ "agy.onboarding.lastLoginUsername": "no email" }), JSON.stringify({ "agy.onboarding.lastLoginUsername": 5 }), JSON.stringify({ pad: "x".repeat(1_100_000) })]) {
      writeFileSync(join(storage, "app_storage.json"), text);
      expect(await computer({ secret: done("", 51) }, { home }).login.email(), text.slice(0, 30)).toBeUndefined();
    }
  });

  it("never hands back the stored sign-in itself", async () => {
    const { login: source } = computer({});
    const email = await source.email();
    expect(JSON.stringify([email, await source.state()])).not.toMatch(/synthetic-access|synthetic-refresh|go-keyring/u);
  });
});

describe("where this computer's sign-in may be used at all", () => {
  it("is on a server that is one person's own computer", () => {
    expect(serverMayUseComputerLogin({}, () => false)).toBe(true);
    expect(serverMayUseComputerLogin({ OMB_DESKTOP_PARENT: "1", OMB_DATA_DIR: "/somewhere" }, () => false)).toBe(true);
  });

  it("is off in a sealed fixture, the test runner, a boxed engine, a Cloud and a hosted workspace, which share or are not this computer", () => {
    for (const env of [{ OMB_TEST_SEALED_PATH: "1" }, { VITEST: "true" }, { OMB_CLOUD_ROLE: "home" }, { OMB_CLOUD_ROLE: "team" }, { OMB_CLOUD_MACHINE_ID: "machine-1" }, { OMB_ADMIN_URL: "https://admin.example.test" }, { OMB_ADMIN_WORKSPACE: "acme" }, { OMB_ADMIN_MEMBERSHIP: "1" }]) {
      expect(serverMayUseComputerLogin(env, () => false), JSON.stringify(env)).toBe(false);
    }
    expect(serverMayUseComputerLogin({}, () => true)).toBe(false);
  });
});

describe("whether an account runs on this computer's sign-in", () => {
  function profile() {
    const directory = folder();
    mkdirSync(join(directory, "antigravity-acp"), { recursive: true });
    return { directory, token: join(directory, "antigravity-acp", "antigravity-oauth-token") };
  }
  const present = (state: "present" | "absent" | "unknown" = "present", available = true) => {
    vi.spyOn(computerLogin, "available").mockReturnValue(available);
    vi.spyOn(computerLogin, "state").mockResolvedValue(state);
  };

  it("follows it unasked where that is how the account is, and is only offered it otherwise", async () => {
    const { directory, token } = profile();
    present();
    expect(await computerLoginUse(directory, token, true)).toBe("following");
    expect(await computerLoginUse(directory, token, false)).toBe("offered");
  });

  it("leaves it after Sign out, and takes it up again on request, for either kind of account", async () => {
    const { directory, token } = profile();
    present();
    await leaveComputerLogin(directory);
    expect(readFileSync(join(directory, COMPUTER_LOGIN_CHOICE), "utf8")).toBe("left");
    expect(await computerLoginUse(directory, token, true)).toBe("offered");
    expect(await computerLoginUse(directory, token, false)).toBe("offered");
    await rejoinComputerLogin(directory);
    expect(await computerLoginUse(directory, token, true)).toBe("following");
    expect(await computerLoginUse(directory, token, false)).toBe("following");
  });

  it("ignores a choice file that says anything else", async () => {
    const { directory, token } = profile();
    present();
    writeFileSync(join(directory, COMPUTER_LOGIN_CHOICE), "joined and more");
    expect(await computerLoginUse(directory, token, true)).toBe("following");
    expect(await computerLoginUse(directory, token, false)).toBe("offered");
  });

  it("is never used over a sign-in of the account's own", async () => {
    const { directory, token } = profile();
    present();
    await rejoinComputerLogin(directory);
    writeFileSync(token, "{}");
    expect(await computerLoginUse(directory, token, true)).toBe("none");
    expect(await computerLoginUse(directory, token, false)).toBe("none");
  });

  it("is none while the computer has no sign-in to use, the keychain cannot be read, or this server may not look", async () => {
    const { directory, token } = profile();
    for (const [state, available] of [["absent", true], ["unknown", true], ["present", false]] as const) {
      vi.restoreAllMocks();
      present(state, available);
      expect(await computerLoginUse(directory, token, true), `${state} ${available}`).toBe("none");
    }
  });
});
