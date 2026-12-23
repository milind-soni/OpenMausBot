import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { loginPlace } from "../shared/logins.ts";
import { skillFileProblem } from "../shared/skill-files.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK, redactSecretsInText } from "../shared/redact.ts";
import { writeFileAtomic } from "./atomic.ts";
import { decryptBrowserState, encryptBrowserState } from "./browser-sites.ts";
import { HeldSecrets, LOGINS_FILE, LOGINS_KEY_FILE, MEMBER_SECRETS_FILE, TEAM_READER, VaultStore, secretForms } from "./vault-store.ts";
import { redactBotAuthored } from "./message-redaction.ts";
import { parseTotpKey } from "./totp.ts";
import { VAULT_VALUE_MAX_BYTES } from "./vault/value-limits.ts";

// Obvious fakes only: nothing here is anyone's real login.
const PASSWORD = "fake-Pa55word&<\"quoted\">";
const TOTP = parseTotpKey("JBSWY3DPEHPK3PXP")!;
const KEY = "ab".repeat(32);

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-logins-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const at = (host: string, hosts: string[] = [], exactHost = false) => loginPlace(host, hosts, exactHost);

/** The file as the previous release wrote and reads it: one exact host per login. */
const previousRelease = z.object({
  version: z.literal(1),
  logins: z.array(z.object({
    id: z.string().min(1), host: z.string().min(1), username: z.string(), password: z.string().min(1),
    source: z.enum(["card", "settings"]), bots: z.union([z.literal("all"), z.array(z.string())]), createdAt: z.number(), updatedAt: z.number(),
  })),
});

describe("the saved logins store", () => {
  it("round-trips a login and keeps nothing readable on disk", () => {
    const store = new VaultStore({ dataDir: dir, now: () => 1_000 });
    const saved = store.create({ ...at("accounts.example.com"), username: "alice@example.com", password: PASSWORD, totp: TOTP, source: "settings", bots: "all" });
    expect(saved).toEqual({ id: saved.id, site: "example.com", hosts: ["accounts.example.com"], exactHost: false, username: "alice@example.com", hasTotp: true, source: "settings", bots: "all", createdAt: 1_000 });
    expect(JSON.stringify(saved)).not.toContain(PASSWORD);

    const reopened = new VaultStore({ dataDir: dir });
    expect(reopened.list()).toEqual([saved]);
    expect(reopened.usableFor("accounts.example.com", "any-bot")[0]).toMatchObject({ password: PASSWORD, totp: TOTP });

    expect(readdirSync(dir).sort()).toEqual([LOGINS_KEY_FILE, LOGINS_FILE].sort());
    const sealed = readFileSync(join(dir, LOGINS_FILE));
    for (const word of [PASSWORD, "fake-Pa55word", "alice@example.com", "accounts.example.com", TOTP.secret, "password", "username"]) {
      expect(sealed.includes(Buffer.from(word)), word).toBe(false);
    }
    if (process.platform !== "win32") {
      expect(statSync(join(dir, LOGINS_FILE)).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, LOGINS_KEY_FILE)).mode & 0o777).toBe(0o600);
    }
  });

  it("makes no key and no file until something is saved", () => {
    const store = new VaultStore({ dataDir: dir });
    expect(store.list()).toEqual([]);
    expect(store.secretValues()).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("opens nothing, and says so once, when the key does not fit", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    new VaultStore({ dataDir: dir }).create({ ...at("example.com"), username: "a", password: PASSWORD, source: "card", bots: ["b1"] });
    writeFileSync(join(dir, LOGINS_KEY_FILE), `${"0".repeat(64)}\n`);
    const store = new VaultStore({ dataDir: dir });
    expect(store.list()).toEqual([]);
    expect(store.list()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).not.toContain(PASSWORD);
    warn.mockRestore();
  });

  it("refuses to save over a file it could not open, so one unreadable key cannot erase what it holds", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    new VaultStore({ dataDir: dir }).create({ ...at("example.com"), username: "a", password: PASSWORD, source: "card", bots: ["b1"] });
    const sealed = readFileSync(join(dir, LOGINS_FILE));
    const rightKey = readFileSync(join(dir, LOGINS_KEY_FILE));
    writeFileSync(join(dir, LOGINS_KEY_FILE), `${"0".repeat(64)}\n`);
    const store = new VaultStore({ dataDir: dir });
    expect(store.list()).toEqual([]);
    expect(() => store.create({ ...at("other.com"), username: "b", password: PASSWORD, source: "card", bots: ["b1"] })).toThrow(/could not be opened/);
    // The bytes on disk are untouched, so the logins are still there for the key that fits.
    expect(readFileSync(join(dir, LOGINS_FILE))).toEqual(sealed);
    // A use is only bookkeeping, so it never throws while the file can't be opened.
    expect(() => store.markUsed("anything")).not.toThrow();
    const held = new HeldSecrets(store);
    expect(held.scrub(PASSWORD)).toBe(PASSWORD);
    // Once the right key is back, the same store reads the file again and saves on top of what it holds.
    writeFileSync(join(dir, LOGINS_KEY_FILE), rightKey);
    expect(held.scrub(PASSWORD)).toBe(HELD_SECRET_MASK);
    store.create({ ...at("other.com"), username: "b", password: PASSWORD, source: "card", bots: ["b1"] });
    expect(store.list().map((login) => login.username).sort()).toEqual(["a", "b"]);
    warn.mockRestore();
  });

  it("gives a login saved for one host its site, so it fills on www and other subdomains, and keeps the file readable by the previous release", () => {
    writeFileSync(join(dir, LOGINS_KEY_FILE), `${KEY}\n`, { mode: 0o600 });
    writeFileSync(join(dir, LOGINS_FILE), encryptBrowserState(JSON.stringify({ version: 1, logins: [
      { id: "old-1", host: "example.com", username: "alice", password: PASSWORD, source: "card", bots: ["pepper"], createdAt: 5, updatedAt: 5 },
      { id: "old-2", host: "alice.github.io", username: "alice", password: "fake-pages-pass", source: "settings", bots: "all", createdAt: 6, updatedAt: 6 },
      { id: "old-3", host: "login.example.org", username: "ops", password: "fake-org-pass", source: "settings", bots: "all", createdAt: 7, updatedAt: 7 },
    ], onePassword: { token: "ops_fake-token", connectedAt: 7 } }), KEY), { mode: 0o600 });
    const store = new VaultStore({ dataDir: dir, now: () => 9 });
    expect(store.list().map(({ id, site, hosts, exactHost }) => ({ id, site, hosts, exactHost }))).toEqual([
      { id: "old-2", site: "alice.github.io", hosts: ["alice.github.io"], exactHost: false },
      { id: "old-1", site: "example.com", hosts: ["example.com"], exactHost: false },
      { id: "old-3", site: "example.org", hosts: ["login.example.org"], exactHost: false },
    ]);
    expect(store.usableFor("accounts.example.com", "pepper").map((login) => login.id)).toEqual(["old-1"]);
    expect(store.usableFor("www.example.com", "pepper").map((login) => login.id)).toEqual(["old-1"]);
    expect(store.usableFor("bob.github.io", "pepper")).toEqual([]);
    expect(store.usableFor("www.example.org", "pepper").map((login) => login.id)).toEqual(["old-3"]);

    store.markUsed("old-1");
    const written = JSON.parse(decryptBrowserState(readFileSync(join(dir, LOGINS_FILE)), KEY));
    expect(written.logins[0]).toMatchObject({ id: "old-1", host: "example.com", site: "example.com", hosts: ["example.com"], exactHost: false, lastUsedAt: 9 });
    expect(previousRelease.parse(written).logins.map((login) => login.host)).toEqual(["example.com", "alice.github.io", "login.example.org"]);
    expect(new VaultStore({ dataDir: dir }).onePasswordToken()).toBe("ops_fake-token");
  });

  it("fills a login on its site and its sign-in hosts, for the bots allowed", () => {
    const store = new VaultStore({ dataDir: dir });
    store.create({ ...at("example.com", ["example.com", "login.microsoftonline.com"]), username: "card-user", password: PASSWORD, source: "card", bots: ["pepper"] });
    store.create({ ...at("example.com"), username: "shared", password: "fake-other-1", source: "settings", bots: "all" });
    store.create({ ...at("acme.okta.com", [], true), username: "tenant", password: "fake-okta-1", source: "settings", bots: "all" });
    expect(store.usableFor("accounts.example.com", "pepper").map((login) => login.username).sort()).toEqual(["card-user", "shared"]);
    expect(store.usableFor("www.example.com", "quill").map((login) => login.username)).toEqual(["shared"]);
    expect(store.usableFor("login.microsoftonline.com", "pepper").map((login) => login.username)).toEqual(["card-user"]);
    expect(store.usableFor("acme.okta.com", "quill").map((login) => login.username)).toEqual(["tenant"]);
    for (const host of ["example.com.evil.test", "ample.com", "evil.okta.com", "other.microsoftonline.com"]) expect(store.usableFor(host, "pepper"), host).toEqual([]);
    expect(store.sitesFor("quill")).toEqual([
      { site: "example.com", hosts: ["example.com"], exactHost: false, username: "shared" },
      { site: "okta.com", hosts: ["acme.okta.com"], exactHost: true, username: "tenant" },
    ]);
  });

  it("saving the same account again replaces the password, adds its sign-in hosts and widens who may use it", () => {
    const store = new VaultStore({ dataDir: dir });
    const first = store.create({ ...at("example.com"), username: "Alice", password: "fake-old-pass", source: "card", bots: ["pepper"] });
    const second = store.create({ ...at("example.com", ["accounts.example.com"]), username: "alice", password: "fake-new-pass", source: "card", bots: ["quill"] });
    expect(second.id).toBe(first.id);
    expect(store.list()).toHaveLength(1);
    expect(store.get(first.id)).toMatchObject({ password: "fake-new-pass", bots: ["pepper", "quill"], hosts: ["example.com", "accounts.example.com"] });
    expect(store.secretValues()).not.toContain("fake-old-pass");
  });

  it("keeps two tenants of one site apart when either is kept to its exact host", () => {
    const store = new VaultStore({ dataDir: dir });
    const one = store.create({ ...at("one.okta.com", [], true), username: "alice", password: "fake-one-pass", source: "settings", bots: "all" });
    const two = store.create({ ...at("two.okta.com", [], true), username: "alice", password: "fake-two-pass", source: "settings", bots: "all" });
    expect(two.id).not.toBe(one.id);
    expect(store.usableFor("one.okta.com", "pepper").map((login) => login.password)).toEqual(["fake-one-pass"]);
    expect(store.update(one.id, { exactHost: false })).toMatchObject({ exactHost: false });
    expect(store.usableFor("two.okta.com", "pepper").map((login) => login.password).sort()).toEqual(["fake-one-pass", "fake-two-pass"]);
  });

  it("replaces a password or 2FA key, changes who may use it, and forgets a deleted login's secrets", () => {
    const store = new VaultStore({ dataDir: dir });
    const login = store.create({ ...at("example.com"), username: "a", password: "fake-one-pass", totp: TOTP, source: "settings", bots: "all" });
    expect(store.update(login.id, { password: "fake-two-pass", bots: ["pepper"] })).toMatchObject({ hasTotp: true, bots: ["pepper"] });
    expect(store.update(login.id, { totp: null })).toMatchObject({ hasTotp: false });
    expect(store.secretValues()).toEqual(["fake-two-pass"]);
    expect(store.remove(login.id)).toBe(true);
    expect(store.secretValues()).toEqual([]);
    expect(store.update("missing", { password: "x-x-x-x" })).toBeNull();
    const wide = store.create({ ...loginPlace("example.com", ["example.com", "login.microsoftonline.com"]), username: "wide", password: "fake-wide-pass", source: "settings", bots: "all" });
    expect(store.update(wide.id, { site: "login.microsoftonline.com", password: "fake-wide-two" })).toMatchObject({ site: "example.com", hosts: ["example.com", "login.microsoftonline.com"] });
  });

  it("keeps the 1Password token in the same sealed file, and which bots each vault is for across reconnects", () => {
    const store = new VaultStore({ dataDir: dir });
    store.setOnePasswordToken("ops_fake-service-account-token");
    expect(new VaultStore({ dataDir: dir }).onePasswordToken()).toBe("ops_fake-service-account-token");
    expect(readFileSync(join(dir, LOGINS_FILE)).includes(Buffer.from("ops_fake"))).toBe(false);
    expect(store.onePasswordGrants()).toEqual({});
    store.setOnePasswordGrant("v1", ["pepper"]);
    store.setOnePasswordGrant("v2", []);
    store.setOnePasswordToken(null);
    expect(new VaultStore({ dataDir: dir }).onePasswordToken()).toBeNull();
    expect(new VaultStore({ dataDir: dir }).onePasswordGrants()).toEqual({ v1: ["pepper"], v2: [] });
    store.setOnePasswordGrant("v1", "all");
    expect(new VaultStore({ dataDir: dir }).onePasswordGrants()).toEqual({ v2: [] });
    expect(store.onePasswordItemGrants()).toEqual({});
    store.setOnePasswordItemGrant("v2:i1", ["pepper"]);
    store.setOnePasswordItemGrant("v2:i2", "all");
    expect(new VaultStore({ dataDir: dir }).onePasswordItemGrants()).toEqual({ "v2:i1": ["pepper"], "v2:i2": "all" });
    store.setOnePasswordItemGrant("v2:i1", null);
    store.setOnePasswordItemGrant("v2:i2", null);
    expect(new VaultStore({ dataDir: dir }).onePasswordItemGrants()).toEqual({});
    expect(new VaultStore({ dataDir: dir }).onePasswordGrants()).toEqual({ v2: [] });
  });
});

