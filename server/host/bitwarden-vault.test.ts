import { describe, expect, it } from "vitest";

import { fakeBw, type FakeBwItem } from "../testing/fake-bw.ts";
import { parseTotpKey, totpCode } from "../totp.ts";
import { findLinkedSecret, linkedCandidates, linkedSecrets, linkedSites, readLinkedSecret } from "../vault/providers.ts";
import { loginOriginCheck } from "../../shared/logins.ts";
import { parseBitwardenCredentials } from "../routes/logins.ts";
import { BITWARDEN_BAD_KEY, BITWARDEN_WRONG_PASSWORD, BitwardenLogins, bitwardenServerUrl, parseBitwardenReference } from "./bitwarden-vault.ts";
import { BitwardenCliUnavailable } from "./bitwarden-cli.ts";
import { teamVaultReport } from "./team-vault-report.ts";

// Obvious fakes only; no network.
const CREDENTIALS = { serverUrl: "https://vault.bitwarden.com", clientId: "user.0f3c1a2b-fake", clientSecret: "fake-client-secret-xyz", password: "fake-Master-Passw0rd" };
const GITHUB_PASSWORD = "fake-github-Passw0rd";
const TOTP = "otpauth://totp/GitHub:bot?secret=JBSWY3DPEHPK3PXP&issuer=GitHub";
const STRIPE_KEY = "sk_test_fake-bw-stripe-123";
const NOTE = "fake-note-text-456";
const OAUTH_SECRET = "fake-oauth-client-secret-789";
const ITEMS: FakeBwItem[] = [
  { id: "i-github", name: "GitHub", type: 1, login: { uris: [{ uri: "https://github.com/login" }], username: "deploy-bot", password: GITHUB_PASSWORD, totp: TOTP } },
  { id: "i-stripe", name: "Stripe", type: 1, login: { username: "acct_fake", password: "fake-stripe-dashboard-pass" },
    fields: [{ name: "secret key", value: STRIPE_KEY, type: 1 }, { name: "password", value: "fake-custom-named-password", type: 1 }] },
  { id: "i-note", name: "Acme OAuth", type: 2, notes: NOTE, fields: [{ name: "client_secret", value: OAUTH_SECRET, type: 1 }] },
  { id: "i-dup-1", name: "Deploy", type: 1, login: { password: "fake-deploy-1" } },
  { id: "i-dup-2", name: "Deploy", type: 1, login: { password: "fake-deploy-2" } },
];

async function vaultOf(items: FakeBwItem[]) {
  const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items });
  const vault = new BitwardenLogins({ credentials: () => CREDENTIALS, run: fake.run });
  await vault.refresh(CREDENTIALS);
  return vault;
}

function usernamesOn(vault: BitwardenLogins, pageUrl: string) {
  return linkedCandidates(vault, new URL(pageUrl).hostname, "pepper", pageUrl).map((login) => login.username);
}

function setup(options: { credentials?: typeof CREDENTIALS | null; now?: () => number } = {}) {
  const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items: ITEMS });
  let saved = options.credentials === undefined ? CREDENTIALS : options.credentials;
  let forgotten = 0;
  const vault = new BitwardenLogins({ credentials: () => saved, run: fake.run, now: options.now, forgetAppData: () => { forgotten++; } });
  return { vault, fake, setSaved: (value: typeof CREDENTIALS | null) => { saved = value; }, forgotten: () => forgotten };
}

