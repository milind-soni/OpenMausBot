import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMcpSignInKey } from "../electron/mcp-sign-in-key.mjs";
import { boxEnvironmentAllows } from "./bot-box/env.ts";
import { MCP_SIGN_IN_KEY_ENV, sealedFileOf, takeSignInSeal, type SignInSeal } from "./mcp-oauth-sealed.ts";
import { McpOAuthStore } from "./mcp-oauth-store.ts";
import { excludedWorkspaceAuthPath } from "./workspace-backup-policy.ts";

const URL_A = "https://mcp.example.com/mcp";
const URL_B = "https://other.example.com/mcp";
const SECRETS = ["at-secret", "rt-secret", "client-secret", "rt-spent"];
const PLAIN: SignInSeal = { kind: "plain" };
let dir: string;
let file: string;
let sealedFile: string;
let seal: SignInSeal;

const sealedWith = (key = randomBytes(32)): SignInSeal => ({ kind: "sealed", key });
const signedIn = (access = "at-secret", refresh = "rt-secret") =>
  ({ url: URL_A, state: "signed-in" as const, clientId: "c1", clientSecret: "client-secret", tokenAuth: "client_secret_post" as const, tokens: { access, refresh, expiresAt: 5 } });
const noSecretIn = (path: string) => {
  const text = readFileSync(path, "utf8");
  for (const secret of SECRETS) expect(text).not.toContain(secret);
};
/** What the app wrote before this change: a plain file with a sign-in and a spent refresh mark. */
const writeOldFile = () => writeFileSync(file, JSON.stringify({ servers: { docs: signedIn() }, spentRefresh: { docs: "rt-spent" } }, null, 2), { mode: 0o600 });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ombt."));
  file = join(dir, "mcp-oauth.json");
  sealedFile = sealedFileOf(file);
  seal = sealedWith();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("sealed MCP sign-ins", () => {
  it("keeps sign-ins and spent marks only in the sealed owner-only file, across a restart", () => {
    const store = new McpOAuthStore(file, seal);
    store.put("docs", signedIn());
    store.markSpentRefresh("docs", "rt-spent");
    expect(existsSync(file)).toBe(false);
    if (process.platform !== "win32") expect(statSync(sealedFile).mode & 0o777).toBe(0o600);
    noSecretIn(sealedFile);
    const restarted = new McpOAuthStore(file, seal);
    expect(restarted.get("docs", URL_A)).toEqual(signedIn());
    expect(restarted.spentRefreshFor("docs")).toBe("rt-spent");
    restarted.delete("docs");
    expect(new McpOAuthStore(file, seal).get("docs", URL_A)).toBeUndefined();
    expect(new McpOAuthStore(file, seal).spentRefreshFor("docs")).toBeUndefined();
  });

  it("moves the plain file's sign-ins in on first start and removes the plain file", () => {
    writeOldFile();
    const store = new McpOAuthStore(file, seal);
    expect(existsSync(file)).toBe(false);
    noSecretIn(sealedFile);
    expect(store.get("docs", URL_A)).toEqual(signedIn());
    expect(store.spentRefreshFor("docs")).toBe("rt-spent");
  });

  it("loses no sign-in when the app stops between sealing and removing the plain file, and never merges it twice", () => {
    writeOldFile();
    const kept = join(dir, "before.json");
    copyFileSync(file, kept);
    const first = new McpOAuthStore(file, seal);
    // The plain file is back exactly as it was: the state a crash after sealing, or a removal that failed, leaves.
    copyFileSync(kept, file);
    // The sign-in refreshes meanwhile: the plain file's refresh token is now spent and must not come back.
    first.markSpentRefresh("docs", "rt-secret");
    first.put("docs", signedIn("at-new", "rt-new"));
    const restarted = new McpOAuthStore(file, seal);
    expect(existsSync(file)).toBe(false);
    expect(restarted.get("docs", URL_A)?.tokens).toEqual({ access: "at-new", refresh: "rt-new", expiresAt: 5 });
    expect(restarted.spentRefreshFor("docs")).toBe("rt-secret");
  });

  it("loses no sign-in when the app stops before the sealed file is written", () => {
    writeOldFile();
    // An interrupted atomic write leaves only its temporary file: the sealed file itself is absent.
    writeFileSync(`${sealedFile}.123.0a1b2c3d-0000-4000-8000-000000000000.tmp`, "{\"v\":1,\"iv\":\"tru", { mode: 0o600 });
    expect(new McpOAuthStore(file, seal).get("docs", URL_A)).toEqual(signedIn());
    expect(existsSync(file)).toBe(false);
  });

  it("an older app afterwards finds nothing and shows signed out; what it signs in to is moved in on the next start", () => {
    writeOldFile();
    new McpOAuthStore(file, seal);
    // The previous release read the plain file exactly as the plain store does.
    const older = new McpOAuthStore(file, PLAIN);
    expect(older.get("docs", URL_A)).toBeUndefined();
    expect(older.spentRefreshFor("docs")).toBeUndefined();
    older.put("other", { url: URL_B, state: "signed-in", tokens: { access: "at-older" } });
    const upgraded = new McpOAuthStore(file, seal);
    expect(existsSync(file)).toBe(false);
    expect(upgraded.get("docs", URL_A)).toEqual(signedIn());
    expect(upgraded.get("other", URL_B)?.tokens?.access).toBe("at-older");
  });

  it("a plain record without tokens, written by an older run, never replaces a sealed sign-in", () => {
    writeOldFile();
    new McpOAuthStore(file, seal);
    // An older release probes the server, finds no sign-in, and records that it needs one.
    new McpOAuthStore(file, PLAIN).put("docs", { url: URL_A, state: "needs-sign-in" });
    const upgraded = new McpOAuthStore(file, seal);
    expect(upgraded.get("docs", URL_A)).toEqual(signedIn());
    expect(existsSync(file)).toBe(false);
  });

  it("the plain file wins over the sealed one for the same server when it holds tokens", () => {
    const store = new McpOAuthStore(file, seal);
    store.put("docs", signedIn("at-sealed", "rt-sealed"));
    writeFileSync(file, JSON.stringify({ servers: { docs: signedIn("at-plain", "rt-plain") } }), { mode: 0o600 });
    expect(new McpOAuthStore(file, seal).get("docs", URL_A)?.tokens?.access).toBe("at-plain");
  });

  it("shows signed out under another key, and sets the unreadable file aside instead of overwriting it", () => {
    new McpOAuthStore(file, seal).put("docs", signedIn());
    const before = readFileSync(sealedFile, "utf8");
    const other = new McpOAuthStore(file, sealedWith());
    expect(other.get("docs", URL_A)).toBeUndefined();
    other.put("docs", { url: URL_A, state: "needs-sign-in" });
    const aside = readdirSync(dir).filter((name) => name.startsWith("mcp-oauth.sealed.unreadable-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(dir, aside[0]!), "utf8")).toBe(before);
    expect(other.get("docs", URL_A)?.state).toBe("needs-sign-in");
    expect(excludedWorkspaceAuthPath(aside[0]!)).toBe(true);
  });

  it("from source, on a server, in a Cloud: the owner-only plain file, as before", () => {
    const store = new McpOAuthStore(file, PLAIN);
    store.put("docs", signedIn());
    expect(existsSync(sealedFile)).toBe(false);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8")).servers.docs.tokens.refresh).toBe("rt-secret");
  });

  it("a packaged app that could not read its credential store keeps nothing on disk and refuses a new sign-in", () => {
    new McpOAuthStore(file, seal).put("sealed", { url: URL_B, state: "signed-in", tokens: { access: "at-secret" } });
    const sealedBefore = readFileSync(sealedFile, "utf8");
    writeOldFile();
    const store = new McpOAuthStore(file, { kind: "locked" });
    expect(store.get("docs", URL_A)).toBeUndefined();
    store.put("docs", { url: URL_A, state: "needs-sign-in" });
    expect(store.get("docs", URL_A)?.state).toBe("needs-sign-in");
    expect(() => store.put("docs", signedIn())).toThrow(/credential store/);
    expect(() => store.markSpentRefresh("docs", "rt")).toThrow(/credential store/);
    expect(store.get("sealed", URL_B)).toBeUndefined();
    expect(readFileSync(sealedFile, "utf8")).toBe(sealedBefore);
    expect(JSON.parse(readFileSync(file, "utf8")).servers.docs.tokens.access).toBe("at-secret");
  });

  it("in a folder never sealed, an unreadable credential store leaves the plain file in use as before", () => {
    writeOldFile();
    const store = new McpOAuthStore(file, { kind: "locked" });
    expect(store.get("docs", URL_A)).toEqual(signedIn());
    expect(existsSync(sealedFile)).toBe(false);
  });

  it("takes the key out of the environment, and a bot's box never gets it", () => {
    const key = randomBytes(32).toString("base64");
    const env: NodeJS.ProcessEnv = { [MCP_SIGN_IN_KEY_ENV]: key };
    const taken = takeSignInSeal(env);
    expect(taken.kind === "sealed" && taken.key.toString("base64")).toBe(key);
    expect(env).toEqual({});
    expect(takeSignInSeal({})).toEqual({ kind: "plain" });
    expect(takeSignInSeal({ [MCP_SIGN_IN_KEY_ENV]: "" })).toEqual({ kind: "locked" });
    expect(boxEnvironmentAllows(MCP_SIGN_IN_KEY_ENV)).toBe(false);
  });

  it("keeps the sealed file and its copies out of a backup", () => {
    for (const path of ["mcp-oauth.sealed", "mcp-oauth.sealed.4242.05a7b3e0-1234-4abc-8def-0123456789ab.tmp", "mcp-oauth.sealed.unreadable-1765500000000"]) {
      expect(excludedWorkspaceAuthPath(path)).toBe(true);
    }
    expect(excludedWorkspaceAuthPath("workspaces/bot/mcp-oauth.sealed")).toBe(false);
  });
});

describe("the desktop server's sign-ins, from its environment", () => {
  it("the key the desktop app makes and hands over seals the store, and the same key opens it after a restart", async () => {
    let credentials: Record<string, unknown> = {};
    const desktop = createMcpSignInKey({
      packaged: true, available: async () => true, unreadable: () => false, read: () => credentials, log: () => {}, env: {},
      update: async (derive) => { credentials = derive({ ...credentials }); },
    });
    await desktop.ensure();
    new McpOAuthStore(file, takeSignInSeal({ ...desktop.env() })).put("docs", signedIn());
    noSecretIn(sealedFile);
    await desktop.ensure();
    expect(new McpOAuthStore(file, takeSignInSeal({ ...desktop.env() })).get("docs", URL_A)).toEqual(signedIn());
  });

  afterEach(() => {
    delete process.env[MCP_SIGN_IN_KEY_ENV];
    vi.resetModules();
  });

  it("seals what the manager keeps, and a move to My Cloud still reads and adopts the sign-in", async () => {
    writeOldFile();
    process.env[MCP_SIGN_IN_KEY_ENV] = randomBytes(32).toString("base64");
    vi.resetModules();
    const { McpOAuthManager } = await import("./mcp-oauth.ts");
    expect(process.env[MCP_SIGN_IN_KEY_ENV]).toBeUndefined();
    const manager = new McpOAuthManager({ file });
    expect(existsSync(file)).toBe(false);
    expect(manager.authState("docs", URL_A)).toBe("signed-in");
    const moving = manager.signInRecord("docs", URL_A);
    expect(moving?.tokens?.refresh).toBe("rt-secret");
    const cloudFile = join(dir, "cloud", "mcp-oauth.json");
    const cloud = new McpOAuthManager({ file: cloudFile });
    expect(cloud.adopt("docs", URL_A, moving!)).toBe("adopted");
    expect(cloud.authState("docs", URL_A)).toBe("signed-in");
    manager.forget("docs", true);
    expect(manager.authState("docs", URL_A)).toBe("none");
    noSecretIn(sealedFile);
    expect(new McpOAuthManager({ file }).authState("docs", URL_A)).toBe("none");
  });
});
