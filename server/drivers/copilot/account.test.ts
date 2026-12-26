// The GitHub account behind Copilot, on a stand-in for the SDK that keeps its logins where the CLI does.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "../../testing/cleanup.ts";
import * as fakeSdk from "../../testing/fake-copilot-sdk.ts";
import type { FakeCopilot } from "../../testing/fake-copilot-sdk.ts";
import { readAccount, signIn, signOut } from "./account.ts";
import { startCopilot, type CopilotSdk } from "./sdk.ts";

let home: string;

beforeEach(() => { home = mkdtempSync(join(tmpdir(), "omb-copilot-account-")); });
afterEach(() => removeTempDir(home));

const configFile = () => join(home, ".copilot", "config.json");
const config = () => JSON.parse(readFileSync(configFile(), "utf8").replace(/^\/\/.*$/gm, ""));
const calls = (call: string): any[] => (existsSync(join(home, "calls.jsonl")) ? readFileSync(join(home, "calls.jsonl"), "utf8").trim().split("\n") : [])
  .map((line) => JSON.parse(line)).filter((entry) => entry.call === call);

/** Each call is a CLI process of its own, as each command of the engine process is. */
async function copilot(script: FakeCopilot, more: Record<string, string> = {}) {
  const env = { HOME: home, USERPROFILE: home, FAKE_COPILOT: JSON.stringify(script), FAKE_COPILOT_LOG: join(home, "calls.jsonl"), ...more };
  return { env, client: await startCopilot({ sdk: fakeSdk as unknown as CopilotSdk, command: { path: "/cli/copilot", args: [] }, env, cwd: home, version: "1.2.3" }) };
}

async function read(script: FakeCopilot) {
  const { client, env } = await copilot(script);
  return readAccount(client, env);
}

async function logIn(script: FakeCopilot, { keepInFile = false, ...more }: { keepInFile?: boolean; COPILOT_GH_HOST?: string } = {}) {
  const { client, env } = await copilot({ account: "saved", ...script }, more);
  const show = vi.fn();
  await signIn({ client, env, cwd: home, keepInFile, show });
  return show.mock.calls;
}

const own = { providers: [{ provider: { name: "local", type: "openai", baseUrl: "http://127.0.0.1:1" } }], models: [{ id: "llama", provider: "local", name: "Llama" }] };
const NOBODY = { user: { copilot_plan: "free", chat_enabled: false, can_signup_for_limited: true } };

describe("the account Copilot uses", () => {
  it("has a name, a plan, limits and models", async () => {
    const quota = {
      premium_interactions: { isUnlimitedEntitlement: false, entitlementRequests: 1500, remainingPercentage: 62.5, resetDate: "2020-01-01T00:00:00Z" },
      chat: { isUnlimitedEntitlement: true, entitlementRequests: -1, remainingPercentage: 100 },
      completions: { isUnlimitedEntitlement: false, entitlementRequests: 100, remainingPercentage: 0 },
    };
    const reading = await read({ account: { login: "octo", user: { copilot_plan: "individual_pro", quota_reset_date_utc: "2040-01-01T00:00:00Z" }, quota } });
    expect(reading).toMatchObject({ version: "1.0.129", signedIn: true, ownLogin: true, login: "octo", plan: "Copilot Pro+", models: { default: "auto" } });
    expect(reading.models!.options.map(({ id }) => id)).toEqual(["auto", "gpt-5.4", "claude-haiku-4.5"]);
    expect(reading.limits).toEqual([{ label: "Monthly", usedPercent: 37.5, resetsAt: "2040-01-01T00:00:00.000Z" }]);
  });

  it("is told apart from none, from one without Copilot and from a login GitHub took back", async () => {
    expect(await read({ account: null })).toMatchObject({ signedIn: false, ownLogin: false, unlisted: { failure: "signed_out" } });
    expect(await read({ account: { login: "nobody", ...NOBODY } })).toMatchObject({ signedIn: true, noCopilot: { canSignUp: true }, unlisted: { failure: "account_refused" } });
    expect(await read({ account: { login: "octo", revoked: true } })).toMatchObject({ signedIn: false, ownLogin: false, unlisted: { failure: "signed_out" } });
  });

  it("is not needed for models of the person's own", async () => {
    const only = { default: "local/llama", options: [{ id: "local/llama", own: true }] };
    expect(await read({ account: null, own })).toMatchObject({ signedIn: false, models: only });
    expect(await read({ account: { login: "nobody", ...NOBODY }, own })).toMatchObject({ signedIn: true, noCopilot: { canSignUp: true }, models: only });
  });
});

