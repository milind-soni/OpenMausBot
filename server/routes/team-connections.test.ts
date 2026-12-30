import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { DATA_DIR, type AppConfig } from "../config.ts";
import type { TeamConnectionsHost } from "../host/team-connections-host.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { APP_SLUG, ConnectionScopes, PeopleConnections } from "../team-connections.ts";
import { createTeamConnectionRoutes, type TeamConnectionRouteDeps } from "./team-connections.ts";

const URL_A = "https://mail.example.com/mcp";
const URL_B = "https://other.example.com/mcp";
const EMAIL = "ada@acme.test";
const PERSON = personKey({ id: "", email: EMAIL });
const KEY = "Bearer personal-key-12345";

function setup() {
  const cfg = { mcpServers: { mail: { type: "http", url: URL_A, headers: { Authorization: "" } } } } as unknown as AppConfig;
  const people = new PeopleConnections({ dataDir: join(DATA_DIR, randomUUID()), brokerUrl: () => null, clients: () => undefined, isOwnerLive: () => true });
  const access = { active: true, live: true, refused: false, personal: true };
  const route = createTeamConnectionRoutes({
    sessionLive: () => access.live,
    policy: { appRefusal: () => undefined, mcpRefusal: () => access.refused ? "blocked" : undefined },
    cfg: () => cfg,
    host: { memberActive: () => access.active, team: { id: "team-acme-1", name: "Acme" }, people, personMcp: () => access.personal ? ["mail"] : [], personApps: () => [], link: () => null,
      ownAppsNeedKey: () => false, ownAppsPossible: () => false } as unknown as TeamConnectionsHost,
    composio: {} as TeamConnectionRouteDeps["composio"], publicOrigin: null,
  });
  const auth: RequestAuth = { kind: "session", via: "bearer", scopes: ["client"], session: {
    id: "s-ada", tokenHash: "0".repeat(64), label: "Desktop", scopes: ["client"], createdAt: 1, lastSeenAt: 1, expiresAt: 9_000,
    email: EMAIL, teamRole: "member", membershipAuthority: "team",
  } };
  const save = async (body: Record<string, unknown>, duringBodyRead = () => {}, bound = "keyTarget" in body) => {
    const answers: Array<{ status: number; body: unknown }> = [];
    const path = "/api/team/my-connections/mcp/mail/" + (bound ? "bound-key" : "key");
    await route({
      req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://localhost${path}`), path, method: "PUT", auth,
      json: (_res, status, answer) => { answers.push({ status, body: answer }); },
      readBody: async () => { duringBodyRead(); return body; },
    });
    return answers[0]!;
  };
  return { cfg, people, save, route, auth, access };
}

it("binds a phone key to the displayed server, including a private path change on the same host", async () => {
  const { route, auth, save, cfg, people, access } = setup();
  const configured = URL_A.replace("https:", "HTTPS:");
  cfg.mcpServers!.mail = { type: "http", url: configured, headers: { Authorization: "" } };
  const path = "/api/team/my-connections";
  let response: unknown;
  await route({
    req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://localhost${path}`), path, method: "GET", auth,
    json: (_res, _status, result) => { response = result; }, readBody: async () => ({}),
  });
  const target = (response as { mcp: { keyTarget: string }[] }).mcp[0]!.keyTarget;
  expect(target).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(JSON.stringify(response)).not.toContain(configured);
  expect((await save({ value: KEY }, undefined, true)).status).toBe(409);
  const body = { value: KEY, keyTarget: target };
  expect((await save(body, () => { access.active = false; })).status).toBe(403);
  access.active = true;
  expect((await save(body, () => { access.live = false; })).status).toBe(403);
  access.live = true;
  expect((await save(body, () => { access.refused = true; })).status).toBe(403);
  access.refused = false;
  expect((await save(body, () => { access.personal = false; })).status).toBe(409);
  access.personal = true;
  if (auth.kind !== "session") throw new Error("Missing session");
  auth.session.email = "ben@acme.test";
  expect((await save(body)).status).toBe(409);
  expect(people.key(personKey({ id: "", email: auth.session.email }), "mail", configured)).toBeNull();
  auth.session.email = EMAIL;
  expect(people.key(PERSON, "mail", configured)).toBeNull();
  expect((await save(body)).status).toBe(200);
  expect(people.key(PERSON, "mail", configured)?.value).toBe(KEY);
  const moved = configured + "/different";
  const result = await save({ value: "another-value", keyTarget: target }, () => {
    cfg.mcpServers!.mail = { type: "http", url: moved, headers: { Authorization: "" } };
  });
  expect(result.status).toBe(409);
  expect(people.key(PERSON, "mail", moved)).toBeNull();
});

it("answers an app slug whose percent-encoding is malformed with not found", async () => {
  const { route, auth } = setup();
  const answers: Array<{ status: number; body: unknown }> = [];
  const path = "/api/team/my-connections/apps/%E0%A4%A";
  await route({
    req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://localhost${path}`), path, method: "GET", auth,
    json: (_res, status, answer) => { answers.push({ status, body: answer }); },
    readBody: async () => ({}),
  });
  expect(answers[0]!.status).toBe(404);
});

