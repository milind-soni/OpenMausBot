import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ExtensionGrant, ExtensionRenewMessage } from "../../shared/extension-login.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { SessionRegistry, type SessionRecord } from "../sessions.ts";
import { createExtensionLogin, EXPIRED_KEPT_MS, EXTENSION_LOGIN_TTL_MS, MAX_CODE_TRIES, RENEWS_PER_HOUR, UNCOLLECTED_MS, type ExtensionLoginDeps } from "./extension-login.ts";

const ORIGIN = "chrome-extension://gphcbacmfpoamenenhjhmpfdhikhghak";
const MBX = "mbx_" + "A".repeat(22), OTHER = "mbx_" + "B".repeat(22);
const MAIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], desktopMain: true, desktopViewer: true };
const WINDOW: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], desktopViewer: true };
const LOOPBACK: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const PHONE: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" };
const sessionAuth = (via: "bearer" | "cookie", installation?: string): RequestAuth => ({
  kind: "session", via, scopes: ["admin", "client"],
  session: { id: "s-own", label: "MausBot (Chrome)", scopes: ["admin", "client"], createdAt: 0, lastSeenAt: 0, expiresAt: 1e15, tokenHash: "x".repeat(64), ...(installation ? { installation } : {}) } as SessionRecord,
});
const GRANT: ExtensionGrant = {
  placeKey: "acct_1:env-server", kind: "server", name: "Studio", origin: "https://studio.example.test", environmentId: "env-server",
  accountId: "acct_1", role: "admin", reach: "direct", exchange: { kind: "pair", code: "ABCD-EFGH-JKLM", expiresAt: 2_000_000 },
};

let server: Server | undefined;
let dir: string | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

async function listen(overrides: Partial<ExtensionLoginDeps> = {}) {
  let now = 1_000_000;
  dir = mkdtempSync(join(tmpdir(), "omb-extension-login-"));
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => now });
  const posted: ExtensionRenewMessage[] = [];
  const deps: ExtensionLoginDeps = {
    sessions, extensionOrigins: () => new Set([ORIGIN]), hosted: false, desktopManaged: true, serviceLoopback: () => false,
    main: () => ({ postMessage: (message) => posted.push(message) }), environment: () => ({ environmentId: "env-here" }), changed: vi.fn(),
    now: () => now, ...overrides,
  };
  const login = createExtensionLogin(deps);
  let auth: RequestAuth = MAIN;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (await login.before(req, res, url.pathname, req.method ?? "GET")) return;
    await login.routes({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!res.writableEnded) json(res, 404, { error: "no route" });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", origin: ORIGIN, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const pkce = () => {
    const verifier = randomBytes(32).toString("base64url");
    return { verifier, pkceChallenge: createHash("sha256").update(verifier).digest("base64url"), grantChallenge: createHash("sha256").update(randomBytes(32)).digest("base64url") };
  };
  const ask = async (over: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const { verifier, ...challenges } = pkce();
    const started = await call("POST", "/api/auth/extension-login", { ...challenges, pkceMethod: "S256", installation: MBX, deviceName: "Chrome on Mac", extensionVersion: "0.1.195", ...over }, headers);
    return {
      ...started, verifier, collect: (presented = verifier) => call("POST", `/api/auth/extension-login/${started.body.id}/collect`, { verifier: presented }),
      /** Main checks the code the person typed (main's own auth): MausBot's, unless `typed`. */
      confirm: (typed: string = started.body.code) => { const was = auth; auth = MAIN; return call("POST", `/api/auth/extension-login/${started.body.id}/confirm`, { code: typed }).finally(() => { auth = was; }); },
    };
  };
  const renew = async (over: Record<string, unknown> = {}) => {
    const { verifier, ...challenges } = pkce();
    const started = await call("POST", "/api/auth/extension-login/renew", { ...challenges, pkceMethod: "S256", installation: MBX, places: ["acct_1:env-server"], ...over });
    return { ...started, collect: () => call("POST", `/api/auth/extension-login/${started.body.id}/collect`, { verifier }) };
  };
  return { deps, sessions, posted, call, ask, renew, as: (next: RequestAuth) => { auth = next; }, later: (ms: number) => { now += ms; } };
}

