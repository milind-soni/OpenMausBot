import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import { codexChatgptLoginMark, codexLoginCheck, codexLoginStamp, keptCodexLogin, knownCodexAccount, refreshCodexAccount, resetCodexAccounts } from "./codex-login.ts";
import { codexOwnLoginNow } from "./codex-warm.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");

describe("Codex login check", () => {
  let home: string;
  const env = (mode: string) => ({ PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEX_HOME: home, FAKE_CODEX_MODE: mode });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "omb-codex-login-"));
    chmodSync(FAKE_CLI, 0o755);
  });
  afterEach(async () => { await removeTempDir(home); });

  it("does not let a status asked before forget confirm the login again", async () => {
    const login = codexLoginCheck(FAKE_CLI);
    const asked = login.check(env("api-key-configured"));
    login.forget();
    await expect(asked).resolves.toBe("present");
    await expect(login.check(env("logged-out"))).resolves.toBe("missing");
  });
});

describe("Codex sign-in through a check that could not finish", () => {
  it("keeps the last answer; an answer that finished always counts", () => {
    const signedIn = keptCodexLogin();
    expect(signedIn({ status: "unknown", busy: true })).toBe(false);
    expect(signedIn({ status: "signed-in" })).toBe(true);
    expect(signedIn({ status: "unknown", busy: true })).toBe(true);
    expect(signedIn({ status: "unknown" })).toBe(false);
    expect(signedIn({ status: "unknown", busy: true })).toBe(false);
    expect(signedIn({ status: "signed-in" })).toBe(true);
    expect(signedIn({ status: "signed-out" })).toBe(false);
  });
});

describe("Codex's account for its login file", () => {
  let home: string;
  let log: string;
  const env = () => ({ PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEX_HOME: home, FAKE_CODEX_STARTUP_LOG: log });
  const launches = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter((line) => line.includes("initialize")).length : 0;
  // Synthetic fixtures: the fake CLI, as Codex does, names the account in the file; this code never reads it.
  const signIn = (login: object) => writeFileSync(join(home, "auth.json"), JSON.stringify(login));

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "omb-codex-account-"));
    log = join(home, "launches.ndjson");
    chmodSync(FAKE_CLI, 0o755);
    resetCodexAccounts();
  });
  afterEach(async () => { resetCodexAccounts(); await removeTempDir(home); });

  it("asks Codex once per change to the file, and holds one login across a renewed token", async () => {
    signIn({ auth_mode: "chatgpt", tokens: { account_id: "account-1", access_token: "first" } });
    expect(knownCodexAccount(env())).toBeUndefined();
    const first = await codexOwnLoginNow(FAKE_CLI, true, env());
    expect(knownCodexAccount(env())).toMatchObject({ type: "chatgpt", email: "ada@example.test", account: "account-1" });
    expect(await refreshCodexAccount(FAKE_CLI, env())).toMatchObject({ account: "account-1" });
    expect(await codexOwnLoginNow(FAKE_CLI, true, env())).toBe(first);
    expect(launches()).toBe(1);

    const before = codexLoginStamp(env());
    signIn({ auth_mode: "chatgpt", tokens: { account_id: "account-1", access_token: "renewed-later" } });
    expect(codexLoginStamp(env())).not.toBe(before);
    expect(await codexOwnLoginNow(FAKE_CLI, true, env())).toBe(first);
    expect(launches()).toBe(2);

    signIn({ auth_mode: "chatgpt", tokens: { account_id: "account-2", access_token: "first" } });
    expect(await codexOwnLoginNow(FAKE_CLI, true, env())).not.toBe(first);
    expect(await codexOwnLoginNow(FAKE_CLI, false, env())).toBeNull();
  });

  it("asks a CLI that cannot name the account once per change to the file, and lets its login status decide", async () => {
    signIn({ auth_mode: "chatgpt", tokens: { account_id: "account-1" } });
    const unsupported = (mode = "logged-in") => ({ ...env(), FAKE_CODEX_ACCOUNT_MODE: "unsupported", FAKE_CODEX_MODE: mode });
    expect(await refreshCodexAccount(FAKE_CLI, unsupported())).toBeUndefined();
    expect(await refreshCodexAccount(FAKE_CLI, unsupported())).toBeUndefined();
    const id = await codexOwnLoginNow(FAKE_CLI, true, unsupported());
    expect(await codexOwnLoginNow(FAKE_CLI, true, unsupported())).toBe(id);
    expect(launches()).toBe(1);
    // A file Codex could not name an account for still counts as ChatGPT for the refused-sign-in mark.
    expect(codexChatgptLoginMark(unsupported())).not.toBeNull();
    await expect(codexLoginCheck(FAKE_CLI).check(unsupported("logged-out"))).resolves.toBe("missing");
    const login = codexLoginCheck(FAKE_CLI);
    await expect(login.check(unsupported())).resolves.toBe("present");
    await expect(login.check(unsupported("logged-out"))).resolves.toBe("present");
    expect(launches()).toBe(1);
  });

  it("marks only a ChatGPT login, by its file, and asks nothing without one", async () => {
    signIn({ auth_mode: "chatgpt", tokens: { account_id: "account-1" } });
    await refreshCodexAccount(FAKE_CLI, env());
    expect(codexChatgptLoginMark(env())).toEqual([`codex-login:${home}`, codexLoginStamp(env())]);
    signIn({ auth_mode: "apikey", OPENAI_API_KEY: "synthetic-key" });
    await refreshCodexAccount(FAKE_CLI, env());
    expect(knownCodexAccount(env())).toMatchObject({ type: "apiKey" });
    expect(codexChatgptLoginMark(env())).toBeNull();

    rmSync(join(home, "auth.json"));
    const asked = launches();
    expect(await refreshCodexAccount(FAKE_CLI, env())).toBeNull();
    expect(codexChatgptLoginMark(env())).toBeNull();
    expect(launches()).toBe(asked);
  });
});
