import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BotLogins } from "../bot-logins.ts";
import { json, readBody } from "../harness/http.ts";
import { OnePasswordLogins, sdkOnePasswordClient } from "../onepassword.ts";
import { fakeOnePasswordSdk } from "../testing/fake-onepassword.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createVaultReaders } from "../host/vault-readers.ts";
import { HELD_SECRET_MASK as M } from "../../shared/redact.ts";
import { HeldSecrets, TEAM_READER, VaultStore } from "../vault-store.ts";
import { createLoginRoutes } from "./logins.ts";
import { dispatchRoutes } from "./table.ts";
import { createVaultRoutes, VAULT_ERRORS } from "./vault.ts";
import { createVaultMaskedRoutes } from "./vault-masked.ts";

vi.mock("../data-format.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../data-format.ts")>(),
  DATA_FORMAT: { reads: 2, writes: 2 },
}));

const VALUE = "sk_test_fake-route-secret-1";
const NEW_VALUE = "sk_test_fake-route-secret-2";
const LINKED_VALUE = "secret_fake-linked-route-3";

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** `team`: a Team Cloud, where each call says who makes it (`as`: "admin" or "member", and their person key). `as`
 * "desktop": the desktop app's own window; no `as`: a bare loopback caller, as a bot's shell is on a headless server. */