describe("MausBot's sign-in through the desktop app: start", () => {
  it("refuses, in order: not JSON, not the extension, hosted, not desktop-managed, a bot's shell, not this computer, a bad body", async () => {
    const plain = await listen();
    expect(await plain.call("POST", "/api/auth/extension-login", undefined, { "content-type": "text/plain", origin: "https://evil.test" }))
      .toMatchObject({ status: 415, body: { code: "extension_login_bad_request" } });
    expect(await plain.ask({}, { origin: "https://evil.test" })).toMatchObject({ status: 403, body: { code: "extension_login_not_extension" } });
    expect(await plain.ask({}, { origin: "" })).toMatchObject({ status: 403, body: { code: "extension_login_not_extension" } });
    expect(await plain.ask({}, { origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })).toMatchObject({ status: 403, body: { code: "extension_login_not_extension" } });
    const hosted = await listen({ hosted: true, desktopManaged: false });
    expect(await hosted.ask()).toMatchObject({ status: 403, body: { code: "extension_login_hosted" } });
    const operator = await listen({ desktopManaged: false, serviceLoopback: () => true });
    expect(await operator.ask()).toMatchObject({ status: 403, body: { code: "extension_login_not_desktop" } });
    const shared = await listen({ serviceLoopback: () => true });
    expect(await shared.ask({}, { "x-forwarded-for": "203.0.113.4" })).toMatchObject({ status: 403, body: { code: "extension_login_service_loopback" } });
    const remote = await listen();
    expect(await remote.ask({}, { "x-forwarded-for": "203.0.113.4" })).toMatchObject({ status: 403, body: { code: "extension_login_remote" } });
    for (const bad of [{ installation: "mbx_short" }, { pkceMethod: "plain" }, { extensionVersion: "latest" }, { deviceName: "" }, { extra: true }]) {
      expect(await remote.ask(bad)).toMatchObject({ status: 400, body: { code: "extension_login_bad_request" } });
    }
    expect(remote.deps.changed).not.toHaveBeenCalled();
  });

  it("holds two waiting requests from this computer, and a new start from the same copy replaces its older one", async () => {
    const { ask, call, as } = await listen();
    const first = await ask();
    expect(first).toMatchObject({ status: 201, body: { code: expect.stringMatching(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/), intervalMs: 1000 } });
    const again = await ask();
    expect(again.status).toBe(201);
    expect(await first.collect(), "the older one is gone").toMatchObject({ status: 404, body: { state: "gone" } });
    expect((await ask({ installation: OTHER })).status).toBe(201);
    expect(await ask({ installation: "mbx_" + "C".repeat(22) })).toMatchObject({ status: 429, body: { code: "extension_login_too_many" } });
    as(WINDOW);
    const listed = await call("GET", "/api/auth/extension-login");
    expect(listed.body.requests.map((request: { installation: string }) => request.installation)).toEqual([MBX, OTHER]);
    expect(JSON.stringify(listed.body)).not.toContain(again.verifier);
    expect(listed.body.requests[0]).toMatchObject({ deviceName: "Chrome on Mac", extensionVersion: "0.1.195", renew: false });
    expect(JSON.stringify(listed.body), "the desktop never shows MausBot's code: the person types it").not.toContain(again.body.code);
  });

  it("cleans the device name it shows", async () => {
    const { ask, call } = await listen();
    await ask({ deviceName: "Ada's‮ Chrome\u0007" + "x".repeat(150) });
    const [request] = (await call("GET", "/api/auth/extension-login")).body.requests;
    expect(request.deviceName).toBe("Ada's Chrome" + "x".repeat(68));
  });
});