describe("the Vault's saved secrets", () => {
  const STRIPE = "sk_test_fake-vault-secret-1";

  it("opens a Vault with 64 KiB values and preserves them when it saves another change", () => {
    const person = "p_ada0000000000000000000";
    const member = { person, team: false };
    const largeValue = "fixture-".repeat(8_192);
    const store = new VaultStore({ dataDir: dir });
    const login = store.create({ ...at("example.com"), username: "alice", password: PASSWORD, source: "settings", bots: "all" });
    const small = store.saveSecret({ name: "Small secret", value: STRIPE, source: "settings", bots: "all" });
    const teamSecret = { ...small, id: "large-team", name: "Large team secret", value: largeValue };
    const memberSecret = { ...teamSecret, id: "large-member", name: "Large member secret", person };
    const key = readFileSync(join(dir, LOGINS_KEY_FILE), "utf8").trim();
    const file = join(dir, LOGINS_FILE);
    const disk = JSON.parse(decryptBrowserState(readFileSync(file), key));
    disk.secrets.push(teamSecret);
    writeFileSync(file, encryptBrowserState(JSON.stringify(disk), key));
    writeFileSync(join(dir, MEMBER_SECRETS_FILE), encryptBrowserState(JSON.stringify({ version: 1, secrets: [memberSecret] }), key));

    const reopened = new VaultStore({ dataDir: dir });
    expect(reopened.list()).toEqual([login]);
    expect(reopened.listSecrets(TEAM_READER).map(({ id }) => id)).toEqual([teamSecret.id, small.id]);
    expect(reopened.listSecrets(member)).toMatchObject([{ id: memberSecret.id }]);
    expect(JSON.stringify(reopened.listSecrets(member))).not.toContain("fixture-");
    expect(reopened.updateSecret(small.id, { name: "Renamed secret" })).toMatchObject({ name: "Renamed secret" });
    const afterSave = new VaultStore({ dataDir: dir });
    expect(afterSave.secret(teamSecret.id)?.value === largeValue).toBe(true);
    expect(afterSave.secret(memberSecret.id)?.value === largeValue).toBe(true);
    expect(afterSave.list()).toEqual([login]);
  });

  it("enforces the UTF-8 byte limit for newly saved, received and replaced values", () => {
    const store = new VaultStore({ dataDir: dir });
    const value = "🔑".repeat(VAULT_VALUE_MAX_BYTES / 4);
    const input = { name: "Fixture secret", value, source: "settings", bots: "all" } as const;
    const saved = store.saveSecret(input);
    const tooLarge = value + "x";
    expect(() => store.saveSecret({ ...input, value: tooLarge })).toThrow(RangeError);
    // A received replacement under a fresh id reaches the size check.
    expect(() => store.receiveSecret({ ...input, id: "99999999-9999-4999-8999-999999999999", value: tooLarge })).toThrow(RangeError);
    // Team-owned id rejection: no person stored, no person claimed -> null.
    expect(store.receiveSecret({ ...input, id: saved.id })).toBeNull();
    expect(() => store.updateSecret(saved.id, { value: tooLarge })).toThrow(RangeError);
    expect(new VaultStore({ dataDir: dir }).secret(saved.id)?.value).toBe(value);
  });

  it("live in the same sealed file beside the logins, still version 1, which the previous release reads without losing a login", () => {
    const store = new VaultStore({ dataDir: dir, now: () => 5 });
    store.create({ ...at("example.com"), username: "alice", password: PASSWORD, source: "settings", bots: "all" });
    const saved = store.saveSecret({ name: "Stripe secret key", value: STRIPE, source: "card", bots: ["pepper"], refOnly: true });
    expect(saved).toEqual({ id: saved.id, name: "Stripe secret key", source: "card", bots: ["pepper"], refOnly: true, createdAt: 5, updatedAt: 5 });
    expect(readdirSync(dir).sort()).toEqual([LOGINS_KEY_FILE, LOGINS_FILE].sort());
    expect(readFileSync(join(dir, LOGINS_FILE)).includes(Buffer.from(STRIPE))).toBe(false);
    const reopened = new VaultStore({ dataDir: dir });
    expect(reopened.listSecrets(TEAM_READER)).toEqual([saved]);
    expect(JSON.stringify(reopened.listSecrets(TEAM_READER))).not.toContain(STRIPE);
    const key = readFileSync(join(dir, LOGINS_KEY_FILE), "utf8").trim();
    const written = JSON.parse(decryptBrowserState(readFileSync(join(dir, LOGINS_FILE)), key));
    expect(written.version).toBe(1);
    expect(previousRelease.parse(written).logins.map((login) => login.username)).toEqual(["alice"]);
  });

  it("are always masked, not only while a card's copy lives", () => {
    const store = new VaultStore({ dataDir: dir });
    const held = new HeldSecrets(store);
    expect(held.scrub(`key=${STRIPE}`)).toBe(`key=${STRIPE}`);
    const saved = store.saveSecret({ name: "Stripe secret key", value: STRIPE, source: "settings", bots: "all" });
    expect(held.scrub(`key=${STRIPE}`)).toBe("key=••••••");
    store.updateSecret(saved.id, { value: "sk_test_fake-vault-secret-2" });
    expect(held.scrub("sk_test_fake-vault-secret-2")).toBe("••••••");
    store.removeSecret(saved.id);
    expect(store.secretValues()).toEqual([]);
  });

  it("are found by name for the bots that may use them, one kept to the bot first, and a ref-only one never as a file", () => {
    const store = new VaultStore({ dataDir: dir, now: () => 1 });
    const shared = store.saveSecret({ name: "Stripe secret key", value: "sk_test_fake-shared", source: "settings", bots: "all" });
    expect(store.usableSecret("stripe-secret-key", "pepper", "file", TEAM_READER)?.id).toBe(shared.id);
    const own = store.saveSecret({ name: "STRIPE secret key", value: "sk_test_fake-own", source: "card", bots: ["pepper"], refOnly: true });
    expect(store.usableSecret("Stripe  secret key", "pepper", "ref", TEAM_READER)?.id).toBe(own.id);
    expect(store.usableSecret("Stripe secret key", "pepper", "file", TEAM_READER)?.id).toBe(shared.id);
    expect(store.usableSecret("Stripe secret key", "quill", "ref", TEAM_READER)?.id).toBe(shared.id);
    store.removeSecret(shared.id);
    expect(store.usableSecret("Stripe secret key", "quill", "ref", TEAM_READER)).toBeNull();
    expect(store.usableSecret("Stripe publishable key", "pepper", "ref", TEAM_READER)).toBeNull();
  });

  it("saving one name again for the same bots replaces its value; for other bots it is another secret", () => {
    const store = new VaultStore({ dataDir: dir });
    const first = store.saveSecret({ name: "Notion key", value: "ntn_fake-one", source: "card", bots: ["pepper"], refOnly: true });
    const again = store.saveSecret({ name: "notion key", value: "ntn_fake-two", source: "card", bots: ["pepper"] });
    expect(again).toMatchObject({ id: first.id, name: "Notion key" });
    expect(again.refOnly).toBeUndefined();
    expect(store.secretValues()).toEqual(["ntn_fake-two"]);
    expect(store.saveSecret({ name: "Notion key", value: "ntn_fake-three", source: "card", bots: ["quill"] }).id).not.toBe(first.id);
    expect(store.listSecrets(TEAM_READER)).toHaveLength(2);
    expect(store.updateSecret("missing", { name: "x" })).toBeNull();
    expect(store.removeSecret("missing")).toBe(false);
  });
});

