import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loginPlace } from "../../shared/logins.ts";
import { HELD_SECRET_MASK as M } from "../../shared/redact.ts";
import { VAULT_SECRET_NAME_MAX, type MaskedScrubber } from "../../shared/vault.ts";
import { json, readBody } from "../harness/http.ts";
import { createVaultReaders } from "../host/vault-readers.ts";
import type { RequestAuth } from "../request-auth.ts";
import { HeldSecrets, MaskedWordExistsError, VaultStore } from "../vault-store.ts";
import { dispatchRoutes } from "./table.ts";
import { createVaultMaskedRoutes, VAULT_MASKED_ERRORS } from "./vault-masked.ts";

// Obvious fakes only. Each is 16 characters or longer, so the scrubber masks it anywhere in a text.
const SECRET = "sk_test_fake-masked-secret-1";
const WORD = "mock-codename-word-77";
const LOGIN_PASS = "fake-masked-login-pass";
const GITHUB = ["github", "pat", "fake", "m".repeat(30)].join("_");
const ADA = "p_ada0000000000000000000", ARI = "p_ari0000000000000000000";

/** The owner's seat: an admin session, or the desktop app's own window. */
const ADMIN = "admin:owner1", DESKTOP = "desktop:", MEMBER = "member:m1";
/** No header: a bare loopback caller with admin scopes, as a bot's shell is on a headless owner-trust server. */
const BOT_SHELL = undefined;
/** What the server's other scrubbers would report: sources and counts only. */
const SCRUBBERS: MaskedScrubber[] = [{ source: "email", count: 2 }, { source: "telegram", count: 1 }];

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function serve(team = false) {
  const dir = mkdtempSync(join(tmpdir(), "omb-vault-masked-"));
  dirs.push(dir);
  const store = new VaultStore({ dataDir: dir });
  const readers = createVaultReaders({ team, audienceOf: () => "team", personOf: (auth) => auth.session.id });
  const routes = [createVaultMaskedRoutes({ logins: { botExists: (id) => ["pepper", "quill"].includes(id) }, secrets: store, reader: readers.viewer, scrubbers: () => SCRUBBERS })];
  const answers: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const [role, person] = String(req.headers["x-test-as"] ?? "").split(":");
    const auth = (role === "desktop" ? { kind: "loopback", scopes: ["admin", "client"], desktopViewer: true }
      : role ? { kind: "session", session: { id: person, token: role === "token" }, via: role === "ticket" ? "ticket" : "bearer", scopes: role !== "member" ? ["admin", "client"] : ["client"] }
        : { kind: "loopback", scopes: ["admin"] }) as unknown as RequestAuth;
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, as?: string, body?: unknown, type = "application/json") => {
    const response = await fetch(base + path, { method, headers: { "content-type": type, ...(as ? { "x-test-as": as } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: JSON.parse(text), cache: response.headers.get("cache-control"), text };
  };
  const addLogin = () => store.create({ ...loginPlace("example.com", [], false), username: "alice", password: LOGIN_PASS, source: "settings", bots: "all" });
  return { store, call, answers, addLogin };
}

const reveal = (id: string) => `/api/vault/masked/${encodeURIComponent(id)}/reveal`;
const word = (id: string) => `/api/vault/masked/words/${encodeURIComponent(id)}`;

describe("the Vault's masked routes", () => {
  it("list a saved secret, a custom word and a login without a value, the login locked", async () => {
    const { store, call, answers, addLogin } = await serve();
    const secret = store.saveSecret({ name: "Fake API key", value: SECRET, source: "settings", bots: "all" });
    const added = await call("POST", "/api/vault/masked/words", ADMIN, { value: WORD, bots: "all", label: "Fake codename" });
    const login = addLogin();

    const listed = await call("GET", "/api/vault/masked", ADMIN);
    expect(listed).toMatchObject({ status: 200, cache: "no-store" });
    expect(listed.body.entries).toEqual(expect.arrayContaining([
      { id: secret.id, source: "vault-secret", name: "Fake API key", bots: "all", length: SECRET.length, removable: true },
      { id: added.body.word.id, source: "custom", name: "Fake codename", bots: "all", length: WORD.length, removable: true },
      { id: login.id, source: "login-password", name: "example.com (alice)", bots: "all", length: LOGIN_PASS.length, removable: false },
    ]));
    expect(listed.body.entries).toHaveLength(3);
    for (const answer of answers) for (const value of [SECRET, WORD, LOGIN_PASS]) expect(answer).not.toContain(value);
    expect((await call("GET", "/api/vault/masked", MEMBER))).toMatchObject({ status: 403, cache: "no-store", body: { error: VAULT_MASKED_ERRORS.admin } });
  });

  it("leave the lengths and the scrubbers' counts to the owner's seat, which the Vault list never shows anyone", async () => {
    const { call } = await serve();
    const added = await call("POST", "/api/vault/masked/words", ADMIN, { value: WORD, label: "Fake codename", bots: "all" });
    expect(added.status).toBe(201);
    const shell = await call("GET", "/api/vault/masked", BOT_SHELL);
    expect(shell).toMatchObject({ status: 200, body: { scrubbers: [] } });
    expect(shell.body.entries).toEqual([{ id: added.body.word.id, source: "custom", name: "Fake codename", bots: "all", removable: true }]);
    const owner = await call("GET", "/api/vault/masked", DESKTOP);
    expect(owner.body.entries[0].length).toBe(WORD.length);
    expect(owner.body.scrubbers).toEqual(SCRUBBERS);
  });

  it("list the server's other scrubbers read-only, by source and count", async () => {
    const { call } = await serve();
    const listed = await call("GET", "/api/vault/masked", ADMIN);
    expect(listed).toMatchObject({ status: 200, body: { entries: [], scrubbers: SCRUBBERS } });
    expect(Object.keys(listed.body.scrubbers[0]).sort()).toEqual(["count", "source"]);
  });

  it("reveal only a custom word only at the owner's seat, and in no other answer", async () => {
    const { store, call, answers } = await serve();
    const secret = store.saveSecret({ name: "Fake API key", value: SECRET, source: "settings", bots: "all" });
    const added = (await call("POST", "/api/vault/masked/words", ADMIN, { value: WORD, bots: ["pepper"] })).body.word;

    const refused: Array<[string, string | undefined]> = [["a bot's shell", BOT_SHELL], ["a client session", MEMBER], ["a token", "token:owner1"], ["a ticket", "ticket:owner1"]];
    for (const [who, as] of refused) {
      expect((await call("POST", reveal(secret.id), as)).status, who).toBe(403);
      expect((await call("POST", reveal(added.id), as)).status, who).toBe(403);
    }
    expect((await call("POST", reveal(added.id), ADMIN, {}, "text/plain")).status).toBe(415);
    for (const as of [ADMIN, DESKTOP]) {
      expect((await call("POST", reveal(secret.id), as)).status).toBe(403);
      expect(await call("POST", reveal(added.id), as)).toMatchObject({ status: 200, body: { value: WORD }, cache: "no-store" });
    }
    await call("GET", "/api/vault/masked", ADMIN);
    expect(answers.filter(answer => answer.includes(WORD))).toHaveLength(2);
    for (const answer of answers) expect(answer).not.toContain(SECRET);
  });

  it("never reveal or remove a locked value, and answer an unknown id as a missing one", async () => {
    const { store, call, addLogin } = await serve();
    const login = addLogin();
    store.setGithubToken("owner", { token: GITHUB, login: "octo-fake" });
    for (const id of [login.id, "github-token:owner"]) {
      expect(await call("POST", reveal(id), ADMIN), id).toMatchObject({ status: 403, body: { error: VAULT_MASKED_ERRORS.locked } });
      expect(await call("DELETE", word(id), ADMIN), id).toMatchObject({ status: 403, body: { error: VAULT_MASKED_ERRORS.locked } });
    }
    expect((await call("POST", "/api/vault/masked/github-token:owner/reveal", ADMIN)).status).toBe(403);
    expect((await call("POST", "/api/vault/masked/github-token%253Aowner/reveal", ADMIN)).status).toBe(404);
    expect(store.githubToken("owner")?.token).toBe(GITHUB);
    expect(await call("POST", reveal("missing-id"), ADMIN)).toMatchObject({ status: 404, body: { error: VAULT_MASKED_ERRORS.missing } });
    expect(await call("DELETE", word("missing-id"), ADMIN)).toMatchObject({ status: 404, body: { error: VAULT_MASKED_ERRORS.missing } });
  });

  it("on a Team Cloud answer a member's own secret to an admin exactly as a missing one", async () => {
    const { store, call } = await serve(true);
    const own = store.saveSecret({ name: "Fake member key", value: SECRET, source: "card", bots: "all", person: ADA });
    const missing = await call("POST", reveal("missing-id"), `admin:${ARI}`);
    const hidden = await call("POST", reveal(own.id), `admin:${ARI}`);
    expect(hidden).toMatchObject({ status: 404 });
    expect(hidden.body).toEqual(missing.body);
    // A vault secret id the admin may not read is a 404 on delete too, never the 400 that would show it exists.
    expect((await call("DELETE", word(own.id), `admin:${ARI}`)).body).toEqual(missing.body);
    expect((await call("GET", "/api/vault/masked", `admin:${ARI}`)).body.entries).toEqual([]);
    expect((await call("POST", reveal(own.id), `member:${ADA}`)).status).toBe(403);
  });

  it("a custom word is masked in the next scrub for its bots, and unmasked once the owner deletes it", async () => {
    const { store, call } = await serve();
    const held = new HeldSecrets(store);
    const text = `x ${WORD} y`;
    expect(held.scrub(text, "pepper")).toBe(text);
    const added = await call("POST", "/api/vault/masked/words", ADMIN, { value: WORD, bots: ["pepper"], label: "Fake\u0000label" });
    expect(added).toMatchObject({ status: 201, cache: "no-store" });
    expect(added.body.word).toEqual({ id: added.body.word.id, source: "custom", name: "Fake label", bots: ["pepper"], length: WORD.length, removable: true });
    expect(held.scrub(text, "pepper")).toBe(`x ${M} y`);
    expect(held.scrub(text, "quill")).toBe(text);

    expect((await call("DELETE", word(added.body.word.id), BOT_SHELL)).status).toBe(403);
    expect(held.scrub(text, "pepper")).toBe(`x ${M} y`);
    expect(await call("DELETE", word(added.body.word.id), ADMIN)).toMatchObject({ status: 200, body: { ok: true } });
    expect(held.scrub(text, "pepper")).toBe(text);
    expect((await call("DELETE", word(added.body.word.id), ADMIN)).status).toBe(404);

    const secret = store.saveSecret({ name: "Fake API key", value: SECRET, source: "settings", bots: "all" });
    expect(await call("DELETE", word(secret.id), DESKTOP)).toMatchObject({ status: 400, body: { error: VAULT_MASKED_ERRORS.secret } });
    expect(held.scrub(SECRET)).toBe(M);
  });

  it("keep a word exactly as typed, once, and refuse one too short, without bots, for a missing bot or not as a JSON object", async () => {
    const { store, call } = await serve();
    const padded = ` ${WORD} `;
    const first = await call("POST", "/api/vault/masked/words", ADMIN, { value: padded, bots: "all" });
    expect(first.status).toBe(201);
    expect((await call("POST", reveal(first.body.word.id), ADMIN)).body).toEqual({ value: padded });
    expect(await call("POST", "/api/vault/masked/words", ADMIN, { value: padded, bots: ["pepper"] })).toMatchObject({ status: 409, body: { error: new MaskedWordExistsError().message } });
    expect(store.listMaskedWords()).toHaveLength(1);

    const refused: Array<[string, unknown, string?]> = [
      ["too short", { value: "abc", bots: "all" }],
      ["empty", { value: "", bots: "all" }],
      ["not a string", { value: 12345678, bots: "all" }],
      ["no bots", { value: "mock-other-word-88" }],
      ["no bot", { value: "mock-other-word-88", bots: [] }],
      ["a missing bot", { value: "mock-other-word-88", bots: ["ghost"] }],
      ["a label too long", { value: "mock-other-word-88", bots: "all", label: "x".repeat(VAULT_SECRET_NAME_MAX + 1) }],
      ["a label not a string", { value: "mock-other-word-88", bots: "all", label: 7 }],
      ["an array", ["mock-other-word-88"]],
    ];
    for (const [why, body] of refused) expect((await call("POST", "/api/vault/masked/words", ADMIN, body)).status, why).toBe(400);
    expect((await call("POST", "/api/vault/masked/words", ADMIN, { value: "abc", bots: "all" })).body.error).toMatch(/at least 4 characters/u);
    expect((await call("POST", "/api/vault/masked/words", ADMIN, { value: "mock-other-word-88", bots: "all" }, "text/plain")).status).toBe(415);
    expect((await call("POST", "/api/vault/masked/words", MEMBER, { value: "mock-other-word-88", bots: "all" })).status).toBe(403);
    expect(store.listMaskedWords()).toHaveLength(1);
  });

  it("answer other methods 405 and other paths 404", async () => {
    const { call } = await serve();
    expect((await call("POST", "/api/vault/masked", ADMIN, {})).status).toBe(405);
    expect((await call("GET", "/api/vault/masked/words", ADMIN)).status).toBe(405);
    expect((await call("GET", reveal("some-id"), ADMIN)).status).toBe(405);
    expect((await call("POST", word("some-id"), ADMIN, {})).status).toBe(405);
    expect((await call("GET", "/api/vault/masked/some-id/other", ADMIN))).toMatchObject({ status: 404, cache: "no-store" });
    expect((await call("POST", "/api/vault/masked/bad%20id/reveal", ADMIN)).status).toBe(404);
    expect((await call("POST", reveal("x".repeat(201)), ADMIN)).status).toBe(404);
  });
});