describe("MausBot's sign-in through the desktop app: collect", () => {
  it("waits, then answers an allowed request once: This computer's session for the copy, the grants, and main's lending ID", async () => {
    const { ask, call, sessions } = await listen();
    const started = await ask();
    expect(await started.collect()).toMatchObject({ status: 202, body: { state: "waiting" } });
    expect(await started.collect(randomBytes(32).toString("base64url")), "a wrong verifier learns nothing").toMatchObject({ status: 404, body: { state: "gone" } });
    expect((await started.confirm(started.body.code.toLowerCase().replace("-", " "))).status, "typed in any case, with a space").toBe(200);
    expect(await call("POST", `/api/auth/extension-login/${started.body.id}/allow`, { grants: [GRANT], failed: [{ placeKey: "none:env-vm", name: "Local VM", reason: "needs-app" }], computerId: "lend-1" }))
      .toMatchObject({ status: 200, body: { state: "allowed" } });
    const collected = await started.collect();
    expect(collected).toMatchObject({
      status: 200,
      body: {
        state: "allowed", computerId: "lend-1", grants: [GRANT], failed: [{ reason: "needs-app" }],
        localSession: { token: expect.stringMatching(/^omb_sess_/), session: { label: "MausBot (Chrome)", scopes: ["admin", "client"], installation: MBX }, environment: { environmentId: "env-here" } },
      },
    });
    expect(sessions.authenticate(collected.body.localSession.token)?.installation).toBe(MBX);
    expect(await started.collect(), "single use").toMatchObject({ status: 404 });
  });

  it("says expired to the right verifier for two minutes after the request ends, then gone", async () => {
    const { ask, later, deps } = await listen();
    const started = await ask();
    const other = await ask({ installation: OTHER });
    vi.mocked(deps.changed).mockClear();
    later(EXTENSION_LOGIN_TTL_MS);
    expect(await started.collect()).toMatchObject({ status: 410, body: { state: "expired", code: "extension_login_expired" } });
    expect(deps.changed, "the desktop card drops it").toHaveBeenCalledTimes(1);
    expect(await started.collect()).toMatchObject({ status: 404 });
    later(EXPIRED_KEPT_MS);
    expect(await other.collect()).toMatchObject({ status: 404, body: { state: "gone" } });
    expect(deps.changed).toHaveBeenCalledTimes(1);
  });

  it("revokes a session nobody collects", async () => {
    const { ask, call, later, sessions } = await listen();
    const started = await ask();
    await started.confirm();
    await call("POST", `/api/auth/extension-login/${started.body.id}/allow`, { grants: [], failed: [] });
    expect(sessions.list().map((session) => session.installation)).toEqual([expect.stringMatching(/^mbg_/)]);
    later(UNCOLLECTED_MS + 1);
    expect(await started.collect()).toMatchObject({ status: 404 });
    expect(sessions.list()).toEqual([]);
  });

  it("tells a denied copy it was denied", async () => {
    const { ask, call, as } = await listen();
    const started = await ask();
    as(WINDOW);
    expect(await call("POST", `/api/auth/extension-login/${started.body.id}/deny`, {})).toMatchObject({ status: 200, body: { state: "denied" } });
    expect(await started.collect()).toMatchObject({ status: 403, body: { state: "denied", code: "extension_login_denied" } });
  });
});