describe("a Team Cloud member's own secrets", () => {
  const ADA = "p_ada0000000000000000000", BEN = "p_ben0000000000000000000";
  const own = (store: VaultStore, person = ADA, name = "Stripe secret key") =>
    store.saveSecret({ name, value: `sk_test_fake-${person}`, source: "card", bots: ["pepper"], refOnly: true, person });

  it("are sealed in a file of their own, which the previous release never opens, and read back as theirs", () => {
    const store = new VaultStore({ dataDir: dir, now: () => 9 });
    store.saveSecret({ name: "Team key", value: "fake-team-value", source: "settings", bots: "all" });
    const saved = own(store);
    expect(saved).toEqual({ id: saved.id, name: "Stripe secret key", source: "card", bots: ["pepper"], refOnly: true, createdAt: 9, updatedAt: 9 });
    expect(readdirSync(dir).sort()).toEqual([LOGINS_KEY_FILE, LOGINS_FILE, MEMBER_SECRETS_FILE].sort());
    const key = readFileSync(join(dir, LOGINS_KEY_FILE), "utf8").trim();
    expect(JSON.parse(decryptBrowserState(readFileSync(join(dir, LOGINS_FILE)), key)).secrets.map((one: { name: string }) => one.name)).toEqual(["Team key"]);
    for (const word of ["sk_test_fake", ADA, "Stripe"]) expect(readFileSync(join(dir, MEMBER_SECRETS_FILE)).includes(Buffer.from(word)), word).toBe(false);
    if (process.platform !== "win32") expect(statSync(join(dir, MEMBER_SECRETS_FILE)).mode & 0o777).toBe(0o600);
    const reopened = new VaultStore({ dataDir: dir });
    expect(reopened.listSecrets({ person: ADA, team: false })).toEqual([saved]);
    expect(reopened.secret(saved.id)).toMatchObject({ person: ADA, value: `sk_test_fake-${ADA}` });
    expect(reopened.secretValues()).toContain(`sk_test_fake-${ADA}`);
  });

  it("reach only turns and views of that person: not another member's, not the team's, not an admin's list", () => {
    const store = new VaultStore({ dataDir: dir });
    const team = store.saveSecret({ name: "Notion key", value: "fake-notion", source: "settings", bots: "all" });
    const ada = own(store);
    expect(store.usableSecret("Stripe secret key", "pepper", "ref", { person: ADA, team: true })?.id).toBe(ada.id);
    for (const reader of [{ person: BEN, team: true }, TEAM_READER, { person: null, team: false }]) {
      expect(store.usableSecret("Stripe secret key", "pepper", "ref", reader), JSON.stringify(reader)).toBeNull();
      expect(store.secretNamesFor("pepper", reader).map((one) => one.name), JSON.stringify(reader)).toEqual(reader.team ? ["Notion key"] : []);
    }
    expect(store.secretNamesFor("pepper", { person: ADA, team: true }).map((one) => one.name).sort()).toEqual(["Notion key", "Stripe secret key"]);
    expect(store.listSecrets(TEAM_READER).map((one) => one.id)).toEqual([team.id]);
    expect(store.listSecrets({ person: BEN, team: true }).map((one) => one.id)).toEqual([team.id]);
    expect(store.listSecrets({ person: BEN, team: false })).toEqual([]);
    expect(store.listSecrets({ person: ADA, team: false }).map((one) => one.id)).toEqual([ada.id]);
  });

  it("win over the team's secret of the same name in that person's turns, saved in the same millisecond or before it", () => {
    let at = 5;
    const store = new VaultStore({ dataDir: dir, now: () => at });
    const team = store.saveSecret({ name: "Stripe secret key", value: "sk_test_fake-team", source: "settings", bots: ["pepper"] });
    const ada = own(store);
    expect(store.usableSecret("Stripe secret key", "pepper", "ref", { person: ADA, team: true })?.id).toBe(ada.id);
    at = 6;
    store.updateSecret(team.id, { value: "sk_test_fake-team-2" });
    expect(store.usableSecret("Stripe secret key", "pepper", "ref", { person: ADA, team: true })?.id).toBe(ada.id);
    expect(store.usableSecret("Stripe secret key", "pepper", "ref", { person: BEN, team: true })?.id).toBe(team.id);
  });

  it("are another secret than the team's or another member's of the same name, and are never replaced from elsewhere", () => {
    const store = new VaultStore({ dataDir: dir });
    const team = store.saveSecret({ name: "Stripe secret key", value: "fake-team", source: "card", bots: ["pepper"], refOnly: true });
    const ada = own(store);
    const ben = own(store, BEN);
    expect(new Set([team.id, ada.id, ben.id]).size).toBe(3);
    expect(own(store).id, "saved again by her, it replaces hers").toBe(ada.id);
    expect(store.secret(team.id)?.value).toBe("fake-team");
    expect(store.receiveSecret({ id: ada.id, name: "Stripe secret key", value: "fake-moved", source: "settings", bots: "all" })).toBeNull();
    expect(store.secret(ada.id)).toMatchObject({ value: `sk_test_fake-${ADA}`, person: ADA });
  });

  it("go when the person leaves, and only theirs", () => {
    const changed: string[] = [];
    const store = new VaultStore({ dataDir: dir, secretChanged: (id) => changed.push(id) });
    const team = store.saveSecret({ name: "Team key", value: "fake-team-value", source: "settings", bots: "all" });
    const ada = [own(store), own(store, ADA, "GitHub token")];
    const ben = own(store, BEN);
    expect(store.forgetPerson(ADA)).toBe(2);
    expect(changed.sort()).toEqual(ada.map((one) => one.id).sort());
    expect(store.forgetPerson(ADA)).toBe(0);
    const reopened = new VaultStore({ dataDir: dir });
    expect(reopened.listSecrets({ person: ADA, team: true }).map((one) => one.id)).toEqual([team.id]);
    expect(reopened.listSecrets({ person: BEN, team: false }).map((one) => one.id)).toEqual([ben.id]);
    expect(reopened.secretValues()).not.toContain(`sk_test_fake-${ADA}`);
  });
});

