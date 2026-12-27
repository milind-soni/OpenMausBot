import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json, readBody } from "../harness/http.ts";
import { mausbotMayReach, requiredScope, resolveRequestAuth, serviceAllowed } from "../request-auth.ts";
import { SessionRegistry } from "../sessions.ts";
import { dispatchRoutes } from "./pass.ts";
import { createSpeechApprovals } from "./speech-approvals.ts";
import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { MailMessage } from "../sign-in-mail.ts";
import type { RouteContext } from "./pass.ts";
import { createSpeechRegistration } from "./speech-registration.ts";

const email = "owner@example.invalid";
const session = { id: "session", email, userId: `email:${email}`, scopes: ["client"] as ["client"] };
const server = "https://desk.example.invalid";
const keys = generateKeyPairSync("ed25519");
const identity = { device: "mac", publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64") };

const mac = { ...identity, session: session.id };

function fixture(db: DatabaseSync, lookup?: SessionRegistry["record"], portalReady?: () => boolean, current = () => session.id, teamId?: string, personal = false, desktop = false) {
  const sendMail = vi.fn(async (_message: MailMessage) => {});
  const record = vi.fn((): typeof session | null => session);
  const allow = { admins: [email], members: [] as string[] };
  const origin = vi.fn(() => server);
  const { route, find, admitSpeech, portalEligible, ownerEligible } = createSpeechRegistration({
    personal, desktop, ...(teamId && { teamId }), ...(portalReady && { portalReady }), db: () => db, origin, record: lookup ?? record, allow: () => allow,
    smtp: { url: "smtps://sender%40example.invalid@smtp.example.invalid", transport: { sendMail } },
  });
  async function post(step: string, body: unknown, duringRead?: () => void, speechHost?: string) {
    const json = vi.fn();
    await route({ method: "POST", path: "/api/speech/devices/" + step, req: {}, res: {},
      auth: { kind: "session", ...(speechHost && { via: "bearer", speechDevice: "mac", speechHost }), session: { ...session, id: current() }, scopes: ["client"] }, json,
      readBody: async () => { duringRead?.(); return body; },
    } as unknown as RouteContext);
    const [, status, data] = json.mock.calls[0]!;
    return { status, data };
  }
  return { post, sendMail, record, allow, origin, route, find, admitSpeech, portalEligible, ownerEligible };
}

it("only returns the display match and persists one confirmed device", async () => {
  using db = new DatabaseSync(":memory:");
  const { post, sendMail, allow, find, record, origin } = fixture(db);
  const { data } = await post("begin", mac);
  expect(data).toEqual({ server, match: expect.stringMatching(/^\d{6}$/) });
  const message = sendMail.mock.calls[0]![0];
  expect(message.to).toBe(email);
  const body = { ...mac, match: data.match, proof: message.text.match(/\b\d{8}\b/)![0] };
  allow.admins.length = 0;
  expect((await post("finish", body)).status).toBe(403);
  allow.admins.push(email);
  const result = await post("finish", body);
  expect(result.data).toEqual({ registration: expect.any(String) });
  expect(db.prepare("SELECT registration FROM speech_devices").get()?.registration).toBe(result.data.registration);
  expect((await post("finish", body)).status).toBe(403);
  const approvals = createSpeechApprovals();
  const lookup = () => find(session.id, mac.device);
  const status = { session: session.id, device: mac.device, registration: result.data.registration };
  expect((await post("status", status)).data).toEqual({ active: true });
  expect((await post("status", { ...status, session: "other" })).status).toBe(403);
  expect((await post("status", { ...status, email })).status).toBe(400);
  expect(fixture(db).find(session.id, mac.device)?.id).toBe(result.data.registration);
  origin.mockReturnValue("https://another.example.invalid");
  expect((await post("status", status)).data).toEqual({ active: false });
  expect(lookup()).toBeUndefined();
  origin.mockReturnValue(server);
  expect(find("other", mac.device)).toBeUndefined();
  allow.admins.length = 0;
  expect(lookup()).toBeUndefined();
  allow.admins.push(email);
  const challenge = approvals.challenge("audience", new AbortController().signal, lookup);
  const grant = challenge.confirm(sign(null, challenge.payload, keys.privateKey));
  const live = approvals.admit(grant, "audience");
  expect(live?.()).toBe(true);
  record.mockReturnValue(null);
  expect(live?.()).toBe(false);
});

it("rejects extra fields, malformed keys and a session revoked while reading", async () => {
  using db = new DatabaseSync(":memory:");
  const { post, sendMail, record } = fixture(db);
  for (const extra of [{ email }, { server }, { account: "another" }, { publicKey: "bad" }, { publicKey: "A".repeat(59) + "=" }]) {
    expect((await post("begin", { ...mac, ...extra })).status).toBe(400);
  }
  expect((await post("begin", mac, () => record.mockReturnValue(null))).status).toBe(403);
  expect(sendMail).not.toHaveBeenCalled();
});

it.each(["email", "team", "portal", "team browser", "personal"])("lets a signed-in %s member approve a Mac over HTTP without extension access", async mode => {
  using db = new DatabaseSync(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "speech-http-"));
  const portal = mode === "portal";
  const personal = mode === "personal";
  const browser = personal || mode === "team browser";
  const team = mode === "team" || mode === "team browser" ? { id: "one", name: "Team", role: "member" as const } : undefined;
  const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), portalMembership: portal, ...(!personal && !team && !portal && { emailScopes: () => ["client" as const] }) });
  function issue() {
    if (portal) return sessions.issuePortal({ email, grant: "g".repeat(43), scopes: ["client"] });
    if (!team && !personal) return sessions.issue({ label: "Mac", email, userId: session.userId, scopes: ["client"] });
    const { code, credential } = sessions.openPairing({ browser, ...(team ? { scopes: ["client"], member: { email, role: team.role } } : { scopes: ["admin", "client"], owner: email }) });
    const paired = sessions.exchange({ browser, code: browser ? credential : code, label: "Mac", source: "local" });
    if (!paired.ok) throw new Error(paired.error);
    return paired;
  }
  const { token, session: issued } = issue();
  const mac = { ...identity, session: issued.id };
  const { route, sendMail, allow, admitSpeech, portalEligible, ownerEligible } = fixture(db, id => sessions.record(id), portal ? () => true : undefined, undefined, team?.id, personal);
  allow.admins.length = 0;
  allow.members.push(email);
  const listener = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    req.headers.host = new URL(server).host;
    req.headers["x-forwarded-proto"] = "https";
    const { auth, status } = resolveRequestAuth(req, { sessions, url, cookieName: "test", streamPath: "/events", loopbackTrust: "service" });
    if (!auth) return json(res, status, {});
    if (!await dispatchRoutes([route], { req, res, url, auth, method: req.method!, path: url.pathname, json, readBody })) json(res, 404, {});
  });
  try {
    await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    const cookie = { cookie: "test=" + token, origin: server };
    const credentials: Record<string, string> = browser ? cookie : { authorization: "Bearer " + token };
    const post = (step: string, body: unknown, headers = credentials) => fetch("http://127.0.0.1:" + address.port + "/api/speech/devices/" + step, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const audience = "a".repeat(64);
    for (const step of ["status", "begin", "finish", "challenge", "confirm"]) {
      const path = "/api/speech/devices/" + step;
      expect(mausbotMayReach("POST", path, {}, true)).toBe(false);
      expect(serviceAllowed("POST", path)).toBe(false);
      expect(requiredScope("POST", path)).toBe("admin");
    }
    expect((await post("begin", mac, { ...cookie, origin: "https://other.invalid" })).status).toBe(403);
    if (browser) expect((await post("begin", mac, { cookie: cookie.cookie })).status).toBe(403);
    expect(sendMail).not.toHaveBeenCalled();
    expect((await post("begin", identity)).status).toBe(400);
    expect((await post("begin", { ...mac, session: "previous" })).status).toBe(403);
    expect(sendMail).not.toHaveBeenCalled();
    const response = await post("begin", mac);
    expect(response.status).toBe(200);
    const { match } = await response.json() as { match: string };
    expect(sendMail.mock.calls[0]![0].to).toBe(email);
    const proof = sendMail.mock.calls[0]![0].text.match(/\b\d{8}\b/)![0];
    expect((await post("finish", { ...mac, session: "previous", match, proof })).status).toBe(403);
    const confirmed = await post("finish", { ...mac, match, proof });
    expect(confirmed.status).toBe(200);
    const { registration } = await confirmed.json() as { registration: string };
    expect(registration).toEqual(expect.any(String));
    const opening = { device: mac.device, audience, server };
    expect((await post("challenge", { ...opening, server: "https://other.invalid" })).status).toBe(403);
    const stream = await post("challenge", opening);
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    try {
      const { payload, id } = JSON.parse(new TextDecoder().decode((await reader.read()).value));
      const bytes = Buffer.from(payload, "base64");
      expect(JSON.parse(bytes.toString())).toEqual(["speech-v1", expect.any(String), registration, audience, "call", server]);
      const approval = { id, signature: sign(null, bytes, keys.privateKey).toString("base64") };
      const result = await post("confirm", approval);
      expect(result.status).toBe(200);
      const { grant } = await result.json() as { grant: string };
      expect((await post("confirm", approval)).status).toBe(403);
      expect(admitSpeech(grant, audience, undefined, "another")).toBeUndefined();
      const live = admitSpeech(grant, audience, undefined, issued.id);
      expect(live?.()).toBe(true);
      await reader.cancel();
      await vi.waitFor(() => expect(live?.()).toBe(false));
      expect(admitSpeech(grant, audience, undefined, issued.id)).toBeUndefined();
    } finally {
      await reader.cancel();
    }
    const nativeModule = (name: string) => import("../../electron/speech-" + name + ".mjs");
    const { createMacEnrollment } = await nativeModule("enrollment");
    const { approveSpeech } = await nativeModule("approval");
    const enroll = createMacEnrollment({
      dir, encryption: {
        available: async () => true, encrypt: (value: string) => Buffer.from(value),
        decrypt: (value: Buffer) => ({ result: value.toString() }),
      },
      prompt: async ({ match }: { match: string }) => {
        const text = sendMail.mock.calls.at(-1)![0].text;
        expect(text).toContain(match);
        return text.match(/\b\d{8}\b/)![0];
      },
    });
    const transport = (url: string, init: RequestInit) => {
      expect(new URL(url).origin).toBe(server);
      const path = new URL(url).pathname;
      if (path === "/api/auth/session") return Response.json({ kind: "session", email: issued.email, id: issued.id, ...(portal && { hosted: true, speechPortal: portalEligible(issued.id) }), ...(team && { cloudHome: true, team }), ...(personal && { cloudHome: true, owner: email, via: "cookie", scopes: issued.scopes, speechOwner: ownerEligible(issued.id) }) });
      return fetch("http://127.0.0.1:" + address.port + path, {
        ...init, headers: { ...init.headers, ...cookie },
      });
    };
    const controller = new AbortController();
    const call = { endpoint: server, audience, signal: controller.signal,
      current: () => !controller.signal.aborted, stop: () => controller.abort() };
    try {
      const first = await enroll(server, call, transport);
      const saved = await enroll(server, call, transport);
      expect(saved.device).toBe(first.device);
      expect(sendMail).toHaveBeenCalledTimes(2);
      const grant = await approveSpeech(saved, call, transport);
      const live = admitSpeech(grant, audience, undefined, issued.id);
      expect(live?.()).toBe(true);
      db.prepare("DELETE FROM speech_devices WHERE registration = ?").run(saved.registration);
      expect(live?.()).toBe(false);
      const renewed = await enroll(server, call, transport);
      expect(renewed.device).not.toBe(saved.device);
      expect(sendMail).toHaveBeenCalledTimes(3);
      if (personal) {
        expect(sessions.revoke(issued.id)).toBe(true);
        expect(ownerEligible(issued.id)).toBe(false);
        expect((await post("begin", mac)).status).toBe(401);
        expect(sendMail).toHaveBeenCalledTimes(3);
      }
      expect(live?.()).toBe(false);
    } finally {
      controller.abort();
    }
  } finally {
    listener.closeAllConnections();
    await new Promise<void>(resolve => listener.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

it("requires a live portal membership and binds approval to the verified workspace session", async () => {
  using db = new DatabaseSync(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "speech-portal-"));
  try {
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), portalMembership: true });
    const grant = "g".repeat(43);
    const ordinary = sessions.issue({ label: "ordinary", email, userId: `portal:${grant}`, scopes: ["client"] });
    const verified = sessions.issuePortal({ email, grant, scopes: ["client"] });
    let ready = true;
    const mac = { ...identity, session: verified.session.id };
    let id = ordinary.session.id;
    const { post, sendMail, find, allow, portalEligible } = fixture(db, key => sessions.record(key), () => ready, () => id);
    allow.admins.length = 0;
    expect((await post("begin", mac)).status).toBe(403);
    expect(portalEligible(id)).toBe(false);
    id = verified.session.id;
    expect(portalEligible(id)).toBe(true);
    ready = false;
    expect(portalEligible(id)).toBe(false);
    ready = true;
    expect((await fixture(db, key => sessions.record(key), undefined, () => id).post("begin", mac)).status).toBe(403);
    expect(sendMail).not.toHaveBeenCalled();
    const { data, status } = await post("begin", mac);
    expect(status).toBe(200);
    const message = sendMail.mock.calls[0]![0];
    expect(message.to).toBe(email);
    const body = { ...mac, match: data.match, proof: message.text.match(/\b\d{8}\b/)![0] };
    ready = false;
    expect((await post("finish", body)).status).toBe(403);
    ready = true;
    expect((await post("finish", body)).status).toBe(200);
    expect(find(id, mac.device)).toBeDefined();
    ready = false;
    expect(find(id, mac.device)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("binds a team Mac to the signed member, team and live session", async () => {
  using db = new DatabaseSync(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "speech-team-"));
  try {
    let now = Date.now();
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => now });
    const { code } = sessions.openPairing({ scopes: ["client"], member: { email, role: "member" } });
    const paired = sessions.exchange({ code, label: "Desktop", source: "local" });
    if (!paired.ok) throw new Error(paired.error);
    const id = paired.session.id;
    const mac = { ...identity, session: id };
    let current = sessions.issue({ label: "other", email, userId: session.userId, scopes: ["client"] }).session.id;
    const team = (name: string) => fixture(db, key => sessions.record(key), undefined, () => current, name);
    const { post, sendMail, find } = team("one");
    expect((await post("begin", mac)).status).toBe(403);
    expect(sendMail).not.toHaveBeenCalled();
    current = id;
    const { status, data } = await post("begin", mac);
    expect(status).toBe(200);
    const message = sendMail.mock.calls[0]![0];
    expect(message.to).toBe(email);
    const proof = message.text.match(/\b\d{8}\b/)![0];
    expect((await post("finish", { ...mac, match: data.match, proof })).status).toBe(200);
    expect(find(id, mac.device)).toBeDefined();
    expect(team("two").find(id, mac.device)).toBeUndefined();
    now += 60 * 60_000;
    expect(find(id, mac.device)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("never sends personal Mac approval to a device label, guest or ordinary account", async () => {
  using db = new DatabaseSync(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "speech-owner-"));
  try {
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
    let id = sessions.issue({ label: email, email, userId: session.userId, scopes: ["admin", "client"] }).session.id;
    const { post, sendMail, ownerEligible } = fixture(db, key => sessions.record(key), undefined, () => id, undefined, true);
    expect((await post("begin", mac)).status).toBe(403);
    for (const browser of [false, true]) {
      const pair = sessions.openPairing(browser ? { browser, owner: email, scopes: ["client"] } : { scopes: ["admin", "client"] });
      const result = sessions.exchange({ browser, code: browser ? pair.credential : pair.code, label: email, source: "local" });
      if (!result.ok) throw new Error(result.error);
      id = result.session.id;
      expect(ownerEligible(id)).toBe(false);
      expect((await post("begin", mac)).status).toBe(403);
    }
    expect(sendMail).not.toHaveBeenCalled();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("requires the same verified desktop on both steps and includes it in the approval email", async () => {
  using db = new DatabaseSync(":memory:");
  const { post, sendMail } = fixture(db, undefined, undefined, undefined, undefined, false, true);
  const host = "desktop:" + "ab".repeat(16);
  expect((await post("begin", mac)).status).toBe(403);
  expect(sendMail).not.toHaveBeenCalled();
  const { data } = await post("begin", mac, undefined, host);
  expect(data.server).toBe(host);
  const message = sendMail.mock.calls[0]![0];
  expect(message.text).toContain(host);
  expect(message.text).toContain(data.match);
  const body = { ...mac, match: data.match, proof: message.text.match(/\b\d{8}\b/)![0] };
  expect((await post("finish", body, undefined, "desktop:" + "cd".repeat(16))).status).toBe(403);
  expect((await post("finish", body, undefined, host)).status).toBe(200);
});