async function serve(onePasswordToken: string | null = null, team = false, saysWhichCloud = true) {
  const dir = mkdtempSync(join(tmpdir(), "omb-vault-routes-"));
  dirs.push(dir);
  const store = new VaultStore({ dataDir: dir });
  const { sdk } = fakeOnePasswordSdk({ token: "ops_fake-route-token", vaults: { v1: { title: "Shared", items: [
    { id: "n1", title: "Notion token", category: "ApiCredentials", urls: [], fields: [{ id: "credential", title: "credential", fieldType: "Concealed", value: LINKED_VALUE }] },
  ] } } });
  const onePassword = new OnePasswordLogins({ token: () => onePasswordToken, grants: () => ({}), connect: (token) => sdkOnePasswordClient(sdk, token, "0.0.0") });
  await onePassword.refresh();
  const botLogins = new BotLogins(store, onePassword);
  const logins = botLogins.routes((id) => ["pepper", "quill"].includes(id));
  const readers = createVaultReaders({ team, audienceOf: () => "team", personOf: (auth) => auth.session.id });
  const routes = [createLoginRoutes(logins), createVaultMaskedRoutes({ logins, secrets: store, reader: readers.viewer, scrubbers: () => [] }), createVaultRoutes({ logins, secrets: store, linked: () => botLogins.linkedSecrets(), keys: { usedBy: (item) => store.serversUsingKey(item) }, reader: readers.viewer, ...(saysWhichCloud ? { teamCloud: team } : {}) })];
  const answers: string[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const [role, person] = String(req.headers["x-test-as"] ?? "").split(":");
    const auth = (role === "desktop" ? { kind: "loopback", scopes: ["admin", "client"], desktopViewer: true }
      : role ? { kind: "session", session: { id: person }, via: "bearer", scopes: role === "admin" ? ["admin", "client"] : ["client"] }
      : { kind: "loopback", scopes: ["admin"] }) as unknown as RequestAuth;
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, {});
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, type = "application/json", as?: string) => {
    const response = await fetch(base + path, { method, headers: { "content-type": type, ...(as ? { "x-test-as": as } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: JSON.parse(text), cache: response.headers.get("cache-control") };
  };
  return { store, call, answers, reopen: () => new VaultStore({ dataDir: dir }) };
}

describe("the Vault routes", () => {
  it("saves and replaces a large secret under format 2 without exposing its value", async () => {
    const { call, reopen, answers } = await serve();
    const original = "🔑".repeat(16_384);
    const created = await call("POST", "/api/vault/secrets", { name: "Large fixture", value: original });
    expect(created).toMatchObject({ status: 201, body: { secret: { name: "Large fixture" } } });
    const { id } = created.body.secret;
    expect(reopen().secret(id)?.value === original).toBe(true);

    const value = "a" + "\u0001".repeat(65_534) + "b";
    const path = `/api/vault/secrets/${id}`;
    expect(await call("PATCH", path, { value })).toMatchObject({ status: 200 });
    expect(await call("PATCH", path, { value: value + "c" })).toMatchObject({ status: 400, body: { error: VAULT_ERRORS.value } });
    expect(reopen().secret(id)?.value === value).toBe(true);
    expect((await call("GET", "/api/vault")).body.secrets).toMatchObject([{ id }]);
    for (const answer of answers) expect(answer).not.toMatch(/"value":|🔑|\\u0001/u);
  });

  it("deleting a secret says which MCP servers lost their key, and a move's secret keeps its id and who may use it", async () => {
    const { store, call } = await serve();
    const added = await call("POST", "/api/vault/secrets", { id: "55555555-5555-4555-8555-555555555555", name: "Stripe", value: VALUE, bots: ["pepper"], source: "card", refOnly: true });
    expect(added).toMatchObject({ status: 201, body: { secret: { id: "55555555-5555-4555-8555-555555555555", source: "card", refOnly: true, bots: ["pepper"] } } });
    expect((await call("POST", "/api/vault/secrets", { id: "not an id!", name: "x", value: VALUE })).status).toBe(400);
    store.grantMcpKeys("stripe", ["55555555-5555-4555-8555-555555555555"]);
    expect(await call("DELETE", "/api/vault/secrets/55555555-5555-4555-8555-555555555555")).toMatchObject({ status: 200, body: { ok: true, keysOff: ["stripe"] } });
    const plain = await call("POST", "/api/vault/secrets", { name: "Other", value: VALUE });
    expect(await call("DELETE", `/api/vault/secrets/${plain.body.secret.id}`)).toMatchObject({ status: 200, body: { ok: true } });
  });

  it("lets Send to My Cloud send an updated secret again under its id on a personal Cloud, and never over a team secret", async () => {
    const { store, call, reopen } = await serve();
    const id = "66666666-6666-4666-8666-666666666666";
    const first = await call("POST", "/api/vault/secrets", { id, name: "Stripe", value: VALUE, bots: "all", source: "card" });
    expect(first.status).toBe(201);
    const again = await call("POST", "/api/vault/secrets", { id, name: "Stripe key", value: NEW_VALUE, bots: "all", source: "settings" });
    expect(again.status).toBe(201);
    expect(again.body.secret).toMatchObject({ id, name: "Stripe key" });
    expect(reopen().secret(id)?.value).toBe(NEW_VALUE);
    expect(store.secret(id)?.person).toBeUndefined();

    // On a Team Cloud a team-owned secret (no person) is still never overwritten by id.
    const team = await serve(null, true);
    const teamSecret = await team.call("POST", "/api/vault/secrets", { name: "Team key", value: VALUE }, "application/json", "admin:p_ari0000000000000000000");
    expect(teamSecret.status).toBe(201);
    const claim = await team.call("POST", "/api/vault/secrets", { id: teamSecret.body.secret.id, name: "Taken", value: NEW_VALUE, bots: "all" }, "application/json", "admin:p_ari0000000000000000000");
    expect(claim.status).toBe(404);
    expect((await team.call("POST", "/api/vault/secrets", { id: teamSecret.body.secret.id, name: "Taken", value: NEW_VALUE, bots: "all" })).status).toBe(404);
    expect(team.store.secret(teamSecret.body.secret.id)?.value).toBe(VALUE);

    // Nor is any on a server that doesn't say which kind of Cloud it is.
    const unsaid = await serve(null, false, false);
    const kept = await unsaid.call("POST", "/api/vault/secrets", { name: "Key", value: VALUE });
    expect((await unsaid.call("POST", "/api/vault/secrets", { id: kept.body.secret.id, name: "Taken", value: NEW_VALUE })).status).toBe(404);
  });

  it("add, list, change and delete a secret beside the logins, and never return its value", async () => {
    const { store, call, answers } = await serve();
    await call("POST", "/api/logins", { site: "example.com", username: "alice", password: "fake-route-login-pass" });
    const added = await call("POST", "/api/vault/secrets", { name: " Stripe secret key ", value: ` ${VALUE} ` });
    expect(added).toMatchObject({ status: 201, body: { secret: { name: "Stripe secret key", source: "settings", bots: "all" } } });
    const id = added.body.secret.id;
    expect(store.usableSecret("Stripe secret key", "pepper", "file", TEAM_READER)?.value).toBe(VALUE);

    const listed = await call("GET", "/api/vault");
    expect(listed).toMatchObject({ status: 200, cache: "no-store" });
    expect(listed.body.logins).toMatchObject([{ site: "example.com", username: "alice" }]);
    expect(listed.body.secrets).toEqual([added.body.secret]);
    expect(listed.body.onePassword).toEqual({ connected: false });

    expect((await call("PATCH", `/api/vault/secrets/${id}`, { value: NEW_VALUE, bots: ["quill"] })).body.secret).toMatchObject({ bots: ["quill"], name: "Stripe secret key" });
    expect(store.usableSecret("Stripe secret key", "quill", "ref", TEAM_READER)?.value).toBe(NEW_VALUE);
    expect(store.usableSecret("Stripe secret key", "pepper", "ref", TEAM_READER)).toBeNull();
    expect((await call("DELETE", `/api/vault/secrets/${id}`)).body).toEqual({ ok: true });
    expect((await call("DELETE", `/api/vault/secrets/${id}`)).status).toBe(404);
    expect(store.listSecrets(TEAM_READER)).toEqual([]);
    for (const answer of answers) {
      expect(answer).not.toContain(VALUE);
      expect(answer).not.toContain(NEW_VALUE);
      expect(answer).not.toContain("fake-route-login-pass");
    }
  });

  it("take JSON only, and refuse an empty name or value, bots that don't exist and other methods", async () => {
    const { store, call } = await serve();
    expect((await call("POST", "/api/vault/secrets", { name: "K", value: VALUE }, "text/plain")).status).toBe(415);
    expect(await call("POST", "/api/vault/secrets", { name: " ", value: VALUE })).toMatchObject({ status: 400, body: { error: VAULT_ERRORS.name } });
    expect(await call("POST", "/api/vault/secrets", { name: "K", value: " " })).toMatchObject({ status: 400, body: { error: VAULT_ERRORS.value } });
    expect(await call("POST", "/api/vault/secrets", { name: "K", value: "x".repeat(65_537) })).toMatchObject({ status: 400, body: { error: VAULT_ERRORS.value } });
    expect((await call("POST", "/api/vault/secrets", { name: "K", value: VALUE, bots: ["ghost"] })).status).toBe(400);
    const id = (await call("POST", "/api/vault/secrets", { name: "K", value: VALUE })).body.secret.id;
    expect((await call("PATCH", `/api/vault/secrets/${id}`, { value: "" })).status).toBe(400);
    expect((await call("PATCH", "/api/vault/secrets/missing", { name: "L" })).status).toBe(404);
    expect((await call("POST", "/api/vault")).status).toBe(405);
    expect((await call("PUT", `/api/vault/secrets/${id}`, {})).status).toBe(405);
    expect(store.secretValues()).toEqual([VALUE]);
  });

  it("list a linked 1Password secret beside the saved ones, by name only, and never change it", async () => {
    const { call, answers } = await serve("ops_fake-route-token");
    await call("POST", "/api/vault/secrets", { name: "Stripe secret key", value: VALUE });
    const listed = await call("GET", "/api/vault");
    expect(listed.body.secrets.map((secret: { name: string; source: string }) => [secret.name, secret.source])).toEqual([["Stripe secret key", "settings"], ["Notion token", "linked"]]);
    expect(listed.body.secrets[1]).toEqual({ id: "1password:v1:n1", name: "Notion token", fields: [], source: "linked", provider: "1password", bots: "all", readOnly: true,
      onePassword: { item: "v1:n1", ownBots: false } });
    expect((await call("DELETE", "/api/vault/secrets/1password:v1:n1")).status).toBe(404);
    expect((await call("PATCH", "/api/vault/secrets/1password:v1:n1", { name: "x" })).status).toBe(404);
    for (const answer of answers) expect(answer).not.toContain(LINKED_VALUE);
  });

  it("on a Team Cloud show a member only the secrets of their own, which they may delete, and an admin never those", async () => {
    const ADA = "p_ada0000000000000000000", BEN = "p_ben0000000000000000000", ARI = "p_ari0000000000000000000";
    const { store, call, answers } = await serve(null, true);
    const as = (who: string) => (method: string, path: string, body?: unknown) => call(method, path, body, "application/json", who);
    const ada = as(`member:${ADA}`), ben = as(`member:${BEN}`), ari = as(`admin:${ARI}`);
    const team = (await ari("POST", "/api/vault/secrets", { name: "Team key", value: VALUE })).body.secret;
    const own = store.saveSecret({ name: "Stripe secret key", value: NEW_VALUE, source: "card", bots: ["pepper"], refOnly: true, person: ADA });
    await ari("POST", "/api/logins", { site: "example.com", username: "ops", password: "fake-route-login-pass" });

    expect((await ari("GET", "/api/vault")).body.secrets.map((one: { id: string }) => one.id)).toEqual([team.id]);
    expect(await ada("GET", "/api/vault")).toMatchObject({ status: 200, cache: "no-store", body: { logins: [], secrets: [{ id: own.id, name: "Stripe secret key" }], onePassword: { connected: false } } });
    expect((await ben("GET", "/api/vault")).body).toEqual({ logins: [], secrets: [], onePassword: { connected: false } });

    for (const [who, caller] of [["an admin", ari], ["another member", ben]] as const) {
      expect((await caller("DELETE", `/api/vault/secrets/${own.id}`)).status, who).toBe(404);
      expect((await caller("PATCH", `/api/vault/secrets/${own.id}`, { value: "fake-overwrite", bots: "all" })).status, who).toBeGreaterThanOrEqual(403);
    }
    expect((await ari("POST", "/api/vault/secrets", { id: own.id, name: "Stripe secret key", value: "fake-overwrite", bots: "all" })).status).toBe(404);
    expect((await ada("DELETE", `/api/vault/secrets/${team.id}`)).status, "a member never deletes the team's").toBe(404);
    expect((await ada("POST", "/api/vault/secrets", { name: "Mine", value: VALUE })).status).toBe(403);
    expect((await ada("PATCH", `/api/vault/secrets/${own.id}`, { bots: "all" })).status).toBe(403);
    expect(store.secret(own.id)).toMatchObject({ value: NEW_VALUE, bots: ["pepper"], person: ADA });

    expect(await ada("DELETE", `/api/vault/secrets/${own.id}`)).toMatchObject({ status: 200, body: { ok: true } });
    expect(store.secret(own.id)).toBeNull();
    expect(store.secret(team.id)).not.toBeNull();
    for (const answer of answers) {
      expect(answer).not.toContain(NEW_VALUE);
      expect(answer).not.toContain(VALUE);
    }
  });

  it("PATCH masked:false stops masking a secret only at the owner's seat; masked:true, or a new value, leaves it as asked", async () => {
    const { store, call } = await serve();
    const held = new HeldSecrets(store);
    const id = (await call("POST", "/api/vault/secrets", { name: "Fake plain", value: VALUE })).body.secret.id;
    const path = `/api/vault/secrets/${id}`;
    const shown = (value: string) => held.scrub(`x ${value} y`);
    expect(shown(VALUE)).toBe(`x ${M} y`);

    expect((await call("PATCH", path, { masked: false })).status, "a bot's shell").toBe(403);
    expect((await call("PATCH", path, { masked: "false" }, "application/json", "admin:owner1")).status).toBe(400);
    expect((await call("PATCH", path, { masked: null, name: "Fake renamed" }, "application/json", "admin:owner1")).status).toBe(400);
    expect(store.secret(id)).toMatchObject({ name: "Fake plain" });
    expect(shown(VALUE)).toBe(`x ${M} y`);

    expect(await call("PATCH", path, { masked: false }, "application/json", "admin:owner1")).toMatchObject({ status: 200, body: { secret: { id, name: "Fake plain", masked: false } } });
    expect(shown(VALUE)).toBe(`x ${VALUE} y`);
    expect((await call("GET", "/api/vault")).body.secrets).toMatchObject([{ id, masked: false }]);
    expect((await call("GET", "/api/vault/masked", undefined, "application/json", "admin:owner1")).body.entries).toEqual([]);

    expect((await call("PATCH", path, { value: NEW_VALUE })).body.secret).not.toHaveProperty("masked");
    expect(shown(NEW_VALUE)).toBe(`x ${M} y`);
    const remasked = await call("PATCH", path, { masked: true });
    expect(remasked.status).toBe(200);
    expect(remasked.body.secret).not.toHaveProperty("masked");
    expect(shown(NEW_VALUE)).toBe(`x ${M} y`);
    expect((await call("PATCH", path, { masked: false, name: "Fake renamed" }, "application/json", "desktop:")).body.secret).toMatchObject({ name: "Fake renamed", masked: false });
    expect(store.secret(id)).toMatchObject({ name: "Fake renamed", value: NEW_VALUE, masked: false });
  });

  it("persists the value and masking in a single write and masks replacements by default", async () => {
    const { call, store } = await serve();
    const fields = { name: "Test", value: VALUE, masked: false };
    expect((await call("POST", "/api/vault/secrets", fields)).status).toBe(403);
    const created = await call("POST", "/api/vault/secrets", fields, "application/json", "desktop:");
    expect(created.body.secret.masked).toBe(false);
    const before = store.version;
    const id = created.body.secret.id;
    const answer = await call("PATCH", `/api/vault/secrets/${id}`, { value: NEW_VALUE, masked: true }, "application/json", "desktop:");
    expect(answer.status).toBe(200);
    expect(store.version).toBe(before + 1);
    expect(store.secretValuesFor()).toContain(NEW_VALUE);
    store.setSecretMasked(id, false);
    store.saveSecret({ name: "Test", value: VALUE, source: "settings", bots: "all" });
    expect(store.secretValuesFor()).toContain(VALUE);
  });

  it("on a Team Cloud PATCH masked never reaches another member's secret", async () => {
    const ADA = "p_ada0000000000000000000", BEN = "p_ben0000000000000000000", ARI = "p_ari0000000000000000000";
    const { store, call } = await serve(null, true);
    const own = store.saveSecret({ name: "Fake own key", value: NEW_VALUE, source: "card", bots: "all", person: ADA });
    expect((await call("PATCH", `/api/vault/secrets/${own.id}`, { masked: false }, "application/json", `admin:${ARI}`)).status).toBe(404);
    expect((await call("PATCH", `/api/vault/secrets/${own.id}`, { masked: false }, "application/json", `member:${BEN}`)).status).toBe(403);
    expect(store.secret(own.id)).not.toHaveProperty("masked");
  });

  it("off a Team Cloud show a session without admin nothing, and a member's own never exist there", async () => {
    const { call } = await serve();
    await call("POST", "/api/vault/secrets", { name: "Stripe secret key", value: VALUE });
    expect((await call("GET", "/api/vault", undefined, "application/json", "member:p_phone000000000000000000")).body).toEqual({ logins: [], secrets: [], onePassword: { connected: false } });
    expect((await call("GET", "/api/vault")).body.secrets).toHaveLength(1);
  });
});