describe("what saved secrets go with", () => {
  it("a deleted bot leaves every secret kept to it, and a secret kept only to it goes with it", () => {
    const changed: string[] = [];
    const store = new VaultStore({ dataDir: dir, secretChanged: (id) => changed.push(id) });
    const shared = store.saveSecret({ name: "Shared", value: "fake-shared-value", source: "card", bots: ["ada", "kit"] });
    const only = store.saveSecret({ name: "Only Ada", value: "fake-only-value", source: "card", bots: ["ada"] });
    const everyone = store.saveSecret({ name: "Everyone", value: "fake-all-value", source: "settings", bots: "all" });
    store.forgetBot("ada");
    expect(store.secret(shared.id)?.bots).toEqual(["kit"]);
    expect(store.secret(only.id)).toBeNull();
    expect(store.secret(everyone.id)?.bots).toBe("all");
    expect(changed.sort()).toEqual([shared.id, only.id].sort());
  });

  it("a secret from the person's other computer keeps its id and bots, and sent again replaces what it first made", () => {
    const store = new VaultStore({ dataDir: dir });
    const id = "22222222-2222-4222-8222-222222222222";
    const person = "p_" + "x".repeat(22);
    expect(store.receiveSecret({ id, name: "Stripe", value: "fake-first", source: "card", bots: ["ada"], refOnly: true, person })).toMatchObject({ id, refOnly: true, source: "card", bots: ["ada"] });
    expect(store.secret(id)?.value).toBe("fake-first");
    store.receiveSecret({ id, name: "Stripe key", value: "fake-second", source: "settings", bots: "all", person });
    expect(store.secret(id)).toMatchObject({ name: "Stripe key", value: "fake-second", bots: "all", person });
    expect(store.secret(id)?.refOnly).toBeUndefined();
  });

  it("rejects a person's resend of a team-owned id, keeping the team record unchanged", () => {
    const store = new VaultStore({ dataDir: dir });
    const id = "33333333-3333-4333-8333-333333333333";
    const person = "p_" + "x".repeat(22);
    // Team-owned: created without person, so stays in the team file.
    expect(store.receiveSecret({ id, name: "Team secret", value: "fake-team-value", source: "settings", bots: "all" })).toMatchObject({ id, bots: "all" });
    expect(store.secret(id)?.person).toBeUndefined();
    // Person claims the team-owned id — must be rejected, not reassigned.
    expect(store.receiveSecret({ id, name: "Taken", value: "fake-taken", source: "settings", bots: "all", person })).toBeNull();
    expect(store.secret(id)).toMatchObject({ name: "Team secret", value: "fake-team-value", bots: "all" });
    expect(store.secret(id)?.person).toBeUndefined();
  });

  it("which MCP servers may read each item is sealed in the same file and forgotten with its server", () => {
    const item = "33333333-3333-4333-8333-333333333333";
    const store = new VaultStore({ dataDir: dir });
    store.grantMcpKeys("stripe", [item]);
    store.grantMcpKeys("stripe", [item, "44444444-4444-4444-8444-444444444444"]);
    const reopened = new VaultStore({ dataDir: dir });
    expect(reopened.mcpServerKeys("stripe")).toEqual([item, "44444444-4444-4444-8444-444444444444"]);
    expect(reopened.serversUsingKey(item)).toEqual(["stripe"]);
    expect(readFileSync(join(dir, LOGINS_FILE)).includes("stripe")).toBe(false);
    reopened.forgetMcpServer("stripe");
    expect(new VaultStore({ dataDir: dir }).mcpServerKeys("stripe")).toEqual([]);
  });

  it("a file holding MCP keys still opens on the previous release, which skips what it does not know", () => {
    const store = new VaultStore({ dataDir: dir });
    store.create({ ...at("example.com"), username: "alice", password: PASSWORD, source: "settings", bots: "all" });
    store.grantMcpKeys("stripe", ["33333333-3333-4333-8333-333333333333"]);
    const plain = JSON.parse(decryptBrowserState(readFileSync(join(dir, LOGINS_FILE)), readFileSync(join(dir, LOGINS_KEY_FILE), "utf8").trim()));
    expect(previousRelease.safeParse(plain).success).toBe(true);
  });
});