describe("MausBot's sign-in through the desktop app: who answers", () => {
  it("lets only Electron main allow; the window may list and deny; no session, plain loopback or phone may do either", async () => {
    const { ask, call, as } = await listen();
    const started = await ask();
    const allow = () => call("POST", `/api/auth/extension-login/${started.body.id}/allow`, { grants: [], failed: [] });
    for (const auth of [WINDOW, LOOPBACK, PHONE, sessionAuth("bearer"), sessionAuth("cookie")]) {
      as(auth);
      expect(await allow()).toMatchObject({ status: 403, body: { code: "extension_login_desktop_only" } });
    }
    for (const auth of [LOOPBACK, PHONE, sessionAuth("bearer"), sessionAuth("cookie")]) {
      as(auth);
      expect(await call("GET", "/api/auth/extension-login")).toMatchObject({ status: 403, body: { code: "extension_login_desktop_only" } });
      expect(await call("POST", `/api/auth/extension-login/${started.body.id}/deny`, {})).toMatchObject({ status: 403 });
    }
    as(MAIN);
    expect(await allow(), "no allow before main confirmed the typed code").toMatchObject({ status: 403, body: { code: "extension_login_unconfirmed" } });
    await started.confirm();
    expect(await call("POST", `/api/auth/extension-login/${started.body.id}/allow`, { grants: Array.from({ length: 65 }, () => GRANT), failed: [] }))
      .toMatchObject({ status: 400, body: { code: "extension_login_bad_request" } });
    expect(await call("POST", `/api/auth/extension-login/${started.body.id}/allow`, { grants: [{ ...GRANT, exchange: { kind: "pair" } }], failed: [] })).toMatchObject({ status: 400 });
    expect((await allow()).status).toBe(200);
    expect(await allow(), "an answered request is gone").toMatchObject({ status: 404, body: { code: "extension_login_gone" } });
  });

  it("fails the request when This computer refuses the session", async () => {
    const { ask, call, sessions } = await listen();
    vi.spyOn(sessions, "openPairing").mockImplementationOnce(() => { throw new Error("Only an admin session can sign in to this Cloud."); });
    const started = await ask();
    await started.confirm();
    expect(await call("POST", `/api/auth/extension-login/${started.body.id}/allow`, { grants: [], failed: [] })).toMatchObject({ status: 403, body: { code: "extension_login_failed" } });
    expect(await started.collect()).toMatchObject({ status: 403, body: { state: "failed", error: "Only an admin session can sign in to this Cloud." } });
  });
});

describe("MausBot's sign-in through the desktop app: the typed code", () => {
  it("lets only main check it, denies the request after too many wrong codes, and never opens a session for a wrong one", async () => {
    const { ask, call, as, sessions } = await listen();
    const started = await ask();
    for (const auth of [WINDOW, LOOPBACK, PHONE, sessionAuth("bearer", MBX)]) {
      as(auth);
      expect(await call("POST", `/api/auth/extension-login/${started.body.id}/confirm`, { code: started.body.code }), JSON.stringify(auth)).toMatchObject({ status: 403 });
    }
    as(MAIN);
    expect(await started.confirm("2222-2222")).toMatchObject({ status: 403, body: { code: "extension_login_wrong_code", left: MAX_CODE_TRIES - 1 } });
    expect(await call("POST", `/api/auth/extension-login/${started.body.id}/allow`, { grants: [GRANT], failed: [] })).toMatchObject({ status: 403, body: { code: "extension_login_unconfirmed" } });
    for (let i = 2; i < MAX_CODE_TRIES; i++) expect((await started.confirm("3333-3333")).status).toBe(403);
    expect(await started.confirm("4444-4444")).toMatchObject({ status: 403, body: { left: 0 } });
    expect(await started.collect(), "too many wrong codes deny it").toMatchObject({ status: 403, body: { state: "denied" } });
    expect(sessions.list()).toEqual([]);
  });

  it("has no code to confirm on a renewal, which never shows a card", async () => {
    const { renew, as, call } = await listen();
    as(sessionAuth("bearer", MBX));
    const started = await renew();
    as(MAIN);
    expect(await call("POST", `/api/auth/extension-login/${started.body.id}/confirm`, { code: started.body.code })).toMatchObject({ status: 400 });
  });
});

