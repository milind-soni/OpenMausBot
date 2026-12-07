import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "../contracts.ts";
import { EngineHomes } from "../engine-homes/engine-homes.ts";
import { withOwnSignIns } from "../engine-homes/own-claude.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { ownSignInRoute, withOwnStatus } from "./own-sign-in.ts";
import { PASS } from "./table.ts";
import type { RouteContext } from "./pass.ts";

let root = "", home = "";
const member = { kind: "session", via: "cookie", scopes: ["client"], session: { id: "sess-bob", email: "bob@example.com", scopes: ["client"] } } as unknown as RequestAuth;
const bob = personKey({ id: "", email: "bob@example.com" });

function ctx(method: string, path: string, auth: RequestAuth = member, body: unknown = {}) {
  const sent: Array<{ status: number; body: unknown }> = [];
  const context = {
    req: { headers: { "content-type": "application/json" } }, res: { setHeader: () => {} }, url: new URL(`http://x${path}`), path, method, auth,
    json: (_res: unknown, status: number, out: unknown) => { sent.push({ status, body: out }); },
    readBody: async () => body,
  } as unknown as RouteContext;
  return { context, sent };
}

function sessions() {
  return {
    start: vi.fn(async (login: { instanceId: string }) => ({ phase: "waiting" as const, flowId: `flow-${login.instanceId}`, authorizationUrl: "https://claude.ai/x", expiresAt: null })),
    status: vi.fn(async () => ({ phase: "waiting" as const, flowId: "f", authorizationUrl: null, expiresAt: null })),
    complete: vi.fn(async () => {}), cancel: vi.fn(async () => {}), signOut: vi.fn(async () => {}), revokeOwner: vi.fn(),
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-own-sign-in-route-"));
  home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const homes = new EngineHomes();
  homes.start({ dataDir: join(home, ".openmausbot"), serverHome: home, audienceOf: () => "team", threads: () => [], log: () => {} });
  withOwnSignIns({
    instanceId: "claude-own-route", driverKind: "claudeAgent", displayName: "Claude", authenticationMethod: "paste-code",
    snapshot: async () => ({ state: "available" }), dispose: async () => {}, adapter: { sendTurn: async () => ({ turnId: "x" }) },
  } as unknown as ProviderInstance, { entry: { driver: "claudeAgent" }, config: { cli: join(root, "no-claude-here") }, env: { HOME: home }, log: () => {} }, homes);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a member's own Claude sign-in on a Team Cloud", () => {
  const deps = { policy: () => undefined };

  it("shows each person their own sign-in, never the account's address", async () => {
    const described = [
      { instanceId: "claude-own-route", snapshot: { state: "available", authenticated: true, account: { email: "admin@example.com" } } },
      { instanceId: "codex", snapshot: { state: "available", authenticated: true } },
    ];
    expect(await withOwnStatus(described, { auth: member }, undefined)).toBe(described);
    expect(await withOwnStatus(described, { auth: member }, deps)).toEqual([
      { instanceId: "claude-own-route", ownSignIn: true, snapshot: { state: "available", authenticated: false } },
      described[1],
    ]);
  });

  it("starts in the person's own flow, apart from the account's and anyone else's", async () => {
    const auth = sessions();
    const { context, sent } = ctx("POST", "/api/instances/claude-own-route/own-auth/start");
    await ownSignInRoute(context, deps, { sessions: { isLive: () => true }, providerAuthSessions: auth, forgetSnapshots: () => {}, instances: async () => [] });
    expect(auth.start).toHaveBeenCalledWith(expect.objectContaining({ instanceId: `claude-own-route.own-${bob}` }), "sess-bob");
    expect(sent[0]!.status).toBe(200);
  });

  it("is refused while the team's rules turn Claude off", async () => {
    const auth = sessions();
    const { context, sent } = ctx("POST", "/api/instances/claude-own-route/own-auth/start");
    await ownSignInRoute(context, { policy: () => "Acme turned Claude off." }, { sessions: { isLive: () => true }, providerAuthSessions: auth, forgetSnapshots: () => {}, instances: async () => [] });
    expect(sent).toEqual([{ status: 403, body: { error: "Acme turned Claude off." } }]);
    expect(auth.start).not.toHaveBeenCalled();
  });

  it("is not found for any other engine, and leaves the team's sign-in routes as they were", async () => {
    const auth = sessions(), deps2 = { sessions: { isLive: () => true }, providerAuthSessions: auth, forgetSnapshots: () => {}, instances: async () => [] };
    const own = ctx("POST", "/api/instances/codex/own-auth/start");
    await ownSignInRoute(own.context, deps, deps2);
    expect(own.sent).toEqual([{ status: 404, body: { error: "unknown instance" } }]);
    expect(await ownSignInRoute(ctx("POST", "/api/instances/codex/auth/start").context, deps, deps2)).toBe(PASS);
    // Off a Team Cloud nothing is anyone's own.
    expect(await ownSignInRoute(ctx("POST", "/api/instances/claude-own-route/auth/start").context, undefined, deps2)).toBe(PASS);
    expect(auth.start).not.toHaveBeenCalled();
  });
});