describe("the held-secret scrubber", () => {
  it("masks a saved password in every form a page or a log can show it", () => {
    const store = new VaultStore({ dataDir: dir });
    store.create({ ...at("example.com"), username: "alice", password: PASSWORD, source: "settings", bots: "all" });
    const held = new HeldSecrets(store);
    const shown = [
      `value: ${PASSWORD}`,
      JSON.stringify({ result: PASSWORD }),
      `https://example.com/login?password=${encodeURIComponent(PASSWORD)}`,
      `<input value="${secretForms(PASSWORD)[2]}">`,
    ];
    for (const text of shown) {
      const scrubbed = held.scrub(text);
      expect(scrubbed, text).toContain("••••••");
      for (const form of secretForms(PASSWORD)) expect(scrubbed, text).not.toContain(form);
    }
    expect(held.scrub("alice signed in")).toBe("alice signed in");
  });

  it("masks a password a submitted form carried in a URL, with ! ' ( ) ~ percent-encoded", () => {
    const store = new VaultStore({ dataDir: dir });
    store.create({ ...at("example.com"), username: "alice", password: "Hunter2!(x)~", source: "settings", bots: "all" });
    const url = `https://example.com/login?${new URLSearchParams({ user: "alice", password: "Hunter2!(x)~" })}`;
    expect(new HeldSecrets(store).scrub(url)).toBe("https://example.com/login?user=alice&password=••••••");
  });

  const heldWith = (...secrets: [string, string][]) => {
    const store = new VaultStore({ dataDir: dir });
    for (const [label, value] of secrets) store.addMaskedWord({ label, value, bots: "all" });
    return new HeldSecrets(store);
  };
  const M = HELD_SECRET_MASK;

  it("covers the complete word where it overlaps a credential", () => {
    const held = heldWith(["word", "abcdefgh"]);
    held.remember("abcd", "password");
    expect(held.scrub("one abcdefgh two")).toBe("one " + M + " two");
    expect(held.scrub("xabcdefgh")).toBe("x" + M + "efgh");
  });

  it("always masks credentials even when a short custom word also matches", () => {
    const store = new VaultStore({ dataDir: dir });
    const held = new HeldSecrets(store);
    store.addMaskedWord({ value: "abcd1234", bots: "all" });
    store.saveSecret({ name: "Fake", value: "abcd1234", source: "settings", bots: "all" });
    expect(held.scrub("xabcd1234y")).toBe("x" + M + "y");
    held.remember("fakedemo", "password");
    expect(held.scrub("xfakedemoy")).toBe("x" + M + "y");
  });

  it("uses the original word edges for encoded values and handles deep escapes", () => {
    const held = heldWith(["A", "abc#"], ["B", "a#####z"], ["C", "demo"]);
    expect(held.scrub("xabc%23y")).toBe("x" + M + "y");
    const word = encodeURIComponent("a#####z");
    expect(held.scrub("x" + word + "y")).toBe("x" + word + "y");
    expect(held.scrub("%25demo")).toBe("%25" + M);
    expect(held.scrub("%2525demo")).toBe("%2525" + M);
    const lead = "%" + "25".repeat(25000) + "2F";
    expect(held.scrub(lead + "demo")).toBe(lead + M);
  });

  it("masks a short custom word only as a whole word, not inside longer words or URLs", () => {
    const held = heldWith(["Fake user", "abcd1234"]);
    expect(held.scrub("xabcd1234y")).toBe("xabcd1234y");
    expect(held.scrub("abcd12345")).toBe("abcd12345");
    expect(held.scrub("abcd1234")).toBe(M);
    expect(held.scrub("see abcd1234 now")).toBe(`see ${M} now`);
    expect(held.scrub("/abcd1234/")).toBe(`/${M}/`);
    expect(held.scrub("name=abcd1234&x")).toBe(`name=${M}&x`);
    expect(held.scrub("end abcd1234")).toBe(`end ${M}`);
  });

  it("still masks a password with a symbol at an edge inside a longer word", () => {
    const mockPassword = ["p@ss", "word#"].join("!");
    const held = heldWith(["Fake password", mockPassword]);
    expect(held.scrub(`a ${mockPassword} b`)).toBe(`a ${M} b`);
    expect(held.scrub(`xx${mockPassword}yy`)).toBe(`xx${M}yy`);
  });

  it("masks the encoded forms of an alphanumeric-edged secret with symbols inside, without throwing", () => {
    const secret = "ab-c.d+1$z";
    const held = heldWith(["Fake symbols", secret]);
    for (const form of secretForms(secret)) {
      expect(held.scrub(`q=${form}&r`), form).toBe(`q=${M}&r`);
      expect(held.scrub(`x${form}y`), form).toBe(`x${form}y`);
    }
  });

  it("masks a secret right after an escape sequence that ends in a word character", () => {
    const held = heldWith(["Fake user", "abcd1234"]);
    expect(held.scrub("line\\nabcd1234")).toBe(`line\\n${M}`);
    expect(held.scrub("x%3Dabcd1234")).toBe(`x%3D${M}`);
    expect(held.scrub("https%3A%2F%2Fh%2Fabcd1234")).toBe(`https%3A%2F%2Fh%2F${M}`);
    expect(held.scrub("\u001b[32mabcd1234")).toBe(`\u001b[32m${M}`);
  });

  it("masks a short secret after a literal-escaped ANSI colour, nested percent-encoding or quoted-printable", () => {
    const held = heldWith(["Fake user", "abcd1234"]);
    for (const lead of ["\\u001b[32m", "\\x1b[1m", "\\033[0m", "\\e[0m", "%252F", "%25252F", "=3D"]) {
      expect(held.scrub(`${lead}abcd1234`), lead).toBe(`${lead}${M}`);
    }
  });

  it("masks a long word-edged token wherever it sits, even glued inside a word or after an escape", () => {
    const token = `ghp_${"a1B2c3D4e5".repeat(3)}fakeEnd`;
    const held = heldWith(["Fake token", token]);
    expect(held.scrub(`xx${token}yy`)).toBe(`xx${M}yy`);
    expect(held.scrub(`\\u001b[32m${token}`)).toBe(`\\u001b[32m${M}`);
    expect(held.scrub(`%252F${token}`)).toBe(`%252F${M}`);
    expect(held.scrub(`=3D${token}`)).toBe(`=3D${M}`);
  });

  it("switches from whole-word to anywhere matching at 16 characters, for an identifier-like custom word", () => {
    const fifteen = "Abcd1234Efgh567";
    const sixteen = `${fifteen}8`;
    const held = heldWith(["Fifteen", fifteen], ["Sixteen", sixteen]);
    expect(fifteen).toHaveLength(15);
    expect(sixteen).toHaveLength(16);
    expect(held.scrub(`id=${fifteen}&x`)).toBe(`id=${M}&x`);
    expect(held.scrub(`x${fifteen}y`)).toBe(`x${fifteen}y`);
    expect(held.scrub(`x${sixteen}y`)).toBe(`x${M}y`);
  });

  it("masks a short secret that directly follows a longer, symbol-edged one", () => {
    const mockPassword = ["p@ss", "word#"].join("!");
    const held = heldWith(["Fake password", mockPassword], ["Fake user", "abcd1234"]);
    expect(held.scrub(`${mockPassword}abcd1234`)).toBe(`${M}${M}`);
  });

  it("masks a one-time code only as a whole number, and only for a few minutes", () => {
    let now = 0;
    const held = new HeldSecrets(new VaultStore({ dataDir: dir }), () => now);
    held.remember("492039", "code");
    expect(held.scrub("Code 492039 accepted")).toBe("Code •••••• accepted");
    expect(held.scrub("order 14920391")).toBe("order 14920391");
    now = 6 * 60_000;
    expect(held.scrub("Code 492039 accepted")).toBe("Code 492039 accepted");
  });

  it("masks a password filled from elsewhere for the rest of the run, and ignores values too short to be one", () => {
    const held = new HeldSecrets(new VaultStore({ dataDir: dir }));
    held.remember("fake-vault-pass", "password");
    held.remember("abc", "password");
    expect(held.scrub("x fake-vault-pass y abc")).toBe("x •••••• y abc");
  });

  it("lists the values each bot may use, and keeps a value kept to one bot out of another's text", () => {
    const store = new VaultStore({ dataDir: dir });
    store.create({ ...at("example.com"), username: "alice", password: "fake-scoped-pass", source: "settings", bots: ["bot-a"] });
    store.create({ ...at("example.org"), username: "alice", password: "fake-every-bot", source: "settings", bots: "all" });
    store.saveSecret({ name: "Scoped custom", value: "fake-scoped-secret", source: "settings", bots: ["bot-a"] });
    store.saveSecret({ name: "Shared custom", value: "fake-shared-secret", source: "settings", bots: "all" });

    expect(store.secretValuesFor("bot-a")).toEqual(expect.arrayContaining(["fake-scoped-pass", "fake-every-bot", "fake-scoped-secret", "fake-shared-secret"]));
    expect(store.secretValuesFor("bot-b")).not.toContain("fake-scoped-pass");
    expect(store.secretValuesFor("bot-b")).not.toContain("fake-scoped-secret");
    expect(store.secretValuesFor("bot-b")).toEqual(expect.arrayContaining(["fake-every-bot", "fake-shared-secret"]));
    expect(store.secretValuesFor()).toEqual(expect.arrayContaining(["fake-scoped-pass", "fake-scoped-secret"]));

    const held = new HeldSecrets(store);
    expect(held.scrub("x fake-scoped-pass y", "bot-a")).toBe(`x ${HELD_SECRET_MASK} y`);
    expect(held.scrub("x fake-scoped-pass y", "bot-b")).toBe("x fake-scoped-pass y");
    expect(held.scrub("x fake-every-bot y", "bot-b")).toBe(`x ${HELD_SECRET_MASK} y`);
    expect(held.scrub("x fake-scoped-secret y", "bot-a")).toBe(`x ${HELD_SECRET_MASK} y`);
    expect(held.scrub("x fake-scoped-secret y", "bot-b")).toBe("x fake-scoped-secret y");
    expect(held.scrub("x fake-scoped-pass y")).toBe(`x ${HELD_SECRET_MASK} y`);
  });

  it("reads a room or member memory layer as the bot that owns it", () => {
    const store = new VaultStore({ dataDir: dir });
    store.create({ ...at("example.com"), username: "alice", password: "fake-layered-pass", source: "settings", bots: ["bot-a"] });
    expect(store.secretValuesFor("bot-a--room-r1")).toContain("fake-layered-pass");
    expect(store.secretValuesFor("bot-b--member-p1")).not.toContain("fake-layered-pass");

    const held = new HeldSecrets(store);
    expect(held.scrub("x fake-layered-pass y", "bot-a--room-r1")).toBe(`x ${HELD_SECRET_MASK} y`);
    expect(held.scrub("x fake-layered-pass y", "bot-b--member-p1")).toBe("x fake-layered-pass y");
    held.remember("fake-filled-pass", "password", ["bot-a"]);
    expect(held.scrub("x fake-filled-pass y", "bot-a--member-p1")).toBe(`x ${HELD_SECRET_MASK} y`);
  });

  it("remembers a filled password or code only for the bots its login is kept to, and a later broader fill widens it", () => {
    const held = new HeldSecrets(new VaultStore({ dataDir: dir }));
    held.remember("fake-filled-pass", "password", ["bot-a"]);
    held.remember("492039", "code", ["bot-a"]);
    expect(held.scrub("x fake-filled-pass y", "bot-a")).toBe(`x ${HELD_SECRET_MASK} y`);
    expect(held.scrub("x fake-filled-pass y", "bot-b")).toBe("x fake-filled-pass y");
    expect(held.scrub("Code 492039 accepted", "bot-a")).toBe(`Code ${HELD_SECRET_MASK} accepted`);
    expect(held.scrub("Code 492039 accepted", "bot-b")).toBe("Code 492039 accepted");
    expect(held.scrub("x fake-filled-pass y")).toBe(`x ${HELD_SECRET_MASK} y`);

    held.remember("fake-filled-pass", "password", "all");
    held.remember("492039", "code", "all");
    expect(held.scrub("x fake-filled-pass y", "bot-b")).toBe(`x ${HELD_SECRET_MASK} y`);
    expect(held.scrub("Code 492039 accepted", "bot-b")).toBe(`Code ${HELD_SECRET_MASK} accepted`);
  });

  it("drops an expired code's earlier bot scope when the code is remembered again", () => {
    let now = 0;
    const held = new HeldSecrets(new VaultStore({ dataDir: dir }), () => now);
    held.remember("492039", "code", ["bot-a"]);
    now = 6 * 60_000;
    held.remember("492039", "code", ["bot-b"]);
    expect(held.scrub("Code 492039 accepted", "bot-b")).toBe(`Code ${HELD_SECRET_MASK} accepted`);
    expect(held.scrub("Code 492039 accepted", "bot-a")).toBe("Code 492039 accepted");
  });

  it("scrubs a bot-authored message for the bot whose text it is", () => {
    const store = new VaultStore({ dataDir: dir });
    store.create({ ...at("example.com"), username: "alice", password: "fake-scoped-pass", source: "settings", bots: ["bot-a"] });
    const held = new HeldSecrets(store);
    const remove = addHeldSecretScrubber((text, botId) => held.scrub(text, botId));
    try {
      expect(redactBotAuthored({ role: "bot", kind: "text", text: "The word is fake-scoped-pass." }, "bot-a").text).toBe(`The word is ${HELD_SECRET_MASK}.`);
      expect(redactBotAuthored({ role: "bot", kind: "text", text: "The word is fake-scoped-pass." }, "bot-b").text).toBe("The word is fake-scoped-pass.");
      expect(redactBotAuthored({ role: "bot", kind: "text", text: "The word is fake-scoped-pass." }).text).toBe(`The word is ${HELD_SECRET_MASK}.`);
    } finally { remove(); }
  });

  it("runs inside every redaction once registered, short text included", () => {
    const store = new VaultStore({ dataDir: dir });
    store.create({ ...at("example.com"), username: "alice", password: "fake-hunter2", source: "settings", bots: "all" });
    const held = new HeldSecrets(store);
    const remove = addHeldSecretScrubber((text) => held.scrub(text));
    held.remember("555123", "code");
    try {
      expect(redactSecretsInText("My password is fake-hunter2, enjoy.")).toBe("My password is ••••••, enjoy.");
      expect(redactSecretsInText("555123")).toBe("••••••");
    } finally { remove(); }
    expect(redactSecretsInText("My password is fake-hunter2, enjoy.")).toBe("My password is fake-hunter2, enjoy.");
  });
});