describe("signing in to Copilot", () => {
  it("shows GitHub's page and code, and leaves the login with Copilot", async () => {
    expect(await logIn({})).toEqual([["https://github.com/login/device", "ABCD-1234"]]);
    expect(await read({ account: "saved" })).toMatchObject({ signedIn: true, ownLogin: true, login: "octo" });
  });

  it("goes over to another account, also while the first one is still signed in", async () => {
    await logIn({});
    await logIn({ signIn: { login: "hubot" } });
    expect(await read({ account: "saved" })).toMatchObject({ login: "hubot" });
  });

  it("uses the company's own address, and no other", async () => {
    expect(await logIn({}, { COPILOT_GH_HOST: "https://acme.ghe.com/" })).toEqual([["https://acme.ghe.com/login/device", "ABCD-1234"]]);
    expect(await logIn({}, { COPILOT_GH_HOST: "github.acme.com" })).toEqual([["https://github.com/login/device", "ABCD-1234"]]);
  });

  it("asks no file to keep the login unless that was allowed", async () => {
    await expect(logIn({ signIn: { keychain: false } })).rejects.toMatchObject({ failure: "not_saved" });
    expect(existsSync(configFile())).toBe(false);
    await logIn({ signIn: { keychain: false } }, { keepInFile: true });
    expect(await read({ account: "saved" })).toMatchObject({ login: "octo" });
  });

  it.each([
    ["other", "The authorization request was denied.", "declined"],
    ["other", "The device_code has expired.", "expired"],
    ["tenant-denied", "Your enterprise does not allow this.", "company"],
    ["other", "GenericFailure, request failed: error sending request for url (https://github.com/login/device/code)", "unreachable"],
    ["other", "State file error: Refusing to overwrite config.json", "bad_settings"],
    ["other", "Something else", "failed"],
  ])("tells why it did not finish: %s, %s", async (reason, message, failure) => {
    await expect(logIn({ signIn: { fails: { reason, message } } })).rejects.toMatchObject({ failure, message });
  });
});

describe("signing Copilot out", () => {
  async function logOut(script: FakeCopilot) {
    const { client, env } = await copilot(script);
    await signOut(client, env);
  }

  it("ends every login Copilot keeps", async () => {
    await logIn({});
    await logIn({ signIn: { login: "hubot" } });
    await logOut({ account: "saved" });
    expect(await read({ account: "saved" })).toMatchObject({ signedIn: false });
  });

  it("takes them out of Copilot's own file where there is no keychain to ask, and leaves the rest of it", async () => {
    mkdirSync(join(home, ".copilot"));
    writeFileSync(configFile(), `// Managed by Copilot.\n${JSON.stringify({ trustedFolders: ["/work"], authTokens: { x: {} }, loggedInUsers: [{ host: "https://github.com", login: "octo" }] })}`);
    await logOut({ account: "saved", signOutFails: "Failed to delete from keychain: no secret service" });
    expect(readFileSync(configFile(), "utf8")).toMatch(/^\/\/ Managed by Copilot\.\n/);
    expect(config()).toEqual({ trustedFolders: ["/work"] });
  });

  it("does not touch a token or the GitHub CLI's login", async () => {
    for (const type of ["token", "gh-cli"]) await logOut({ account: { login: "octo", type } });
    expect(calls("signOut")).toEqual([]);
  });
});
