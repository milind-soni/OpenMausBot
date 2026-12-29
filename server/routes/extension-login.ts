// Security: only Electron main confirms, allows and removes (`desktopMain`); the window or main lists and denies
// (`desktopViewer`); no session of any scope does any of it. Any program here can ask, so the boundary is the person typing
// the code MausBot shows: the desktop never shows it, and a request is allowed only after main confirmed the typed code
// (MAX_CODE_TRIES wrong ones deny it). Grants and the local session leave only in the collect answer, once, to the holder of
// the verifier. The pinned extension origin filters out web pages; it proves nothing about the caller.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import {
  EXTENSION_LOGIN_PATH, EXTENSION_LOGIN_RENEW_PATH, MAUSBOT_LABEL,
  type ExtensionGrant, type ExtensionGrantFailure, type ExtensionLoginErrorCode, type ExtensionLoginWire, type ExtensionRenewMessage,
} from "../../shared/extension-login.ts";
import { INSTALLATION_PATTERN } from "../../shared/session-end.ts";
import { json, readBody } from "../harness/http.ts";
import { isLoopbackHost, isProxied, requestSource } from "../request-auth.ts";
import { normalizePairingCode, PAIRING_CODE_ALPHABET, type PublicSession, type SessionRegistry } from "../sessions.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const EXTENSION_LOGIN_TTL_MS = 10 * 60_000;
/** An allowed request whose session nobody collected is revoked unused after this. */
export const UNCOLLECTED_MS = 2 * 60_000;
/** An expired request still answers `expired` to the right verifier for this long, instead of `gone`. */
export const EXPIRED_KEPT_MS = 2 * 60_000;
export const MAX_WAITING = 5;
export const MAX_WAITING_PER_SOURCE = 2;
export const MAX_GRANTS = 64;
export const RENEWS_PER_HOUR = 30;
/** Wrong codes typed on the desktop card before the request is denied. */
export const MAX_CODE_TRIES = 3;
const HOUR_MS = 3_600_000;
const COLLECT = /^\/api\/auth\/extension-login\/([\w-]{24})\/collect$/;
const ANSWER = /^\/api\/auth\/extension-login\/([\w-]{24})\/(allow|deny|confirm)$/;
const REMOVE_PATH = `${EXTENSION_LOGIN_PATH}/remove`;

interface ExtensionLoginRequest extends ExtensionLoginWire {
  code: string;
  verifierHash: Buffer;
  source: string;
  state: "waiting" | "allowed" | "denied" | "failed";
  token?: string;
  session?: PublicSession;
  grants?: ExtensionGrant[];
  failed?: ExtensionGrantFailure[];
  computerId?: string | null;
  error?: string;
  answeredAt?: number;
  /** Main checked the code the person typed on the card: only then may it allow. */
  confirmed?: true;
  wrongCodes?: number;
  /** Past `expiresAt` and already off the desktop's list; kept only to answer `expired`. */
  lapsed?: true;
}

export interface ExtensionLoginDeps {
  sessions: Pick<SessionRegistry, "openPairing" | "exchange" | "revoke" | "revokeInstallation">;
  /** `chrome-extension://<id>` origins MausBot calls from. */
  extensionOrigins(): ReadonlySet<string>;
  hosted: boolean;
  desktopManaged: boolean;
  /** Where a program on this machine may be a bot's shell rather than a person. */
  serviceLoopback(): boolean;
  /** Electron main's private port, when it is attached. */
  main(): { postMessage(message: ExtensionRenewMessage): void } | null;
  environment(): unknown;
  /** The waiting list changed: the desktop window reloads it. */
  changed(): void;
  now?(): number;
}