describe("a pasted GitHub token", () => {
  // Assembled here: it only has to look like one.
  const token = ["github", "pat", "11FIXTURE0", "z".repeat(40)].join("_");
  const member = `p_${"a".repeat(22)}`;

  it("is kept sealed per sign-in, masked like every saved secret, never listed and never a bot's", () => {
    const store = new VaultStore({ dataDir: dir });
    store.setGithubToken("owner", { token, login: "octo-fixture" });
    store.setGithubToken(member, { token: `${token}m`, login: "member-login" });
    expect(readFileSync(join(dir, LOGINS_FILE), "utf8")).not.toContain(token);
    const again = new VaultStore({ dataDir: dir });
    expect(again.githubToken("owner")).toEqual({ token, login: "octo-fixture" });
    expect(again.githubToken(member)?.login).toBe("member-login");
    expect(again.secretValues()).toEqual(expect.arrayContaining([token, `${token}m`]));
    expect(again.listSecrets(TEAM_READER)).toEqual([]);
    expect(again.listSecrets({ person: member, team: false })).toEqual([]);
    expect(again.secretNamesFor("bot-a", TEAM_READER)).toEqual([]);
    expect(new HeldSecrets(again).scrub(`clone with ${token} please`)).not.toContain(token);

    again.forgetPerson(member);
    expect(again.githubToken(member)).toBeNull();
    expect(again.githubToken("owner")?.token).toBe(token);
    again.setGithubToken("owner", null);
    expect(new VaultStore({ dataDir: dir }).githubToken("owner")).toBeNull();
  });
});

