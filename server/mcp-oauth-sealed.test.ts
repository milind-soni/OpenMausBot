import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createMcpSignInKey } from "../electron/mcp-sign-in-key.mjs";
import { stripWorkspaceCredentialEnv } from "./credential-env.ts";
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

  it("keeps when a spent refresh token went out, beside the mark that guards it", () => {
    const plainFile = (at: number) => writeFileSync(file,
      JSON.stringify({ servers: { docs: signedIn() }, spentRefresh: { docs: "rt-spent" }, spentAt: { docs: at } }), { mode: 0o600 });
    plainFile(1_700_000_000_000);
    const moved = new McpOAuthStore(file, seal);
    expect(moved.spentRefreshFor("docs")).toBe("rt-spent");
    expect(moved.spentRefreshSentAt("docs"), "a sent token's time survives the move into the sealed file").toBe(1_700_000_000_000);
    // A stale plain copy naming the same mark does not bring its own time along with it.
    plainFile(1_600_000_000_000);
    const merged = new McpOAuthStore(file, seal);
    expect(merged.spentRefreshFor("docs")).toBe("rt-spent");
    expect(merged.spentRefreshSentAt("docs")).toBe(1_700_000_000_000);
  });

  it("keeps the later send time when both files name the same spent refresh token", () => {
    const plainFile = (at?: number) => writeFileSync(file,
      JSON.stringify({ servers: { docs: signedIn() }, spentRefresh: { docs: "rt-spent" }, ...(at === undefined ? {} : { spentAt: { docs: at } }) }), { mode: 0o600 });
    writeOldFile();
    new McpOAuthStore(file, seal);
    plainFile(1_700_000_000_000);
    expect(new McpOAuthStore(file, seal).spentRefreshSentAt("docs"), "a sealed mark with no time takes the plain one's").toBe(1_700_000_000_000);
    plainFile(1_700_000_030_000);
    expect(new McpOAuthStore(file, seal).spentRefreshSentAt("docs"), "the later of two sends of one mark is the one that counts")
      .toBe(1_700_000_030_000);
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

  it("a plain record replaces a sealed one only when its tokens expire later", () => {
    const store = new McpOAuthStore(file, seal);
    store.put("docs", { ...signedIn("at-sealed", "rt-sealed"), tokens: { access: "at-sealed", refresh: "rt-sealed", expiresAt: 100 } });
    writeFileSync(file, JSON.stringify({ servers: { docs: { ...signedIn(), tokens: { access: "at-plain", refresh: "rt-plain", expiresAt: 200 } } } }), { mode: 0o600 });
    expect(new McpOAuthStore(file, seal).get("docs", URL_A)?.tokens?.access).toBe("at-plain");
  });

  it("a stale plain copy never replaces a newer sealed sign-in, nor erases the mark of the token it holds", () => {
    const store = new McpOAuthStore(file, seal);
    // Sealed: rotated from R1 to R3, so R1 is marked spent.
    store.put("docs", { ...signedIn(), tokens: { access: "at-3", refresh: "R3", expiresAt: 300 } });
    store.markSpentRefresh("docs", "R1");
    // An older run's copy still holds R1, with a mark of its own for an even older token.
    writeFileSync(file, JSON.stringify({ servers: { docs: { ...signedIn(), tokens: { access: "at-1", refresh: "R1", expiresAt: 100 } } }, spentRefresh: { docs: "R0" } }), { mode: 0o600 });
    const reopened = new McpOAuthStore(file, seal);
    expect(reopened.get("docs", URL_A)?.tokens?.refresh).toBe("R3");
    expect(reopened.spentRefreshFor("docs")).toBe("R1");
    // Should the stale copy win after all (it expires later), its token's spent mark from the sealed side still guards it.
    reopened.put("docs", { ...signedIn(), tokens: { access: "at-3", refresh: "R3", expiresAt: 50 } });
    writeFileSync(file, JSON.stringify({ servers: { docs: { ...signedIn(), tokens: { access: "at-1", refresh: "R1", expiresAt: 101 } } }, spentRefresh: { docs: "R0" } }), { mode: 0o600 });
    const again = new McpOAuthStore(file, seal);
    expect(again.get("docs", URL_A)?.tokens?.refresh).toBe("R1");
    expect(again.spentRefreshFor("docs")).toBe("R1");
  });

  it("never removes a plain file that does not parse: it stays until the first write, then is set aside", () => {
    writeFileSync(file, "{not json", { mode: 0o600 });
    const store = new McpOAuthStore(file, seal);
    expect(store.get("docs", URL_A)).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("{not json");
    store.put("docs", { url: URL_A, state: "needs-sign-in" });
    expect(store.get("docs", URL_A)?.state).toBe("needs-sign-in");
    expect(existsSync(file)).toBe(false);
    const aside = readdirSync(dir).filter((name) => name.startsWith("mcp-oauth.json.unparsed-"));
    expect(aside.map((name) => readFileSync(join(dir, name), "utf8"))).toEqual(["{not json"]);
    expect(excludedWorkspaceAuthPath(aside[0]!)).toBe(true);
  });

  it("moves in every record that parses and sets the plain file aside for the one that does not", () => {
    writeFileSync(file, JSON.stringify({ servers: { docs: signedIn(), broken: { url: 7 } }, spentRefresh: { docs: "rt-spent" } }), { mode: 0o600 });
    const store = new McpOAuthStore(file, seal);
    expect(store.get("docs", URL_A)).toEqual(signedIn());
    expect(store.spentRefreshFor("docs")).toBe("rt-spent");
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(dir).filter((name) => name.startsWith("mcp-oauth.json.unparsed-"))).toHaveLength(1);
  });

  it("a read that fails is never mistaken for another key: nothing is saved over the file", () => {
    const store = new McpOAuthStore(file, seal);
    store.put("docs", signedIn());
    const kept = `${sealedFile}.kept`;
    renameSync(sealedFile, kept);
    // A path that cannot be read as a file stands in for EMFILE or a Windows EBUSY.
    mkdirSync(sealedFile);
    expect(store.get("docs", URL_A)).toBeUndefined();
    expect(() => store.put("other", { url: URL_B, state: "needs-sign-in" })).toThrow(/could not be read/);
    expect(readdirSync(dir).filter((name) => name.includes("unreadable"))).toEqual([]);
    rmSync(sealedFile, { recursive: true });
    renameSync(kept, sealedFile);
    expect(store.get("docs", URL_A)).toEqual(signedIn());
    store.put("other", { url: URL_B, state: "needs-sign-in" });
    expect(store.get("docs", URL_A)).toEqual(signedIn());
  });

  it("a returning key's own file is put back even when it is the oldest of the copies kept aside", () => {
    const first = sealedWith();
    new McpOAuthStore(file, first).put("docs", signedIn());
    for (let round = 0; round < 3; round += 1) new McpOAuthStore(file, sealedWith()).put("docs", { url: URL_A, state: "needs-sign-in" });
    expect(readdirSync(dir).filter((name) => name.startsWith("mcp-oauth.sealed.unreadable-"))).toHaveLength(3);
    const back = new McpOAuthStore(file, first);
    expect(back.lock).toBeNull();
    expect(back.get("docs", URL_A)).toEqual(signedIn());
    expect(readdirSync(dir).filter((name) => name.startsWith("mcp-oauth.sealed.unreadable-"))).toHaveLength(3);
  });

  it("a read that fails at start locks nothing for good, runs on no stale plain copy, and blames no keys", () => {
    writeOldFile();
    const kept = join(dir, "before.json");
    copyFileSync(file, kept);
    new McpOAuthStore(file, seal).put("docs", signedIn("at-new", "rt-new"));
    // The plain copy could not be removed, and the sealed file cannot be read just now.
    copyFileSync(kept, file);
    renameSync(sealedFile, `${sealedFile}.kept`);
    mkdirSync(sealedFile);
    const store = new McpOAuthStore(file, seal);
    expect(store.lock).toBe("read");
    expect(store.get("docs", URL_A)).toBeUndefined();
    expect(() => store.put("docs", signedIn())).toThrow(/could not be read/);
    expect(readFileSync(file, "utf8")).toBe(readFileSync(kept, "utf8"));
    rmSync(sealedFile, { recursive: true });
    renameSync(`${sealedFile}.kept`, sealedFile);
    expect(store.get("docs", URL_A)?.tokens?.access).toBe("at-new");
    expect(store.lock).toBeNull();
  });

  it("never deletes a plain file that did not parse whole, even after its move-in was recorded", () => {
    writeFileSync(file, JSON.stringify({ servers: { docs: signedIn(), broken: { url: 7 } } }), { mode: 0o600 });
    const kept = readFileSync(file, "utf8");
    new McpOAuthStore(file, seal);
    // Its set-aside failed last time: the same file is back where it was.
    for (const name of readdirSync(dir).filter((one) => one.startsWith("mcp-oauth.json.unparsed-"))) rmSync(join(dir, name));
    writeFileSync(file, kept, { mode: 0o600 });
    new McpOAuthStore(file, seal);
    const aside = readdirSync(dir).filter((name) => name.startsWith("mcp-oauth.json.unparsed-"));
    expect(aside.map((name) => readFileSync(join(dir, name), "utf8"))).toEqual([kept]);
  });

  it("keeps only the newest few plain files that did not parse", () => {
    for (let round = 0; round < 5; round += 1) {
      writeFileSync(file, `{not json ${round}`, { mode: 0o600 });
      new McpOAuthStore(file, seal).put("docs", { url: URL_A, state: "needs-sign-in" });
    }
    const aside = readdirSync(dir).filter((name) => name.startsWith("mcp-oauth.json.unparsed-"));
    expect(aside).toHaveLength(3);
    expect(aside.map((name) => readFileSync(join(dir, name), "utf8")).sort()).toEqual(["{not json 2", "{not json 3", "{not json 4"]);
  });

  it("keeps only the newest few sealed files other keys wrote", () => {
    new McpOAuthStore(file, seal).put("docs", signedIn());
    for (let round = 0; round < 5; round += 1) new McpOAuthStore(file, sealedWith()).put("docs", { url: URL_A, state: "needs-sign-in" });
    const aside = readdirSync(dir).filter((name) => name.startsWith("mcp-oauth.sealed.unreadable-"));
    expect(aside).toHaveLength(3);
  });

  it("the old key, back, finds its own sign-ins aside and uses them again", () => {
    const first = sealedWith();
    new McpOAuthStore(file, first).put("docs", signedIn());
    const second = sealedWith();
    new McpOAuthStore(file, second).put("other", { url: URL_B, state: "signed-in", tokens: { access: "at-other" } });
    const restored = new McpOAuthStore(file, first);
    expect(restored.get("docs", URL_A)).toEqual(signedIn());
    expect(new McpOAuthStore(file, second).get("other", URL_B)?.tokens?.access).toBe("at-other");
  });

  it("a sealed file only opens as the file it was written as", () => {
    new McpOAuthStore(file, seal).put("docs", signedIn());
    const otherFile = join(dir, "elsewhere.json");
    copyFileSync(sealedFile, sealedFileOf(otherFile));
    expect(new McpOAuthStore(otherFile, seal).get("docs", URL_A)).toBeUndefined();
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
    expect(() => store.put("docs", signedIn())).toThrow(/locked/);
    expect(() => store.markSpentRefresh("docs", "rt")).toThrow(/locked/);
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

  it("keeps a Team Cloud member's own sign-ins in their plain .json file, where the team code finds and removes them", async () => {
    process.env[MCP_SIGN_IN_KEY_ENV] = randomBytes(32).toString("base64");
    vi.resetModules();
    const { PeopleConnections } = await import("./team-connections.ts");
    const people = new PeopleConnections({ dataDir: dir, brokerUrl: () => null, clients: () => undefined, isOwnerLive: () => true });
    const person = "p_0123456789abcdefghijkl";
    people.oauth(person).adopt("docs", URL_A, signedIn());
    const folder = join(dir, "people-connections", "mcp-oauth");
    expect(readdirSync(folder)).toEqual([`${person}.json`]);
    expect(people.signedInPeople("docs", URL_A).map((one) => one.person)).toEqual([person]);
    await people.forgetPerson(person);
    expect(readdirSync(folder)).toEqual([]);
  });

  it("refuses a sign-in before it starts when sign-ins are locked, in words that say why", async () => {
    new McpOAuthStore(file, seal).put("docs", signedIn());
    process.env[MCP_SIGN_IN_KEY_ENV] = "";
    vi.resetModules();
    const { McpOAuthManager, McpSignInError } = await import("./mcp-oauth.ts");
    const { userErrorFields } = await import("./user-errors.ts");
    const manager = new McpOAuthManager({ file });
    expect(manager.signInsLock).toBe("keys");
    const refused = await manager.start("docs", URL_A).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(McpSignInError);
    expect((refused as Error).message).toMatch(/saved keys/);
    expect(userErrorFields(refused)).toEqual({ errorKey: "serverError.mcp.signInsLocked" });
    expect(new McpOAuthManager({ file: join(dir, "elsewhere", "mcp-oauth.json") }).signInsLock).toBeNull();
  });

  it("no process the server starts gets the key, and the credential strip list drops it", async () => {
    const key = randomBytes(32).toString("base64");
    process.env[MCP_SIGN_IN_KEY_ENV] = key;
    vi.resetModules();
    await import("./mcp-oauth.ts");
    const seen = execFileSync(process.execPath, ["-e", `process.stdout.write(process.env.${MCP_SIGN_IN_KEY_ENV} ?? "none")`], { encoding: "utf8" });
    expect(seen).toBe("none");
    const env: Record<string, string | undefined> = { [MCP_SIGN_IN_KEY_ENV]: key, PATH: "/usr/bin" };
    stripWorkspaceCredentialEnv(env);
    expect(env).toEqual({ PATH: "/usr/bin" });
  });
});