const base64url43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const installation = z.string().regex(INSTALLATION_PATTERN);
const placeKey = z.string().min(3).max(200).regex(/^[\w.@-]+:[\w-]+$/);
const startBody = z.object({
  pkceChallenge: base64url43, pkceMethod: z.literal("S256"), grantChallenge: base64url43, installation,
  deviceName: z.string().min(1).max(200), extensionVersion: z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/),
}).strict();
const renewBody = z.object({
  installation, places: z.array(placeKey).min(1).max(32), pkceChallenge: base64url43, pkceMethod: z.literal("S256"), grantChallenge: base64url43,
}).strict();
const collectBody = z.object({ verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/) }).strict();
const confirmBody = z.object({ code: z.string().min(1).max(32) }).strict();
const removeBody = z.object({ installation }).strict();
const expiry = z.number().int().positive();
const grant = z.object({
  placeKey, kind: z.enum(["computer", "cloud", "team", "workspace", "server"]), name: z.string().min(1).max(200),
  color: z.string().max(32).optional(), origin: z.string().url().max(2048), environmentId: z.string().min(1).max(128),
  accountId: z.string().min(1).max(128).optional(), role: z.enum(["owner", "admin", "member"]), reach: z.enum(["direct", "desktop"]),
  exchange: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("pair"), code: z.string().min(1).max(256), expiresAt: expiry }).strict(),
    z.object({ kind: z.literal("workspace"), code: z.string().min(1).max(256), expiresAt: expiry }).strict(),
    z.object({ kind: z.literal("email"), email: z.string().email().max(254) }).strict(),
    z.object({ kind: z.literal("on-open") }).strict(),
  ]),
}).strict();
const failure = z.object({
  placeKey, name: z.string().min(1).max(200),
  reason: z.enum(["offline", "asleep", "needs-update", "not-allowed", "rate-limited", "needs-app", "error"]),
}).strict();
const allowBody = z.object({
  grants: z.array(grant).max(MAX_GRANTS), failed: z.array(failure).max(MAX_GRANTS), computerId: z.string().min(1).max(128).nullable().optional(),
}).strict();

const digest = (value: string) => createHash("sha256").update(value).digest();
const cleanName = (value: string) => value.replace(/[\p{Cc}؜‎‏‪-‮⁦-⁩]/gu, "").trim().slice(0, 80) || "Chrome";
const isJson = (req: IncomingMessage) => /^application\/json\b/i.test(String(req.headers["content-type"] ?? ""));
const header = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
const refuse = (res: ServerResponse, status: number, code: ExtensionLoginErrorCode, error: string) => void json(res, status, { code, error });

function matchingCode(): string {
  const symbols = Array.from({ length: 8 }, () => PAIRING_CODE_ALPHABET[randomInt(PAIRING_CODE_ALPHABET.length)]);
  return `${symbols.slice(0, 4).join("")}-${symbols.slice(4).join("")}`;
}

/** Never the matching code: the person types the one MausBot shows. */
const wire = (request: ExtensionLoginRequest): ExtensionLoginWire => ({
  id: request.id, deviceName: request.deviceName, extensionVersion: request.extensionVersion,
  installation: request.installation, renew: request.renew, ...(request.places ? { places: [...request.places] } : {}),
  grantChallenge: request.grantChallenge, createdAt: request.createdAt, expiresAt: request.expiresAt,
});