describe("masked words", () => {
  const M = HELD_SECRET_MASK;
  const MEMBER = `p_${"m".repeat(22)}`;
  const diskFile = () => JSON.parse(decryptBrowserState(readFileSync(join(dir, LOGINS_FILE)), readFileSync(join(dir, LOGINS_KEY_FILE), "utf8").trim()));

  it("lets a saved secret opt out of masking and back in, still readable all the while", () => {
    const value = "fake-plain-account-id";
    const store = new VaultStore({ dataDir: dir });
    const saved = store.saveSecret({ name: "Fake account id", value, source: "settings", bots: "all" });
    const held = new HeldSecrets(store);
    expect(held.scrub(`id=${value}`)).toBe(`id=${M}`);
    expect(store.setSecretMasked(saved.id, false)).toMatchObject({ id: saved.id, masked: false });
    expect(held.scrub(`id=${value}`)).toBe(`id=${value}`);
    expect(store.secret(saved.id)?.value).toBe(value);
    expect(store.usableSecret("Fake account id", "bot-a", "file", TEAM_READER)?.value).toBe(value);
    store.setSecretMasked(saved.id, true);
    expect(held.scrub(`id=${value}`)).toBe(`id=${M}`);
    expect(store.setSecretMasked("missing", false)).toBeNull();
  });

  it("masks a secret with no flag, and writes the flag only while it is false", () => {
    const store = new VaultStore({ dataDir: dir });
    const saved = store.saveSecret({ name: "Fake flagless", value: "fake-flagless-value", source: "settings", bots: "all" });
    expect(store.secretValuesFor("bot-a")).toContain("fake-flagless-value");
    expect("masked" in diskFile().secrets[0]).toBe(false);
    store.setSecretMasked(saved.id, false);
    expect(diskFile().secrets[0].masked).toBe(false);
    store.setSecretMasked(saved.id, true);
    expect("masked" in diskFile().secrets[0]).toBe(false);
    expect(new VaultStore({ dataDir: dir }).secretValuesFor("bot-a")).toContain("fake-flagless-value");
  });

  it("opens a file written without the new fields unchanged", () => {
    const secret = { id: "old-secret", name: "Fake old secret", value: "fake-old-secret-value", source: "settings", bots: "all", createdAt: 3, updatedAt: 4 };
    writeFileSync(join(dir, LOGINS_KEY_FILE), `${KEY}\n`, { mode: 0o600 });
    writeFileSync(join(dir, LOGINS_FILE), encryptBrowserState(JSON.stringify({ version: 1, logins: [
      { id: "old-1", host: "example.com", username: "alice", password: "fake-old-login-pass", source: "card", bots: "all", createdAt: 5, updatedAt: 5 },
    ], secrets: [secret] }), KEY), { mode: 0o600 });
    const store = new VaultStore({ dataDir: dir });
    const { value: _value, ...summary } = secret;
    expect(store.listSecrets(TEAM_READER)).toEqual([summary]);
    expect(store.secretValues()).toEqual(["fake-old-login-pass", "fake-old-secret-value"]);
    expect(store.listMaskedWords()).toEqual([]);
    store.markUsed("old-1");
    expect("maskedWords" in diskFile()).toBe(false);
    expect("masked" in diskFile().secrets[0]).toBe(false);
  });

  it("keeps a file with an unmasked secret and a custom word at version 1, readable by the previous release", () => {
    const store = new VaultStore({ dataDir: dir });
    store.create({ ...at("example.com"), username: "alice", password: PASSWORD, source: "settings", bots: "all" });
    const saved = store.saveSecret({ name: "Fake plain", value: "fake-plain-value", source: "settings", bots: "all" });
    store.setSecretMasked(saved.id, false);
    store.addMaskedWord({ value: "mock-codename", bots: "all" });
    const written = diskFile();
    expect(written.version).toBe(1);
    expect(written.secrets[0].masked).toBe(false);
    expect(written.maskedWords).toHaveLength(1);
    expect(previousRelease.parse(written).logins.map((login) => login.username)).toEqual(["alice"]);
  });

  it("masks a custom word for the bots it is kept to, until it is removed, and never shows its value in a summary", () => {
    let now = 7;
    const store = new VaultStore({ dataDir: dir, now: () => now++ });
    const held = new HeldSecrets(store);
    const everyone = store.addMaskedWord({ value: "mock-word-everyone", bots: "all" });
    const kept = store.addMaskedWord({ value: "mock-word-kept", bots: ["bot-a"], label: "Fake codename" });
    expect(kept).toEqual({ id: kept.id, bots: ["bot-a"], createdAt: 8, length: "mock-word-kept".length, label: "Fake codename" });
    expect(held.scrub("x mock-word-everyone y", "bot-b")).toBe(`x ${M} y`);
    expect(held.scrub("x mock-word-kept y", "bot-a")).toBe(`x ${M} y`);
    expect(held.scrub("x mock-word-kept y", "bot-b")).toBe("x mock-word-kept y");
    expect(held.scrub("x mock-word-kept y")).toBe(`x ${M} y`);
    expect(store.listMaskedWords()).toEqual([everyone, kept]);
    expect(JSON.stringify([everyone, kept, store.listMaskedWords()])).not.toContain("mock-word");
    expect(new VaultStore({ dataDir: dir }).maskedWordValue(kept.id)).toBe("mock-word-kept");

    expect(store.removeMaskedWord(kept.id)).toBe(true);
    expect(held.scrub("x mock-word-kept y", "bot-a")).toBe("x mock-word-kept y");
    expect(store.removeMaskedWord(kept.id)).toBe(false);
    expect(store.removeMaskedWord(everyone.id)).toBe(true);
    expect("maskedWords" in diskFile()).toBe(false);
    expect(store.maskedWordValue(everyone.id)).toBeNull();
  });

  it("refuses a custom word too short for the scrubber, empty or too large, and saves nothing", () => {
    const store = new VaultStore({ dataDir: dir });
    for (const value of ["", "abc", `${"🔑".repeat(VAULT_VALUE_MAX_BYTES / 4)}x`]) {
      expect(() => store.addMaskedWord({ value, bots: "all" }), `${value.length}`).toThrow(RangeError);
    }
    expect(store.listMaskedWords()).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
    expect(store.addMaskedWord({ value: "fake", bots: "all" }).length).toBe(4);
  });

  it("unmasking an older secret of the same name does not make it the one a bot gets", () => {
    let now = 1;
    const store = new VaultStore({ dataDir: dir, now: () => now });
    const older = store.saveSecret({ name: "Fake shared name", value: "fake-older-value", source: "settings", bots: ["bot-a"] });
    now = 2;
    const newer = store.saveSecret({ name: "Fake shared name", value: "fake-newer-value", source: "settings", bots: ["bot-a", "bot-b"] });
    now = 3;
    store.setSecretMasked(older.id, false);
    expect(store.secret(older.id)?.updatedAt).toBe(1);
    expect(store.usableSecret("Fake shared name", "bot-a", "ref", TEAM_READER)?.id).toBe(newer.id);
  });

  it("lists everything the scrubber masks without a value, scoped to the bot and the reader", () => {
    const githubOwner = ["github", "pat", "fake", "o".repeat(30)].join("_");
    const githubMember = ["github", "pat", "fake", "m".repeat(30)].join("_");
    const values = ["fake-entry-login-pass", TOTP.secret, "fake-team-entry-secret", "fake-bot-b-entry-secret", "fake-unmasked-entry-secret",
      "fake-member-entry-secret", githubOwner, githubMember, "ops_fake-entry-token", "fake-bw-client-secret", "fake-bw-master-pass",
      "fake-bws-access-token", "mock-entry-word", "mock-unlabelled-word", "mock-default-lookalike"];
    const store = new VaultStore({ dataDir: dir });
    const login = store.create({ ...at("example.com"), username: "alice", password: "fake-entry-login-pass", totp: TOTP, source: "settings", bots: "all" });
    const team = store.saveSecret({ name: "Fake team secret", value: "fake-team-entry-secret", source: "settings", bots: "all" });
    const botB = store.saveSecret({ name: "Fake bot b secret", value: "fake-bot-b-entry-secret", source: "settings", bots: ["bot-b"] });
    const unmasked = store.saveSecret({ name: "Fake unmasked secret", value: "fake-unmasked-entry-secret", source: "settings", bots: "all" });
    store.setSecretMasked(unmasked.id, false);
    const own = store.saveSecret({ name: "Fake member secret", value: "fake-member-entry-secret", source: "card", bots: "all", person: MEMBER });
    store.setGithubToken("owner", { token: githubOwner, login: "octo-fake" });
    store.setGithubToken(MEMBER, { token: githubMember, login: "member-fake" });
    store.setOnePasswordToken("ops_fake-entry-token");
    store.setBitwardenCredentials({ serverUrl: "https://vault.example.test", clientId: "user.fake-id", clientSecret: "fake-bw-client-secret", password: "fake-bw-master-pass" });
    store.setBitwardenSecretsCredentials({ serverUrl: "https://vault.example.test", accessToken: "fake-bws-access-token" });
    const word = store.addMaskedWord({ value: "mock-entry-word", bots: "all", label: "Fake label" });
    store.addMaskedWord({ value: "mock-unlabelled-word", bots: ["bot-a"] });
    store.addMaskedWord({ value: "mock-default-lookalike", bots: "all", label: "Custom word" });

    const teamRows = store.maskedEntries("bot-a", TEAM_READER);
    const everyRow = store.maskedEntries(undefined, TEAM_READER);
    const memberRows = store.maskedEntries(undefined, { person: MEMBER, team: false });
    const shown = JSON.stringify([teamRows, everyRow, memberRows]);
    for (const value of values) expect(shown, value).not.toContain(value);

    const brief = (rows: typeof teamRows) => rows.map(({ source, name, removable }) => `${source}|${name}|${removable}`).sort();
    expect(brief(teamRows)).toEqual([
      "bitwarden|Bitwarden API client secret|false",
      "bitwarden|Bitwarden Secrets Manager access token|false",
      "bitwarden|Bitwarden master password|false",
      "custom|Custom word|true",
      "custom|Custom word|true",
      "custom|Fake label|true",
      "github-token|GitHub sign-in token|false",
      "login-password|example.com (alice)|false",
      "onepassword|1Password service account token|false",
      "totp|example.com (alice)|false",
      "vault-secret|Fake team secret|true",
    ]);
    // Only a name the server generated carries a key; a typed label that equals a default stays unkeyed, so no client translates it.
    expect(teamRows.filter((row) => row.nameKey).map((row) => `${row.name}|${row.nameKey}`).sort()).toEqual([
      "1Password service account token|onepasswordToken",
      "Bitwarden API client secret|bitwardenClientSecret",
      "Bitwarden Secrets Manager access token|bitwardenSecretsToken",
      "Bitwarden master password|bitwardenPassword",
      "Custom word|customWord",
      "GitHub sign-in token|githubToken",
    ]);
    expect(teamRows.filter((row) => row.name === "Custom word" && !row.nameKey)).toHaveLength(1);
    expect(new Set(teamRows.map((row) => row.id)).size).toBe(teamRows.length);
    expect(teamRows.find((row) => row.id === team.id)).toEqual({ id: team.id, source: "vault-secret", name: "Fake team secret", bots: "all", length: "fake-team-entry-secret".length, removable: true });
    expect(teamRows.find((row) => row.id === word.id)?.length).toBe("mock-entry-word".length);
    expect(teamRows.find((row) => row.id === login.id)?.length).toBe("fake-entry-login-pass".length);
    expect(teamRows.some((row) => row.id === unmasked.id)).toBe(false);
    expect(teamRows.some((row) => row.id === botB.id)).toBe(false);
    expect(everyRow.some((row) => row.id === botB.id)).toBe(true);
    expect(everyRow.some((row) => row.id === own.id)).toBe(false);

    expect(memberRows).toEqual([
      { id: `github-token:${MEMBER}`, source: "github-token", name: "GitHub sign-in token", nameKey: "githubToken", bots: "all", length: githubMember.length, removable: false },
      { id: own.id, source: "vault-secret", name: "Fake member secret", bots: "all", length: "fake-member-entry-secret".length, removable: true },
    ]);
    expect(everyRow.length + memberRows.length).toBe(store.secretValuesFor().length);
  });
});