it.each(["before request", "during body read"])("rejects a personal key when the URL changes %s", async (when) => {
  const { cfg, people, save } = setup();
  people.putKey(PERSON, EMAIL, "mail", { url: URL_A, header: "Authorization", value: "Bearer kept-key-67890" });
  const changeUrl = () => { cfg.mcpServers = { mail: { type: "http", url: URL_B, headers: { Authorization: "" } } }; };
  if (when === "before request") changeUrl();
  const answer = await save({ value: KEY, url: URL_A }, when === "during body read" ? changeUrl : undefined);

  expect(answer.status).toBe(409);
  expect(answer.body).toMatchObject({ error: expect.stringMatching(/address changed/i) });
  expect(people.key(PERSON, "mail", URL_B)).toBeNull();
  expect(people.key(PERSON, "mail", URL_A)?.value).toBe("Bearer kept-key-67890");
});

it("saves a personal key for the matching URL", async () => {
  const { people, save } = setup();
  expect(await save({ value: KEY, url: URL_A })).toEqual({ status: 200, body: { ok: true } });
  expect(people.key(PERSON, "mail", URL_A)).toEqual({ url: URL_A, header: "Authorization", value: KEY });
  expect(people.key(PERSON, "mail", URL_B)).toBeNull();
});

it("pins a key sent without a URL to the current address, as members only see the host", async () => {
  const { people, save } = setup();
  expect(await save({ value: KEY })).toEqual({ status: 200, body: { ok: true } });
  expect(people.key(PERSON, "mail", URL_A)).toEqual({ url: URL_A, header: "Authorization", value: KEY });
});

it.each(["", 123])("refuses a malformed expected URL (%s)", async (url) => {
  const { people, save } = setup();
  expect((await save({ value: KEY, url })).status).toBe(400);
  expect(people.key(PERSON, "mail", URL_A)).toBeNull();
});

it.each(["_1password", "_" + "a".repeat(63)])("accepts team app slug %s", (slug) => {
  expect(APP_SLUG.test(slug)).toBe(true);
});
it.each(["", "-x", "Bad Slug", "a/b", "__proto__", "Uppercase", "a".repeat(65)])("rejects invalid team app slug %s", (slug) => {
  expect(APP_SLUG.test(slug)).toBe(false);
});

function scopesRoute(mail: Record<string, unknown> = {}) {
  const scopes = new ConnectionScopes(join(mkdtempSync(join(tmpdir(), "omb-scope-route-")), "team-connection-scopes.json"));
  const recorded: unknown[] = [];
  const brought = new Set<string>();
  const route = createTeamConnectionRoutes({
    cfg: () => ({ mcpServers: { mail: { type: "http", url: URL_A, headers: {}, ...mail } } }) as unknown as AppConfig,
    host: { team: { id: "team-acme-1", name: "Acme" }, scopes } as TeamConnectionsHost,
    composio: {} as TeamConnectionRouteDeps["composio"], publicOrigin: null,
    brought: (slug) => brought.has(slug),
    record: (_auth, row) => { recorded.push([row.action, ...row.changed ?? []]); },
  });
  const put = async (body: Record<string, unknown>) => {
    const answers: Array<{ status: number; body: unknown }> = [];
    await route({
      req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL("http://localhost/api/team/connection-scopes"), path: "/api/team/connection-scopes", method: "PUT",
      auth: { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth,
      json: (_res, status, answer) => { answers.push({ status, body: answer }); },
      readBody: async () => body,
    });
    return answers[0]!;
  };
  return { scopes, recorded, brought, put };
}

it("keeps a server the team's while the choice of its bots is unfinished, so that choice can still be saved", async () => {
  const { put, scopes } = scopesRoute({ enabled: false, optIn: true, accessPending: true });
  expect(await put({ kind: "mcp", id: "mail", scope: "person" })).toMatchObject({ status: 409, body: { code: "access_pending" } });
  expect(scopes.person("mcp")).toEqual([]);
  expect((await put({ kind: "mcp", id: "mail", scope: "team" })).status).toBe(200);
});

it("keeps an admin's choice of the whole team, so it is never made each person's unasked", async () => {
  const { scopes, recorded, brought, put } = scopesRoute();
  expect(await put({ kind: "app", id: "slack", scope: "team" })).toEqual({ status: 200, body: { scopes: { apps: [], mcp: [] } } });
  expect(await put({ kind: "mcp", id: "mail", scope: "team" })).toEqual({ status: 200, body: { scopes: { apps: [], mcp: [] } } });
  expect(recorded, "what was the team's already is no change to report").toEqual([]);
  expect(scopes.claimNew("app", "slack")).toBe(false);
  expect(scopes.claimNew("mcp", "mail")).toBe(false);

  expect(await put({ kind: "app", id: "slack", scope: "person" })).toEqual({ status: 200, body: { scopes: { apps: ["slack"], mcp: [] } } });
  expect(await put({ kind: "app", id: "slack", scope: "team" })).toEqual({ status: 200, body: { scopes: { apps: [], mcp: [] } } });
  expect(recorded).toEqual([["app.update", "each person connects their own"], ["app.update", "connected for the whole team"]]);
  expect(scopes.claimNew("app", "slack"), "switched back by an admin").toBe(false);
  expect(scopes.claimNew("app", "figma"), "what nobody chose is still new").toBe(true);

  recorded.length = 0;
  brought.add("github");
  await put({ kind: "app", id: "notion", scope: "person" });
  await put({ kind: "app", id: "github", scope: "person" });
  expect(recorded, "an app nobody had is added; one the team used already only changes hands").toEqual([["app.add", "each person connects their own"], ["app.update", "each person connects their own"]]);
});