export function createExtensionLogin(deps: ExtensionLoginDeps) {
  const now = deps.now ?? Date.now;
  const requests = new Map<string, ExtensionLoginRequest>();
  const renewals = new Map<string, number[]>();

  const prune = (): boolean => {
    let changed = false;
    for (const [id, request] of requests) {
      const uncollected = request.state === "allowed" && now() - (request.answeredAt ?? 0) > UNCOLLECTED_MS;
      if (uncollected && request.session) deps.sessions.revoke(request.session.id);
      if (request.state === "waiting" && !request.lapsed && now() >= request.expiresAt) {
        request.lapsed = true;
        changed = true;
      }
      if (uncollected || (request.state !== "allowed" && now() >= request.expiresAt + EXPIRED_KEPT_MS)) requests.delete(id);
    }
    return changed;
  };
  const waiting = () => {
    if (prune()) deps.changed();
    return [...requests.values()].filter((request) => request.state === "waiting" && now() < request.expiresAt).sort((a, b) => a.createdAt - b.createdAt);
  };

  /** Why a start may not be made from here, checked in the contract's order, else null. */
  function startRefusal(req: IncomingMessage): [number, ExtensionLoginErrorCode, string] | null {
    if (!isJson(req)) return [415, "extension_login_bad_request", "send the sign-in request as JSON (content-type: application/json)"];
    const origin = header(req.headers.origin)?.toLowerCase();
    if (!origin || !deps.extensionOrigins().has(origin)) return [403, "extension_login_not_extension", "only MausBot, the Chrome extension, signs in here"];
    if (deps.hosted) return [403, "extension_login_hosted", "Sign in through the workspace portal."];
    if (!deps.desktopManaged) return [403, "extension_login_not_desktop", "MausBot signs in through the OpenMausBot desktop app; this server is not run by it"];
    if (deps.serviceLoopback()) return [403, "extension_login_service_loopback", "on this shared server a program here may not ask to sign in"];
    if (isProxied(req) || !isLoopbackHost(header(req.headers.host))) return [403, "extension_login_remote", "MausBot signs in only from the Chrome on this computer"];
    return null;
  }

  async function start(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const refusal = startRefusal(req);
    if (refusal) return refuse(res, ...refusal);
    const parsed = startBody.safeParse(await readBody(req, 4_096).catch(() => null));
    if (!parsed.success) return refuse(res, 400, "extension_login_bad_request", "send pkceChallenge, pkceMethod S256, grantChallenge, installation, deviceName and extensionVersion");
    const body = parsed.data;
    let cancelled = false;
    for (const request of waiting()) {
      if (request.installation === body.installation && !request.renew) { requests.delete(request.id); cancelled = true; }
    }
    const source = requestSource(req);
    const pending = waiting();
    if (pending.length >= MAX_WAITING || pending.filter((request) => request.source === source).length >= MAX_WAITING_PER_SOURCE) {
      if (cancelled) deps.changed();
      return refuse(res, 429, "extension_login_too_many", "too many sign-ins are waiting: allow or deny them in OpenMausBot, or wait ten minutes");
    }
    const request = open(body, source, false);
    json(res, 201, { id: request.id, code: request.code, expiresAt: request.expiresAt, intervalMs: 1_000 });
  }

  function open(body: { pkceChallenge: string; grantChallenge: string; installation: string; deviceName?: string; extensionVersion?: string; places?: string[] }, source: string, renew: boolean): ExtensionLoginRequest {
    const at = now();
    const request: ExtensionLoginRequest = {
      id: randomBytes(18).toString("base64url"), code: matchingCode(),
      deviceName: cleanName(body.deviceName ?? ""), extensionVersion: body.extensionVersion ?? "", installation: body.installation,
      renew, ...(body.places ? { places: [...body.places] } : {}), grantChallenge: body.grantChallenge,
      createdAt: at, expiresAt: at + EXTENSION_LOGIN_TTL_MS, verifierHash: Buffer.from(body.pkceChallenge, "base64url"), source, state: "waiting",
    };
    requests.set(request.id, request);
    deps.changed();
    return request;
  }

  async function collect(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    if (!isJson(req)) return refuse(res, 415, "extension_login_bad_request", "send the collect as JSON (content-type: application/json)");
    const parsed = collectBody.safeParse(await readBody(req, 1_024).catch(() => null));
    if (prune()) deps.changed();
    const request = requests.get(id);
    const presented = parsed.success ? digest(parsed.data.verifier) : null;
    if (!request || !presented || presented.length !== request.verifierHash.length || !timingSafeEqual(presented, request.verifierHash)) {
      return void json(res, 404, { state: "gone", code: "extension_login_gone", error: "no such sign-in request: it ended, or was never made here" });
    }
    if (request.state === "waiting" && now() < request.expiresAt) return void json(res, 202, { state: "waiting", expiresAt: request.expiresAt });
    requests.delete(id);
    if (request.state === "waiting") return void json(res, 410, { state: "expired", code: "extension_login_expired", error: "the sign-in request expired before anyone allowed it" });
    if (request.state === "allowed") {
      return void json(res, 200, {
        state: "allowed",
        ...(request.token && request.session ? { localSession: { token: request.token, session: request.session, environment: deps.environment() } } : {}),
        computerId: request.computerId ?? null, grants: request.grants ?? [], failed: request.failed ?? [],
      });
    }
    if (request.state === "denied") return void json(res, 403, { state: "denied", code: "extension_login_denied", error: "the sign-in was denied in OpenMausBot" });
    json(res, 403, { state: "failed", code: "extension_login_failed", error: request.error ?? "the sign-in could not be completed" });
  }

  /** Before the auth gate: start and collect, which carry no session. Anything else under the path passes through. */
  async function before(req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<boolean> {
    if (method !== "POST") return false;
    if (path === EXTENSION_LOGIN_PATH) {
      await start(req, res);
      return true;
    }
    const collected = COLLECT.exec(path);
    if (!collected) return false;
    await collect(req, res, collected[1]!);
    return true;
  }

  function allow(request: ExtensionLoginRequest, { grants, failed, computerId }: { grants: ExtensionGrant[]; failed: ExtensionGrantFailure[]; computerId?: string | null }): void {
    Object.assign(request, { grants, failed, computerId: computerId ?? null });
    if (request.renew) return void Object.assign(request, { state: "allowed", answeredAt: now() });
    let opened: ReturnType<typeof deps.sessions.openPairing>;
    try {
      // The role recorded is This computer's owner's (who MausBot acts for); the gate lets it reach only a chat device's
      // routes and its own (request-auth.ts mausbotMayReach). The typed code is a fresh sign-in, so it lifts a removal.
      opened = deps.sessions.openPairing({ scopes: ["admin", "client"], label: MAUSBOT_LABEL, installation: request.installation, restore: true });
    } catch (error) {
      return void Object.assign(request, { state: "failed", error: error instanceof Error ? error.message : String(error) });
    }
    const exchanged = deps.sessions.exchange({ code: opened.credential, label: MAUSBOT_LABEL, source: request.source, installation: request.installation });
    if (!exchanged.ok) return void Object.assign(request, { state: "failed", error: exchanged.error });
    Object.assign(request, { state: "allowed", token: exchanged.token, session: exchanged.session, answeredAt: now() });
  }

  function renew(res: ServerResponse, session: PublicSession & { installation?: string }, body: unknown, source: string): void {
    const parsed = renewBody.safeParse(body);
    if (!parsed.success) return refuse(res, 400, "extension_login_bad_request", "send installation, places (1 to 32 place keys), pkceChallenge, pkceMethod S256 and grantChallenge");
    if (!session.installation || session.installation !== parsed.data.installation) {
      return refuse(res, 403, "extension_login_wrong_installation", "this session belongs to another copy of MausBot");
    }
    if (!deps.desktopManaged) return refuse(res, 403, "extension_login_not_desktop", "MausBot renews through the OpenMausBot desktop app; this server is not run by it");
    const main = deps.main();
    if (!main) return refuse(res, 503, "extension_login_desktop_away", "the OpenMausBot desktop app is not running");
    if (waiting().some((request) => request.renew && request.installation === parsed.data.installation)) {
      return refuse(res, 409, "extension_login_renew_waiting", "a renewal for this copy of MausBot is already waiting");
    }
    const recent = (renewals.get(parsed.data.installation) ?? []).filter((at) => now() - at < HOUR_MS);
    if (recent.length >= RENEWS_PER_HOUR) return refuse(res, 429, "extension_login_too_many", "too many renewals in the last hour: try again later");
    renewals.set(parsed.data.installation, [...recent, now()]);
    const request = open(parsed.data, source, true);
    main.postMessage({ type: "openmausbot:extension-renew", id: request.id, installation: request.installation, places: [...parsed.data.places], grantChallenge: request.grantChallenge });
    json(res, 201, { id: request.id, code: request.code, expiresAt: request.expiresAt, intervalMs: 1_000 });
  }

  /** Main checks the code the person typed on the card before it gathers anything; wrong too often denies the request. */
  function confirm(res: ServerResponse, request: ExtensionLoginRequest, body: unknown): void {
    const parsed = confirmBody.safeParse(body);
    if (request.renew || !parsed.success) return refuse(res, 400, "extension_login_bad_request", "send the code MausBot shows");
    const typed = Buffer.from(normalizePairingCode(parsed.data.code)), expected = Buffer.from(normalizePairingCode(request.code));
    if (typed.length === expected.length && timingSafeEqual(typed, expected)) {
      request.confirmed = true;
      return void json(res, 200, { ok: true });
    }
    request.wrongCodes = (request.wrongCodes ?? 0) + 1;
    const left = MAX_CODE_TRIES - request.wrongCodes;
    if (left <= 0) {
      Object.assign(request, { state: "denied", answeredAt: now() });
      deps.changed();
    }
    json(res, 403, { code: "extension_login_wrong_code", error: "that isn't the code MausBot shows", left: Math.max(0, left) });
  }

  const routes: RouteHandler = async ({ req, res, path, method, auth }) => {
    if (path === EXTENSION_LOGIN_RENEW_PATH) {
      if (method !== "POST") return PASS;
      if (auth.kind !== "session" || auth.via !== "bearer") return refuse(res, 403, "extension_login_wrong_installation", "renew with this copy of MausBot's own session");
      if (!isJson(req)) return refuse(res, 415, "extension_login_bad_request", "send the renewal as JSON (content-type: application/json)");
      return renew(res, auth.session, await readBody(req, 4_096).catch(() => null), requestSource(req));
    }
    const mainAsks = auth.kind === "loopback" && auth.desktopMain === true;
    if (path === REMOVE_PATH) {
      if (method !== "POST") return PASS;
      if (!mainAsks) return refuse(res, 403, "extension_login_desktop_only", "only the OpenMausBot desktop app removes MausBot here");
      const parsed = removeBody.safeParse(await readBody(req, 1_024).catch(() => null));
      if (!parsed.success) return refuse(res, 400, "extension_login_bad_request", "send the installation to remove");
      return void json(res, 200, { ok: true, ended: deps.sessions.revokeInstallation(parsed.data.installation) });
    }
    const answer = ANSWER.exec(path);
    if (path !== EXTENSION_LOGIN_PATH && !answer) return PASS;
    const viewer = auth.kind === "loopback" && auth.desktopViewer === true;
    if (!answer) {
      if (method !== "GET") return PASS;
      if (!viewer) return refuse(res, 403, "extension_login_desktop_only", "only the OpenMausBot desktop app sees MausBot sign-ins");
      return void json(res, 200, { requests: waiting().map(wire) });
    }
    if (method !== "POST") return PASS;
    const allowing = answer[2] === "allow";
    if (answer[2] === "deny" ? !viewer : !mainAsks) {
      return refuse(res, 403, "extension_login_desktop_only", "only the OpenMausBot desktop app allows or denies MausBot");
    }
    const request = waiting().find((candidate) => candidate.id === answer[1]);
    if (!request) return refuse(res, 404, "extension_login_gone", "that sign-in request ended");
    if (answer[2] === "confirm") return confirm(res, request, await readBody(req, 1_024).catch(() => null));
    if (allowing && !request.renew && !request.confirmed) return refuse(res, 403, "extension_login_unconfirmed", "type the code MausBot shows first");
    if (allowing) {
      if (!isJson(req)) return refuse(res, 415, "extension_login_bad_request", "send the grants as JSON (content-type: application/json)");
      const parsed = allowBody.safeParse(await readBody(req, 65_536).catch(() => null));
      if (!parsed.success) return refuse(res, 400, "extension_login_bad_request", `send grants and failed, at most ${MAX_GRANTS} of each`);
      // Security: a request denied, replaced or expired while the body was read never opens a session.
      if (requests.get(request.id) !== request || request.state !== "waiting" || now() >= request.expiresAt) return refuse(res, 404, "extension_login_gone", "that sign-in request ended");
      allow(request, { ...parsed.data, grants: parsed.data.grants as ExtensionGrant[] });
    } else {
      Object.assign(request, { state: "denied", answeredAt: now() });
    }
    deps.changed();
    if (request.state === "failed") return refuse(res, 403, "extension_login_failed", request.error ?? "the sign-in could not be completed");
    json(res, 200, { ok: true, state: request.state });
  };

  return { before, routes, waiting: () => waiting().map(wire) };
}