describe("Bitwarden through its command line tool", () => {
  it("signs in with the API key, unlocks with the master password, and lists names and sites, never a value", async () => {
    const { vault, fake } = setup();
    expect(await vault.refresh(CREDENTIALS)).toEqual({ connected: true, server: "vault.bitwarden.com", account: "bot@acme.test", items: 5 });
    expect(fake.calls).toEqual(["status", "config server https://vault.bitwarden.com", "login --apikey", "unlock --passwordenv BW_PASSWORD --raw", "status [session]",
      "sync --force [session]", "list items [session]"]);
    expect(fake.secretsInArgs, "a secret in an argument").toEqual([]);
    const text = JSON.stringify(vault.items());
    for (const value of [GITHUB_PASSWORD, STRIPE_KEY, NOTE, OAUTH_SECRET, "JBSWY3DPEHPK3PXP", CREDENTIALS.password]) expect(text).not.toContain(value);
    expect(linkedSites(vault, "pepper")).toEqual([{ site: "github.com", hosts: ["github.com"], exactHost: false, username: "deploy-bot" }]);
    // A secret by name: a Secure Note's text, and a Login's custom field; never a custom field named like a built-in one.
    // The two "Deploy" logins have no URI, so no site to fill on; they list as secrets, where a name reads the password.
    expect(linkedSecrets(vault).map((secret) => [secret.name, secret.fields, secret.provider])).toEqual([["Acme OAuth", ["client_secret"], "bitwarden"], ["Deploy", [], "bitwarden"], ["Deploy", [], "bitwarden"], ["Stripe", [], "bitwarden"]]);
  });

  it("lists a vault whose logins have no web address: the count and the names still show them, never a bare 0", async () => {
    // A login fills no site without an http(s) URI — androidapp://, an empty URI list — and a name still reads its
    // password, so it joins the secrets the way a custom field's item does. Only an item with nothing a name can read
    // stays unlisted.
    const items: FakeBwItem[] = [
      { id: "i-app", name: "Bank app", type: 1, login: { uris: [{ uri: "androidapp://com.acme.bank" }], username: "me@acme.test", password: "fake-bank-pass" } },
      { id: "i-nouri", name: "Door code", type: 1, login: { username: "front", password: "fake-door-pass" } },
      { id: "i-web", name: "Mail", type: 1, login: { uris: [{ uri: "https://mail.example.com/login" }], username: "me", password: "fake-mail-pass" } },
      { id: "i-nopass", name: "Passkey only", type: 1, login: { uris: [{ uri: "https://id.example.com" }], username: "me" } },
      { id: "i-wifi", name: "Wifi", type: 2, notes: "fake-wifi-secret" },
    ];
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items });
    const vault = new BitwardenLogins({ credentials: () => CREDENTIALS, run: fake.run });
    expect(await vault.refresh(CREDENTIALS)).toEqual({ connected: true, server: "vault.bitwarden.com", account: "bot@acme.test", items: 4 });
    expect(linkedSites(vault, "pepper")).toEqual([{ site: "example.com", hosts: ["mail.example.com"], exactHost: false, username: "me" }]);
    expect(linkedSecrets(vault).map((secret) => [secret.name, secret.provider])).toEqual([["Bank app", "bitwarden"], ["Door code", "bitwarden"], ["Wifi", "bitwarden"]]);
    const read = async (label: string) => { const use = findLinkedSecret([vault], label, "pepper"); return use ? readLinkedSecret(use) : null; };
    expect(await read("Bank app")).toBe("fake-bank-pass");
    expect(await read("Door code")).toBe("fake-door-pass");
    expect(await read("bw://i-app")).toBe("fake-bank-pass");
    expect(findLinkedSecret([vault], "Passkey only", "pepper")).toBeNull();
  });

  it("fills a login on its site with its password and 2FA key, read from Bitwarden at fill time", async () => {
    const { vault, fake } = setup();
    await vault.refresh();
    expect(linkedCandidates(vault, "evil-github.com.example", "pepper", "https://evil-github.com.example/")).toEqual([]);
    const [candidate] = linkedCandidates(vault, "github.com", "pepper", "https://github.com/login");
    expect(candidate).toMatchObject({ site: "github.com", username: "deploy-bot", source: "bitwarden" });
    fake.calls.length = 0;
    expect(await candidate!.secrets()).toEqual({ password: GITHUB_PASSWORD, totp: parseTotpKey(TOTP) });
    expect(fake.calls).toEqual(["get item i-github [session]"]);
  });

  it("reads a secret by name or by bw:// reference: password, username, totp, notes or a custom field", async () => {
    const now = Date.UTC(2026, 10, 17, 12);
    const { vault } = setup({ now: () => now });
    await vault.refresh();
    const read = async (label: string) => { const use = findLinkedSecret([vault], label, "pepper"); return use ? readLinkedSecret(use) : null; };
    expect(await read("Stripe")).toBe(STRIPE_KEY);
    expect(await read("Acme OAuth")).toBe(NOTE);
    expect(await read("Acme OAuth client_secret")).toBe(OAUTH_SECRET);
    expect(await read("bw://GitHub/password")).toBe(GITHUB_PASSWORD);
    expect(await read("bw://GitHub")).toBe(GITHUB_PASSWORD);
    expect(await read("bw://i-github/username")).toBe("deploy-bot");
    expect(await read("bw://github/totp")).toBe(totpCode(parseTotpKey(TOTP)!, now));
    expect(await read("bw://Acme OAuth")).toBe(NOTE);
    expect(await read("bw://Acme OAuth/client_secret")).toBe(OAUTH_SECRET);
    expect(await read("bw://Stripe/secret key")).toBe(STRIPE_KEY);
    expect(await read("bw://Stripe/password"), "the built-in field wins over a custom one of the same name").toBe("fake-stripe-dashboard-pass");
    for (const label of ["bw://Deploy/password", "bw://Nothing/password", "bw://GitHub/nothing", "bw://Acme OAuth/totp", "GitHub"]) {
      expect(findLinkedSecret([vault], label, "pepper"), label).toBeNull();
    }
    expect(await read("Deploy"), "two of a name: the first's password, like a named custom field's").toBe("fake-deploy-1");
    expect(await read("bw://i-dup-2/password"), "two of a name: by id").toBe("fake-deploy-2");
  });

  it("answers a custom field emptied since the listing as gone, never as the login password", async () => {
    // The list's entry names the field a bare-name read takes; the item is fetched again at read time, and the entry
    // is only refreshed once a minute. A field deleted or emptied in Bitwarden in that window leaves nothing to read:
    // the login password is a different secret the name never asked for, and reading it would mark it used.
    const items: FakeBwItem[] = [
      { id: "i-key", name: "Api key", type: 1, login: { uris: [{ uri: "https://api.example.com" }], username: "me", password: "fake-api-login-pass" },
        fields: [{ name: "key", value: "fake-api-key-1", type: 1 }] },
    ];
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items });
    const vault = new BitwardenLogins({ credentials: () => CREDENTIALS, run: fake.run });
    await vault.refresh();
    const read = () => readLinkedSecret(findLinkedSecret([vault], "Api key", "pepper")!);
    items[0]!.fields = [];
    await expect(read()).rejects.toThrow("Api key is no longer in Bitwarden");
    expect(linkedSecrets(vault).find((secret) => secret.name === "Api key"), "not marked used").not.toHaveProperty("lastUsedAt");
  });

  it("parses bw:// references and checks the server address", () => {
    expect(parseBitwardenReference("bw://GitHub/totp")).toEqual({ item: "GitHub", field: "totp" });
    expect(parseBitwardenReference(" bw://Acme OAuth ")).toEqual({ item: "Acme OAuth" });
    for (const other of ["GitHub", "bw://", "bw://a/b/c", "bw://a/b?x=1", "op://a/b"]) expect(parseBitwardenReference(other), other).toBeNull();
    expect(bitwardenServerUrl("https://vault.bitwarden.eu/")).toBe("https://vault.bitwarden.eu");
    expect(bitwardenServerUrl("https://vw.example.test/bitwarden/")).toBe("https://vw.example.test/bitwarden");
    for (const bad of ["http://vault.example.test", "https://user:pass@vault.example.test", "https://vault.example.test/?a=1", "vault.bitwarden.com", 7]) expect(bitwardenServerUrl(bad), String(bad)).toBeNull();
    expect(parseBitwardenCredentials({ ...CREDENTIALS, clientId: "user.abc" })).toMatchObject({ ok: true });
    expect(parseBitwardenCredentials({ ...CREDENTIALS, clientId: "organization.abc" })).toMatchObject({ ok: false });
    expect(parseBitwardenCredentials({ ...CREDENTIALS, serverUrl: "http://vault.example.test" })).toMatchObject({ ok: false });
    expect(parseBitwardenCredentials({ ...CREDENTIALS, password: "" })).toMatchObject({ ok: false });
  });

  it("unlocks again by itself when the session ended, and signs in again when the tool was signed out", async () => {
    const { vault, fake } = setup();
    await vault.refresh();
    fake.expire();
    fake.calls.length = 0;
    expect(await readLinkedSecret(findLinkedSecret([vault], "Stripe", "pepper")!)).toBe(STRIPE_KEY);
    expect(fake.calls).toEqual(["get item i-stripe [session]", "status", "unlock --passwordenv BW_PASSWORD --raw", "status [session]", "get item i-stripe [session]"]);
    fake.state.signedIn = null;
    fake.state.sessions.clear();
    expect(await readLinkedSecret(findLinkedSecret([vault], "Stripe", "pepper")!)).toBe(STRIPE_KEY);
    expect(fake.calls).toContain("login --apikey");
    expect(fake.secretsInArgs).toEqual([]);
  });

  it("asks Bitwarden's server for the vault at most once a minute", async () => {
    let now = 1_000_000;
    const { vault, fake } = setup({ now: () => now });
    await vault.refresh();
    fake.calls.length = 0;
    await readLinkedSecret(findLinkedSecret([vault], "Stripe", "pepper")!);
    await readLinkedSecret(findLinkedSecret([vault], "Acme OAuth", "pepper")!);
    expect(fake.calls.filter((call) => call.startsWith("sync"))).toEqual([]);
    now += 61_000;
    await readLinkedSecret(findLinkedSecret([vault], "Stripe", "pepper")!);
    expect(fake.calls.filter((call) => call.startsWith("sync"))).toEqual(["sync [session]"]);
  });

  it("says plainly why it can't connect: the master password, the API key, the server or the time, and keeps nothing", async () => {
    const wrongPassword = setup({ credentials: null });
    await expect(wrongPassword.vault.refresh({ ...CREDENTIALS, password: "fake-wrong" })).rejects.toThrow(BITWARDEN_WRONG_PASSWORD);
    const wrongKey = setup({ credentials: null });
    await expect(wrongKey.vault.refresh({ ...CREDENTIALS, clientSecret: "fake-wrong" })).rejects.toThrow(BITWARDEN_BAD_KEY);
    const away = setup({ credentials: null });
    away.fake.state.unreachable = true;
    await expect(away.vault.refresh({ ...CREDENTIALS, serverUrl: "https://vw.example.test" })).rejects.toThrow("Could not reach the Bitwarden server at vw.example.test.");
    const slow = setup({ credentials: null });
    slow.fake.state.slow = true;
    await expect(slow.vault.refresh(CREDENTIALS)).rejects.toThrow("Bitwarden did not answer in time.");
    // Connected, then the server goes away: the status says so, with its class for the Admin's report.
    const { vault, fake } = setup();
    await vault.refresh();
    fake.state.unreachable = true;
    expect((await vault.refresh()).error).toMatch(/^Could not reach the Bitwarden server at vault\.bitwarden\.com\./u);
    expect(vault.failure()).toBe("cant-connect");
    expect(teamVaultReport({ secrets: [], bots: [], onePassword: { connected: false }, bitwarden: { status: vault.status(), failure: vault.failure() } }).providers)
      .toEqual([{ kind: "1password", connected: false, label: "" }, { kind: "bitwarden", connected: true, label: "vault.bitwarden.com", lastError: "cant-connect" }]);
  });

  it("never shows what the tool printed: a failure it cannot name says only that it could not be read", async () => {
    // The tool's own output is not what the person reads. An error this code does not
    // recognise must not put its message into the status, where the UI shows it.
    const vault = new BitwardenLogins({
      credentials: () => CREDENTIALS,
      run: async () => { throw new Error("vault failed for client_id user.0f3c1a2b with client_secret fake-client-secret-xyz"); },
    });
    await vault.refresh();
    expect(vault.status().error).toBe("Bitwarden could not be read. Try again, or connect it again.");
    expect(vault.status().error).not.toContain("fake-client-secret-xyz");
    expect(vault.failure()).toBe("unavailable");
  });

  it("says the tool is missing when it could not be set up, because that is what the person has to do", async () => {
    // The tool failing to install is a setup problem, not a vault that could not be read.
    // Its own message names the download, never the account, so it may be shown.
    const vault = new BitwardenLogins({
      credentials: () => CREDENTIALS,
      run: async () => { throw new BitwardenCliUnavailable("the download failed its SHA-256 check"); },
    });
    await vault.refresh();
    expect(vault.status().error).toBe("Bitwarden's command line tool is missing on this computer. Connect again to set it up.");
    expect(vault.failure()).toBe("unavailable");
  });

  it("offers a regular-expression login only on a URL the pattern matches", async () => {
    const vault = await vaultOf([{ id: "i-re", name: "Example", type: 1, login: { uris: [{ uri: String.raw`^https://example\.com/login$`, match: 4 }], username: "ada", password: "fake-re-pass" } }]);
    const [offered] = linkedCandidates(vault, "example.com", "pepper", "https://example.com/login");
    expect(offered?.username).toBe("ada");
    expect(loginOriginCheck("https://example.com/login", offered!).ok).toBe(true);
    expect(offered?.acceptsPage?.("https://example.com/login")).toBe(true);
    expect(offered?.acceptsPage?.("https://example.com/other")).toBe(false);
    expect(usernamesOn(vault, "https://EXAMPLE.com/login"), "regular expressions are case insensitive").toEqual(["ada"]);
    expect(usernamesOn(vault, "https://example.com/other")).toEqual([]);
  });

  it("treats a URI with no match, and base domain, as the registrable domain", async () => {
    const vault = await vaultOf([
      { id: "i-def", name: "Default", type: 1, login: { uris: [{ uri: "https://example.com/login" }], username: "def", password: "fake-pass" } },
      { id: "i-base", name: "Base", type: 1, login: { uris: [{ uri: "https://example.net/login", match: 0 }], username: "base", password: "fake-pass" } },
    ]);
    expect(usernamesOn(vault, "https://accounts.example.com/app")).toEqual(["def"]);
    expect(usernamesOn(vault, "http://example.com/other")).toEqual(["def"]);
    expect(usernamesOn(vault, "https://example.com.evil.test/login")).toEqual([]);
    expect(usernamesOn(vault, "https://www.example.net/home")).toEqual(["base"]);
    expect(usernamesOn(vault, "https://example.com/home")).not.toContain("base");
  });

  it("fills a default-match login on localhost, an IP address and a host with a port, as before match modes were read", async () => {
    const vault = await vaultOf([
      { id: "i-local", name: "Local app", type: 1, login: { uris: [{ uri: "http://localhost:3000/login" }], username: "dev", password: "fake-pass" } },
      { id: "i-loop", name: "Loopback", type: 1, login: { uris: [{ uri: "http://127.0.0.1:5173/" }], username: "loop", password: "fake-pass" } },
      { id: "i-lan", name: "Router", type: 1, login: { uris: [{ uri: "https://192.168.1.10:8443/", match: 0 }], username: "admin", password: "fake-pass" } },
      { id: "i-port", name: "Ported", type: 1, login: { uris: [{ uri: "https://example.com:8443/login" }], username: "port", password: "fake-pass" } },
      { id: "i-bare", name: "Bare port", type: 1, login: { uris: [{ uri: "localhost:4000" }], username: "bare", password: "fake-pass" } },
    ]);
    const [local] = linkedCandidates(vault, "localhost", "pepper", "http://localhost:8080/app");
    expect(local?.username).toBe("dev");
    expect(loginOriginCheck("http://localhost:3000/login", local!).ok).toBe(true);
    expect(local?.acceptsPage?.("http://localhost:9999/")).toBe(true);
    expect(local?.acceptsPage?.("http://127.0.0.1:3000/login")).toBe(false);
    expect(usernamesOn(vault, "http://127.0.0.1:5173/app")).toEqual(["loop"]);
    const [lan] = linkedCandidates(vault, "192.168.1.10", "pepper", "https://192.168.1.10/admin");
    expect(lan?.username).toBe("admin");
    expect(loginOriginCheck("https://192.168.1.10/admin", lan!).ok).toBe(true);
    expect(usernamesOn(vault, "https://192.168.1.11:8443/")).toEqual([]);
    expect(usernamesOn(vault, "https://example.com/other")).toEqual(["port"]);
    expect(usernamesOn(vault, "https://app.example.com:9000/")).toEqual(["port"]);
    expect(linkedSites(vault, "pepper").map((site) => site.site).sort()).toEqual(["127.0.0.1", "192.168.1.10", "example.com", "localhost"]);
    expect(linkedSecrets(vault).map((secret) => secret.name), "a bare name and port is still a secret").toContain("Bare port");
  });

  it("matches host mode on hostname and port only", async () => {
    const vault = await vaultOf([{ id: "i-host", name: "Host", type: 1, login: { uris: [{ uri: "https://sub.domain.com:4000/page.html", match: 1 }], username: "ada", password: "fake-pass" } }]);
    const [onPort] = linkedCandidates(vault, "sub.domain.com", "pepper", "https://sub.domain.com:4000/page.html");
    expect(onPort?.username).toBe("ada");
    expect(onPort?.acceptsPage?.("http://sub.domain.com:4000/other")).toBe(true);
    expect(onPort?.acceptsPage?.("https://sub.domain.com/page.html")).toBe(false);
    expect(onPort?.acceptsPage?.("https://sub.domain.com:5000/page.html")).toBe(false);
    expect(usernamesOn(vault, "https://sub.domain.com/page.html")).toEqual([]);
    expect(usernamesOn(vault, "https://sub.domain.com:5000/page.html")).toEqual([]);
    expect(usernamesOn(vault, "https://domain.com")).toEqual([]);
    expect(usernamesOn(vault, "https://sub2.sub.domain.com:4000/")).toEqual([]);
  });

  it("matches starts-with only when the page URL begins with the saved URI", async () => {
    const vault = await vaultOf([{ id: "i-sw", name: "Prefix", type: 1, login: { uris: [{ uri: "https://sub.domain.com/path/", match: 2 }], username: "ada", password: "fake-pass" } }]);
    expect(usernamesOn(vault, "https://sub.domain.com/path/")).toEqual(["ada"]);
    expect(usernamesOn(vault, "https://sub.domain.com/path/page.html")).toEqual(["ada"]);
    expect(usernamesOn(vault, "https://sub.domain.com")).toEqual([]);
    expect(usernamesOn(vault, "https://sub.domain.com:4000/path/page.html")).toEqual([]);
    expect(usernamesOn(vault, "https://sub.domain.com/path")).toEqual([]);
  });

  it("matches exact only for the same URL", async () => {
    const vault = await vaultOf([{ id: "i-ex", name: "Exact", type: 1, login: { uris: [{ uri: "https://www.example.com/page.html", match: 3 }], username: "ada", password: "fake-pass" } }]);
    expect(usernamesOn(vault, "https://www.example.com/page.html")).toEqual(["ada"]);
    expect(usernamesOn(vault, "http://www.example.com/page.html")).toEqual([]);
    expect(usernamesOn(vault, "https://www.example.com/page.html?query=123")).toEqual([]);
    expect(usernamesOn(vault, "https://www.example.com")).toEqual([]);
  });

  it("never offers a URI marked never, including when another URI on the item does match", async () => {
    const neverOnly = await vaultOf([{ id: "i-never", name: "Nope", type: 1, login: { uris: [{ uri: "https://example.com/login", match: 5 }], username: "ada", password: "fake-pass" } }]);
    expect(usernamesOn(neverOnly, "https://example.com/login")).toEqual([]);
    expect(linkedSecrets(neverOnly).map((secret) => secret.name)).not.toContain("Nope");
    const mixed = await vaultOf([{ id: "i-mix", name: "Mix", type: 1, login: { uris: [{ uri: "https://example.com", match: 5 }, { uri: String.raw`^https://example\.com/login$`, match: 4 }], username: "ada", password: "fake-pass" } }]);
    expect(usernamesOn(mixed, "https://example.com/login")).toEqual(["ada"]);
    expect(usernamesOn(mixed, "https://example.com")).toEqual([]);
    expect(usernamesOn(mixed, "https://example.com/other")).toEqual([]);
  });

  it("fails closed on an invalid regular expression and still matches other URIs and items", async () => {
    const vault = await vaultOf([
      { id: "i-bad", name: "Broken", type: 1, login: { uris: [{ uri: "(", match: 4 }, { uri: "https://example.com/ok", match: 3 }], username: "ada", password: "fake-pass" } },
      { id: "i-ok", name: "Other", type: 1, login: { uris: [{ uri: "https://other.example.net/login" }], username: "bea", password: "fake-pass" } },
    ]);
    expect(usernamesOn(vault, "https://example.com/ok")).toEqual(["ada"]);
    expect(usernamesOn(vault, "https://example.com/no")).toEqual([]);
    expect(usernamesOn(vault, "https://www.other.example.net/home")).toEqual(["bea"]);
  });

  it("does not offer a login whose stored match is not a number, and does not list it as a secret", async () => {
    const vault = await vaultOf([{ id: "i-bad-match", name: "Bad match", type: 1, login: { uris: [{ uri: "https://example.com/login", match: "5" as unknown as number }], username: "ada", password: "fake-pass" } }]);
    expect(usernamesOn(vault, "https://example.com/login")).toEqual([]);
    expect(linkedSecrets(vault).map((secret) => secret.name)).not.toContain("Bad match");
  });

  it("offers no Bitwarden login when the page URL is missing", async () => {
    const vault = await vaultOf([{ id: "i-exact", name: "Exact", type: 1, login: { uris: [{ uri: "https://example.com/login", match: 3 }], username: "ada", password: "fake-pass" } }]);
    expect(linkedCandidates(vault, "example.com", "pepper")).toEqual([]);
    expect(usernamesOn(vault, "https://example.com/login")).toEqual(["ada"]);
  });

  it("offers no cached Bitwarden login after the saved credentials are gone", async () => {
    const { vault, setSaved } = setup();
    await vault.refresh();
    expect(usernamesOn(vault, "https://github.com/login")).toContain("deploy-bot");
    setSaved(null);
    expect(usernamesOn(vault, "https://github.com/login")).toEqual([]);
  });

  it("offers one login when any of its URIs matches, and not where none do", async () => {
    const vault = await vaultOf([{ id: "i-multi", name: "Multi", type: 1, login: {
      uris: [{ uri: "https://example.com/login", match: 0 }, { uri: "https://other.test/only", match: 3 }],
      username: "ada", password: "fake-pass",
    } }]);
    expect(usernamesOn(vault, "https://accounts.example.com/anywhere")).toEqual(["ada"]);
    expect(usernamesOn(vault, "https://other.test/only")).toEqual(["ada"]);
    expect(usernamesOn(vault, "https://other.test/else")).toEqual([]);
  });

  it("reads Bitwarden on demand before a fill, shares reads close together, and keeps the 10-minute cache for display", async () => {
    let now = 1_000_000;
    const items: FakeBwItem[] = [
      { id: "i-portal", name: "Portal", type: 1, login: { uris: [{ uri: "https://wrong.example.test/login", match: 3 }], username: "ada", password: "fake-portal-pass" } },
    ];
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items });
    const vault = new BitwardenLogins({ credentials: () => CREDENTIALS, run: fake.run, now: () => now });
    await vault.refresh();
    fake.calls.length = 0;
    now += 10_000;
    items[0]!.login!.uris = [{ uri: "https://right.example.test/login", match: 3 }];
    await vault.fresh();
    expect(fake.calls).toEqual([]);
    expect(usernamesOn(vault, "https://right.example.test/login")).toEqual([]);
    await vault.freshForFill();
    expect(fake.calls).toEqual(["sync [session]", "list items [session]"]);
    expect(usernamesOn(vault, "https://right.example.test/login")).toEqual(["ada"]);
    fake.calls.length = 0;
    now += 2_000;
    await vault.freshForFill();
    expect(fake.calls, "fills within the window share one read").toEqual([]);
    now += 4_000;
    items[0]!.login!.uris = [{ uri: "https://third.example.test/login", match: 3 }];
    await Promise.all([vault.freshForFill(), vault.freshForFill()]);
    expect(fake.calls).toEqual(["sync [session]", "list items [session]"]);
    expect(usernamesOn(vault, "https://right.example.test/login")).toEqual([]);
    expect(usernamesOn(vault, "https://third.example.test/login")).toEqual(["ada"]);
  });

  it("takes username and address rules from the live item at fill time, and refuses when a rule narrowed or vanished", async () => {
    let now = 1_000_000;
    const items: FakeBwItem[] = [
      { id: "i-app", name: "App", type: 1, login: { uris: [{ uri: "https://app.example.test/login", match: 0 }], username: "old-user", password: "fake-old-password", totp: TOTP } },
    ];
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items });
    const vault = new BitwardenLogins({ credentials: () => CREDENTIALS, run: fake.run, now: () => now });
    await vault.refresh();
    const [candidate] = linkedCandidates(vault, "app.example.test", "pepper", "https://app.example.test/login");
    expect(candidate?.username).toBe("old-user");
    items[0]!.login!.username = "new-user";
    items[0]!.login!.password = "fake-new-password";
    items[0]!.login!.uris = [{ uri: "https://app.example.test/login", match: 3 }];
    fake.calls.length = 0;
    const live = await candidate!.prepare!("https://app.example.test/login");
    expect(fake.calls).toEqual(["get item i-app [session]"]);
    expect(live?.login.username).toBe("new-user");
    expect(live?.login.exactHost).toBe(true);
    expect(live?.login.acceptsPage?.("https://app.example.test/login")).toBe(true);
    expect(live?.login.acceptsPage?.("https://other.example.test/login")).toBe(false);
    expect(live?.secrets).toEqual({ password: "fake-new-password", totp: parseTotpKey(TOTP) });
    items[0]!.login!.uris = [{ uri: "https://admin.example.test/login", match: 3 }];
    expect(await candidate!.prepare!("https://app.example.test/login"), "narrowed URI").toBeNull();
    await expect(candidate!.secrets()).rejects.toThrow("does not match this page");
    items[0]!.login!.uris = [{ uri: "https://app.example.test/login", match: 5 }];
    expect(await candidate!.prepare!("https://app.example.test/login"), "never-match URI").toBeNull();
    items[0]!.login!.uris = [];
    expect(await candidate!.prepare!("https://app.example.test/login"), "removed URI").toBeNull();
    items[0]!.login!.uris = [{ uri: "https://app.example.test/login", match: 3 }];
    fake.calls.length = 0;
    now += 6_000;
    expect((await candidate!.prepare!("https://app.example.test/login"))?.login.username).toBe("new-user");
    expect(fake.calls).toEqual(["sync [session]", "get item i-app [session]"]);
  });

  it("backs off after a failed fill refresh and recovers once Bitwarden is reachable", async () => {
    let now = 1_000_000;
    const { vault, fake } = setup({ now: () => now });
    await vault.refresh();
    fake.state.unreachable = true;
    fake.calls.length = 0;
    now += 6_000;
    await vault.freshForFill();
    expect(fake.calls).toEqual(["sync [session]"]);
    expect(vault.failure()).toBe("cant-connect");
    fake.calls.length = 0;
    now += 2_000;
    await vault.freshForFill();
    expect(fake.calls).toEqual([]);
    fake.state.unreachable = false;
    now += 4_000;
    await vault.freshForFill();
    expect(fake.calls).toEqual(["sync [session]", "list items [session]"]);
    expect(vault.failure()).toBeUndefined();
  });

  it("drops an in-flight refresh or item read overtaken by disconnect", async () => {
    let now = 1_000_000;
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items: ITEMS });
    let saved: typeof CREDENTIALS | null = CREDENTIALS;
    let onPaused: (() => void) | null = null;
    let releasePaused: (() => void) | null = null;
    let pauseCommand: string | null = null;
    const vault = new BitwardenLogins({
      credentials: () => saved,
      now: () => now,
      run: async (args, env) => {
        if (pauseCommand && args[0] === pauseCommand) {
          onPaused?.();
          await new Promise<void>((resolve) => { releasePaused = resolve; });
        }
        return fake.run(args, env);
      },
    });
    await vault.refresh();
    const [candidate] = linkedCandidates(vault, "github.com", "pepper", "https://github.com/login");
    const getStarted = new Promise<void>((resolve) => { onPaused = resolve; });
    pauseCommand = "get";
    const pendingRead = candidate!.prepare!("https://github.com/login");
    await getStarted;
    saved = null;
    vault.clear();
    releasePaused!();
    await expect(pendingRead).rejects.toThrow("no longer in Bitwarden");
    saved = CREDENTIALS;
    pauseCommand = null;
    await vault.refresh();
    now += 6_000;
    const listStarted = new Promise<void>((resolve) => { onPaused = resolve; });
    pauseCommand = "list";
    const pendingRefresh = vault.freshForFill();
    await listStarted;
    saved = null;
    await vault.disconnect();
    const beforeRelease = fake.calls.length;
    releasePaused!();
    await pendingRefresh;
    expect(fake.calls.slice(beforeRelease).some(call => /^(login|unlock) /.test(call))).toBe(false);
    expect(vault.items()).toEqual([]);
  });

  it("runs a forced sync after an in-flight sync instead of overlapping it", async () => {
    let now = 1_000_000;
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items: ITEMS });
    let activeSyncs = 0;
    let maxConcurrentSyncs = 0;
    let releaseFirstSync: (() => void) | null = null;
    let onFirstSync: (() => void) | null = null;
    let syncCount = 0;
    const vault = new BitwardenLogins({
      credentials: () => CREDENTIALS,
      now: () => now,
      run: async (args, env) => {
        if (args[0] === "sync") {
          syncCount++;
          activeSyncs++;
          maxConcurrentSyncs = Math.max(maxConcurrentSyncs, activeSyncs);
          try {
            if (syncCount === 2) {
              onFirstSync?.();
              await new Promise<void>((resolve) => { releaseFirstSync = resolve; });
            }
            return await fake.run(args, env);
          } finally {
            activeSyncs--;
          }
        }
        return fake.run(args, env);
      },
    });
    await vault.refresh();
    now += 61_000;
    const firstStarted = new Promise<void>((resolve) => { onFirstSync = resolve; });
    const secretRead = readLinkedSecret(findLinkedSecret([vault], "Stripe", "pepper")!);
    await firstStarted;
    const forcedRefresh = vault.refresh();
    releaseFirstSync!();
    await Promise.all([secretRead, forcedRefresh]);
    expect(maxConcurrentSyncs).toBe(1);
    expect(syncCount).toBe(3);
  });

  it("never leaks raw errors from a fill-time item read", async () => {
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items: ITEMS });
    let failNext = false;
    const vault = new BitwardenLogins({
      credentials: () => CREDENTIALS,
      run: async (args, env) => {
        if (failNext) throw new Error(`boom with ${CREDENTIALS.clientSecret}`);
        return fake.run(args, env);
      },
    });
    await vault.refresh();
    const [candidate] = linkedCandidates(vault, "github.com", "pepper", "https://github.com/login");
    failNext = true;
    const caught = await candidate!.prepare!("https://github.com/login").catch((error: unknown) => error as Error);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("Bitwarden could not be read. Try again, or connect it again.");
    expect((caught as Error).message).not.toContain(CREDENTIALS.clientSecret);
  });

  it("connecting another account signs the tool out first; disconnecting signs out and forgets its folder", async () => {
    const { vault, fake, setSaved, forgotten } = setup();
    await vault.refresh();
    fake.calls.length = 0;
    await vault.refresh(CREDENTIALS);
    expect(fake.calls.slice(0, 4)).toEqual(["status", "logout", "config server https://vault.bitwarden.com", "login --apikey"]);
    setSaved(null);
    await vault.disconnect();
    expect(fake.calls.at(-1)).toBe("logout");
    expect(forgotten()).toBe(1);
    expect(vault.status()).toEqual({ connected: false });
    expect(vault.items()).toEqual([]);
  });

  it("serializes a running sync across reconnect and clear", async () => {
    let now = 1_000_000;
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items: ITEMS });
    let activeSyncs = 0;
    let maxConcurrentSyncs = 0;
    let pauseNextSync = false;
    let onPausedSync: (() => void) | null = null;
    let releasePausedSync: (() => void) | null = null;
    const vault = new BitwardenLogins({
      credentials: () => CREDENTIALS,
      now: () => now,
      run: async (args, env) => {
        if (args[0] === "sync") {
          activeSyncs++;
          maxConcurrentSyncs = Math.max(maxConcurrentSyncs, activeSyncs);
          try {
            if (pauseNextSync) {
              pauseNextSync = false;
              onPausedSync?.();
              await new Promise<void>((resolve) => { releasePausedSync = resolve; });
            }
            return await fake.run(args, env);
          } finally {
            activeSyncs--;
          }
        }
        return fake.run(args, env);
      },
    });
    await vault.refresh();

    now += 6_000;
    let syncStarted = new Promise<void>((resolve) => { onPausedSync = resolve; });
    pauseNextSync = true;
    const firstFill = vault.freshForFill();
    await syncStarted;
    const reconnect = vault.refresh(CREDENTIALS);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(activeSyncs).toBe(1);
    releasePausedSync!();
    await Promise.all([firstFill, reconnect]);
    expect(maxConcurrentSyncs).toBe(1);

    now += 6_000;
    syncStarted = new Promise<void>((resolve) => { onPausedSync = resolve; });
    pauseNextSync = true;
    const secondFill = vault.freshForFill();
    await syncStarted;
    vault.clear();
    const afterClear = vault.refresh();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(activeSyncs).toBe(1);
    releasePausedSync!();
    await Promise.all([secondFill, afterClear]);
    expect(maxConcurrentSyncs).toBe(1);
  });

  it("propagates failed fill-refresh backoff through candidate collection and preparation without extra syncs", async () => {
    let now = 1_000_000;
    const { vault, fake } = setup({ now: () => now });
    await vault.refresh();
    fake.state.unreachable = true;
    fake.calls.length = 0;
    now += 6_000;

    await vault.freshForFill();
    expect(fake.calls).toEqual(["sync [session]"]);
    const [candidate] = linkedCandidates(vault, "github.com", "pepper", "https://github.com/login");
    expect(candidate).toBeDefined();

    fake.calls.length = 0;
    await expect(candidate!.prepare!("https://github.com/login")).rejects.toThrow("Could not reach the Bitwarden server");
    expect(fake.calls).toEqual([]);

    now += 2_000;
    await vault.freshForFill();
    await expect(candidate!.prepare!("https://github.com/login")).rejects.toThrow("Could not reach the Bitwarden server");
    expect(fake.calls).toEqual([]);

    fake.state.unreachable = false;
    now += 4_000;
    await vault.freshForFill();
    const prepared = await candidate!.prepare!("https://github.com/login");
    expect(prepared?.login.username).toBe("deploy-bot");
    expect(fake.calls).toEqual(["sync [session]", "list items [session]", "get item i-github [session]"]);
  });

  it("invalidates a prepared Bitwarden candidate after disconnect", async () => {
    const { vault, setSaved } = setup();
    await vault.refresh();
    const [candidate] = linkedCandidates(vault, "github.com", "pepper", "https://github.com/login");
    const prepared = await candidate!.prepare!("https://github.com/login");
    expect(prepared?.login.revalidate?.()).toBeNull();
    setSaved(null);
    vault.clear();
    expect(prepared?.login.revalidate?.()).toContain("no longer in Bitwarden");
  });

  it("retries unlock when bw exits 0 with empty stdout on list or get, and fails clearly if it stays locked", async () => {
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items: ITEMS });
    let emptyOnce = true;
    const vault = new BitwardenLogins({
      credentials: () => CREDENTIALS,
      run: async (args, env) => {
        if (emptyOnce && args[0] === "list") {
          emptyOnce = false;
          return { code: 0, stdout: "", stderr: "Master password: ", timedOut: false };
        }
        return fake.run(args, env);
      },
    });
    const status = await vault.refresh(CREDENTIALS);
    expect(status).toEqual({ connected: true, server: "vault.bitwarden.com", account: "bot@acme.test", items: 5 });
    expect(fake.calls.filter((call) => call.startsWith("unlock "))).toHaveLength(2);

    const stuck = new BitwardenLogins({
      credentials: () => CREDENTIALS,
      run: async (args, env) => (args[0] === "list" ? { code: 0, stdout: "   \n", stderr: "", timedOut: false } : fake.run(args, env)),
    });
    await stuck.refresh();
    expect(stuck.status().error).toBe("Bitwarden stayed locked. Connect it again with the master password.");
    expect(stuck.status().empty).toBeUndefined();
  });

  it("skips trashed items in listings and refuses a login moved to trash before fill", async () => {
    const items: FakeBwItem[] = [
      { id: "i-trashed", name: "Old GitHub", type: 1, deletedDate: "2026-12-01T00:00:00.000Z", login: { uris: [{ uri: "https://github.com/login" }], username: "old", password: "fake-old-password" } },
      { id: "i-live", name: "Live GitHub", type: 1, deletedDate: null, login: { uris: [{ uri: "https://github.com/login" }], username: "live", password: "fake-live-password" } },
    ];
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items });
    const vault = new BitwardenLogins({ credentials: () => CREDENTIALS, run: fake.run });
    expect(await vault.refresh(CREDENTIALS)).toEqual({ connected: true, server: "vault.bitwarden.com", account: "bot@acme.test", items: 1 });
    expect(usernamesOn(vault, "https://github.com/login")).toEqual(["live"]);
    const [candidate] = linkedCandidates(vault, "github.com", "pepper", "https://github.com/login");
    items[1]!.deletedDate = "2026-12-02T00:00:00.000Z";
    await expect(candidate!.prepare!("https://github.com/login")).rejects.toThrow("no longer in Bitwarden");
  });

  it("explains why a connected vault lists 0 items: empty or trashed, hidden passwords, or unsupported item types", async () => {
    const trashedOnly = await vaultOf([
      { id: "i-trash", name: "Deleted", type: 1, deletedDate: "2026-12-01T00:00:00.000Z", login: { uris: [{ uri: "https://example.com" }], username: "me", password: "fake-password" } },
    ]);
    expect(trashedOnly.status()).toEqual({ connected: true, server: "vault.bitwarden.com", account: "bot@acme.test", items: 0, empty: { total: 0, hiddenPasswords: 0 } });

    const hiddenPasswords = await vaultOf([
      { id: "i-hidden", name: "Shared login", type: 1, login: { uris: [{ uri: "https://example.com" }], username: "me", password: null } },
    ]);
    expect(hiddenPasswords.status()).toEqual({ connected: true, server: "vault.bitwarden.com", account: "bot@acme.test", items: 0, empty: { total: 1, hiddenPasswords: 1 } });

    const unsupported = await vaultOf([
      { id: "i-card", name: "Company Card", type: 3 },
      { id: "i-empty-note", name: "Blank", type: 2, notes: "" },
    ]);
    expect(unsupported.status()).toEqual({ connected: true, server: "vault.bitwarden.com", account: "bot@acme.test", items: 0, empty: { total: 2, hiddenPasswords: 0 } });
  });

  it.each([
    { code: 1, timedOut: false, stdout: '{"status":"unlocked"}' },
    { code: 0, timedOut: true, stdout: '{"status":"unlocked"}' },
    { code: 0, timedOut: false, stdout: "invalid" },
    { code: 0, timedOut: false, stdout: "null" },
    { code: 0, timedOut: false, stdout: '{"status":"unknown"}' },
  ])("rejects an unverified session before sync: %j", async result => {
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items: ITEMS });
    const vault = new BitwardenLogins({
      credentials: () => CREDENTIALS,
      run: async (args, env) => args[0] === "status" && env?.BW_SESSION
        ? { ...result, stderr: "" } : fake.run(args, env),
    });
    await expect(vault.refresh(CREDENTIALS)).rejects.toThrow();
    expect(fake.calls.some(call => call.startsWith("sync"))).toBe(false);
  });

  it("does not reconfigure, log in or unlock after disconnect during post-unlock status", async () => {
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items: ITEMS });
    let started!: () => void;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const commands: string[] = [];
    const vault = new BitwardenLogins({
      credentials: () => CREDENTIALS,
      run: async (args, env) => {
        commands.push(args[0]!);
        if (args[0] === "status" && env?.BW_SESSION) {
          started();
          await resume;
        }
        return fake.run(args, env);
      },
    });
    const connecting = vault.refresh(CREDENTIALS);
    await pending;
    const boundary = commands.length;
    await vault.disconnect();
    release();
    await expect(connecting).rejects.toThrow();
    expect(commands.slice(boundary).filter(command => ["config", "login", "unlock"].includes(command))).toEqual([]);
    expect(commands.filter(command => command === "unlock")).toHaveLength(1);
  });

  it("retries unlock once when post-unlock status briefly reports locked on connect, and keeps manual Refresh forced even during an automatic refresh", async () => {
    let now = 1_000_000;
    const fake = fakeBw({ ...CREDENTIALS, email: "bot@acme.test", items: ITEMS });
    let expireFirstStatus = true;
    let pauseAutoList = false;
    let onAutoList: (() => void) | null = null;
    let releaseAutoList: (() => void) | null = null;
    const vault = new BitwardenLogins({
      credentials: () => CREDENTIALS,
      now: () => now,
      run: async (args, env) => {
        if (expireFirstStatus && args[0] === "status" && env?.BW_SESSION) {
          expireFirstStatus = false;
          fake.expire();
        }
        if (pauseAutoList && args[0] === "list") {
          const listed = await fake.run(args, env);
          pauseAutoList = false;
          onAutoList?.();
          await new Promise<void>((resolve) => { releaseAutoList = resolve; });
          return listed;
        }
        return fake.run(args, env);
      },
    });
    const connected = await vault.refresh(CREDENTIALS);
    expect(connected).toEqual({ connected: true, server: "vault.bitwarden.com", account: "bot@acme.test", items: 5 });
    expect(fake.calls.filter((call) => call.startsWith("unlock "))).toHaveLength(2);

    fake.calls.length = 0;
    now += 6_000;
    const autoStarted = new Promise<void>((resolve) => { onAutoList = resolve; });
    pauseAutoList = true;
    const autoRefresh = vault.freshForFill();
    await autoStarted;
    const manualRefresh = vault.refresh();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fake.calls).not.toContain("sync --force [session]");
    releaseAutoList!();
    await Promise.all([autoRefresh, manualRefresh]);
    expect(fake.calls.indexOf("list items [session]")).toBeGreaterThanOrEqual(0);
    expect(fake.calls.indexOf("list items [session]")).toBeLessThan(fake.calls.indexOf("sync --force [session]"));
    expect(fake.calls.filter((call) => call.startsWith("sync"))).toEqual(["sync [session]", "sync --force [session]"]);
  });
});