describe("a save that spans the team file and a member's file", () => {
  const MEMBER = "p_mem0000000000000000000";
  /** Which file each write reached, in order; a write can be made to fail, or to crash the process for good. */
  const recordingDisk = () => {
    const state = { failOn: null as null | "member" | "team", crashed: false, written: [] as string[] };
    const writeFile: typeof writeFileAtomic = (path, data, options) => {
      const which = String(path).endsWith(MEMBER_SECRETS_FILE) ? "member" : "team";
      if (state.crashed || state.failOn === which) throw new Error("disk gone");
      state.written.push(which);
      writeFileAtomic(path, data, options);
    };
    return { state, writeFile };
  };
  /** A team secret and a member's, both kept to the same two bots, so forgetting one bot changes both files. */
  const shared = (store: VaultStore) => {
    const team = store.saveSecret({ name: "Fake team key", value: "fake-team-value", source: "settings", bots: ["bot-x", "bot-y"] });
    store.saveSecret({ name: "Fake member key", value: "fake-member-entry-secret", source: "card", bots: ["bot-x", "bot-y"], person: MEMBER });
    return team;
  };

  it("writes only the team file for a team-only change, so the members' file is never touched", () => {
    const { state, writeFile } = recordingDisk();
    const store = new VaultStore({ dataDir: dir, writeFile });
    shared(store);
    state.written.length = 0;
    store.addMaskedWord({ value: "mock-codename", bots: "all" });
    expect(state.written).toEqual(["team"]);
    state.failOn = "member";
    expect(store.addMaskedWord({ value: "mock-second-word", bots: "all" }).length).toBe("mock-second-word".length);
  });

  it("writes the members' file first and the team file last when both change", () => {
    const { state, writeFile } = recordingDisk();
    const store = new VaultStore({ dataDir: dir, writeFile });
    shared(store);
    state.written.length = 0;
    store.forgetBot("bot-x");
    expect(state.written).toEqual(["member", "team"]);
  });

  it("keeps the old policy, live and after a restart, when the team write fails, and puts the members' file back", () => {
    const { state, writeFile } = recordingDisk();
    const store = new VaultStore({ dataDir: dir, writeFile });
    const team = shared(store);
    state.failOn = "team";
    expect(() => store.forgetBot("bot-x")).toThrow("disk gone");
    state.failOn = null;
    const restarted = new VaultStore({ dataDir: dir });
    for (const view of [store, restarted]) {
      expect(view.secret(team.id)?.bots).toEqual(["bot-x", "bot-y"]);
      expect(view.listSecrets({ person: MEMBER, team: false }).map((one) => one.bots)).toEqual([["bot-x", "bot-y"]]);
    }
  });

  it("leaves the old team policy on disk when the process dies after the members' file and before the team file", () => {
    const { state, writeFile } = recordingDisk();
    const store = new VaultStore({ dataDir: dir, writeFile });
    const team = shared(store);
    // The team file is the second write of this save: the process is gone before it, and cannot undo anything.
    const realWrite = writeFile;
    let writes = 0;
    const dying = new VaultStore({ dataDir: dir, writeFile: (path, data, options) => {
      if (++writes === 2) { state.crashed = true; throw new Error("process died"); }
      realWrite(path, data, options);
    } });
    expect(() => dying.forgetBot("bot-x")).toThrow("process died");
    expect(new VaultStore({ dataDir: dir }).secret(team.id)?.bots).toEqual(["bot-x", "bot-y"]);
  });

  it("reads the disk again when the members' file cannot be put back", () => {
    const { state, writeFile } = recordingDisk();
    let memberWrites = 0;
    const store = new VaultStore({
      dataDir: dir,
      writeFile: (path, data, options) => {
        if (state.failOn === "team" && String(path).endsWith(MEMBER_SECRETS_FILE) && ++memberWrites > 1) throw new Error("disk gone");
        writeFile(path, data, options);
      },
    });
    const team = shared(store);
    state.failOn = "team";
    expect(() => store.forgetBot("bot-x")).toThrow("disk gone");
    state.failOn = null;
    expect(store.secret(team.id)?.bots).toEqual(new VaultStore({ dataDir: dir }).secret(team.id)?.bots);
  });
});

describe("the skill file gate and what the vault holds", () => {
  const detach: Array<() => void> = [];
  afterEach(() => { for (const off of detach.splice(0)) off(); });
  const gate = (store: VaultStore) => detach.push(new HeldSecrets(store).attach());

  it("does not refuse a file for holding a custom word", () => {
    const store = new VaultStore({ dataDir: dir });
    store.addMaskedWord({ value: "mock-codename", bots: "all" });
    gate(store);
    expect(skillFileProblem("scripts/run.sh", "echo mock-codename\n")).toBeNull();
  });

  it("refuses a file that holds a saved credential, even one kept out of chat masking", () => {
    const store = new VaultStore({ dataDir: dir });
    const saved = store.saveSecret({ name: "Fake key", value: "fake-unmasked-credential", source: "settings", bots: ["bot-x"] });
    store.setSecretMasked(saved.id, false);
    gate(store);
    expect(redactSecretsInText("fake-unmasked-credential", "bot-x")).toBe("fake-unmasked-credential");
    expect(skillFileProblem("scripts/run.sh", "KEY=fake-unmasked-credential\n")).toBe("secret");
    expect(skillFileProblem("scripts/run.sh", "echo hello\n")).toBeNull();
  });

  it("stops refusing a credential once the vault no longer holds it", () => {
    const store = new VaultStore({ dataDir: dir });
    const saved = store.saveSecret({ name: "Fake key", value: "fake-removed-credential", source: "settings", bots: "all" });
    gate(store);
    expect(skillFileProblem("run.sh", "fake-removed-credential")).toBe("secret");
    store.removeSecret(saved.id);
    expect(skillFileProblem("run.sh", "fake-removed-credential")).toBeNull();
  });
});