describe("MausBot removed from This computer by main", () => {
  it("lets only main end a copy's sessions here, after the account signed this computer out", async () => {
    const { ask, call, as, sessions } = await listen();
    const started = await ask();
    await started.confirm();
    await call("POST", `/api/auth/extension-login/${started.body.id}/allow`, { grants: [], failed: [] });
    const token = (await started.collect()).body.localSession.token as string;
    for (const auth of [WINDOW, LOOPBACK, sessionAuth("bearer", MBX)]) {
      as(auth);
      expect((await call("POST", "/api/auth/extension-login/remove", { installation: MBX })).status).toBe(403);
    }
    as(MAIN);
    expect(await call("POST", "/api/auth/extension-login/remove", { installation: "mbx_short" })).toMatchObject({ status: 400 });
    expect(await call("POST", "/api/auth/extension-login/remove", { installation: MBX })).toMatchObject({ status: 200, body: { ended: 1 } });
    expect(sessions.sessionEnd(token)).toBe("installation_removed");
    const again = await ask();
    await again.confirm();
    expect((await call("POST", `/api/auth/extension-login/${again.body.id}/allow`, { grants: [], failed: [] })).status, "the person's typed code signs it in again").toBe(200);
  });
});

describe("MausBot's renewal through the desktop app", () => {
  it("asks main with no card, and answers grants without a new session", async () => {
    const { renew, posted, call, as } = await listen();
    as(sessionAuth("bearer", MBX));
    const started = await renew();
    expect(started).toMatchObject({ status: 201, body: { id: expect.any(String) } });
    expect(posted).toEqual([{ type: "openmausbot:extension-renew", id: started.body.id, installation: MBX, places: ["acct_1:env-server"], grantChallenge: expect.any(String) }]);
    as(MAIN);
    expect((await call("GET", "/api/auth/extension-login")).body.requests[0]).toMatchObject({ renew: true, places: ["acct_1:env-server"] });
    await call("POST", `/api/auth/extension-login/${started.body.id}/allow`, { grants: [GRANT], failed: [] });
    const collected = await started.collect();
    expect(collected).toMatchObject({ status: 200, body: { state: "allowed", grants: [GRANT] } });
    expect(collected.body).not.toHaveProperty("localSession");
  });

  it("refuses another copy's session, a cookie, the desktop away, a second waiting renewal, and too many in an hour", async () => {
    const away = await listen({ main: () => null });
    away.as(sessionAuth("bearer", MBX));
    expect(await away.renew()).toMatchObject({ status: 503, body: { code: "extension_login_desktop_away" } });
    const operator = await listen({ desktopManaged: false });
    operator.as(sessionAuth("bearer", MBX));
    expect(await operator.renew()).toMatchObject({ status: 403, body: { code: "extension_login_not_desktop" } });

    const { renew, as, call, later } = await listen();
    for (const auth of [sessionAuth("bearer"), sessionAuth("bearer", OTHER), sessionAuth("cookie", MBX), MAIN]) {
      as(auth);
      expect(await renew()).toMatchObject({ status: 403, body: { code: "extension_login_wrong_installation" } });
    }
    as(sessionAuth("bearer", MBX));
    expect(await renew({ places: [] })).toMatchObject({ status: 400 });
    const first = await renew();
    expect(await renew()).toMatchObject({ status: 409, body: { code: "extension_login_renew_waiting" } });
    as(WINDOW);
    await call("POST", `/api/auth/extension-login/${first.body.id}/deny`, {});
    as(sessionAuth("bearer", MBX));
    for (let i = 1; i < RENEWS_PER_HOUR; i++) {
      const next = await renew();
      expect(next.status).toBe(201);
      await next.collect();
      as(WINDOW);
      await call("POST", `/api/auth/extension-login/${next.body.id}/deny`, {});
      as(sessionAuth("bearer", MBX));
    }
    expect(await renew()).toMatchObject({ status: 429, body: { code: "extension_login_too_many" } });
    later(3_600_000);
    expect((await renew()).status).toBe(201);
  });
});
