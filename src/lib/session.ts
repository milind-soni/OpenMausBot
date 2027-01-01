import { productName } from "./brand";
import type { ServerInstall } from "../../packages/phone-protocol/src/environment";
import { randomUuid } from "./random-uuid";
import { t } from "./i18n";
import { serverErrorText } from "./server-error";
import { forgetSharedSession } from "./session-reuse";
import { serverFetch } from "./relay-server";

export interface EnvironmentDescriptor {
  environmentId: string;
  label: string;
  /** Left out for a visitor not signed in, as is an unnamed server's label (""). */
  platform?: string;
  version: string;
  capabilities: { remoteSessions: true; selfUpdate: "desktop-managed" | "operator"; install?: ServerInstall; terminalStart?: true; emailSignIn?: boolean; sharedComputers?: true; cloudHome?: true; cloudTeam?: true };
}

/** A Team Cloud's session: the team and this person's role in it (owner, admin or member). */
export interface TeamSession { id: string; name: string; role: string }

export type SessionState =
  | { kind: "loopback"; trust?: "service"; speaker?: string; environmentId?: string }
  | { kind: "session"; id: string; label: string; person?: string; email?: string; owner?: string; environmentId?: string; scopes: string[]; expiresAt: number; cloudGuest?: true; openedThreads?: string[]; reactor?: string; speaker?: string; team?: TeamSession; teamSignIn?: string }
  | { kind: "unauthenticated"; error: string; errorKey?: string }
  | { kind: "unreachable"; error: string };

type SessionProfile = { name?: string; email?: string; avatarUrl?: string };

/** The sidebar's "you". The configured profile is the owner's: an admin (the owner on a My Cloud) keeps it, and a Team
 * Cloud already sends each person their own. Anyone else sees their own email, never the owner's name or picture. */
export function profileForSession(profile: SessionProfile | undefined, sessionState: SessionState | null): SessionProfile | undefined {
  if (!sessionState) return undefined;
  if (sessionState.kind !== "session") return sessionState.kind === "loopback" ? profile : undefined;
  if (sessionState.team || sessionState.scopes.includes("admin")) return profile;
  const email = sessionState.email;
  if (!email?.trim()) return undefined;
  return profile?.email?.trim().toLowerCase() === email.trim().toLowerCase() ? profile : { email };
}

const TEAM_SIGN_IN_KEY = "omb.team-sign-in";
/** A team session's page on MausBot Cloud, kept by this browser for this server, so the page its session ended on can offer
 * the way back. Nothing that signs anyone in: an address the signed-in session was told. */
export function rememberTeamSignIn(url: string | undefined): void {
  try { if (url) globalThis.localStorage?.setItem(TEAM_SIGN_IN_KEY, url); } catch {}
}
export function rememberedTeamSignIn(): string | null {
  try { return globalThis.localStorage?.getItem(TEAM_SIGN_IN_KEY) ?? null; } catch { return null; }
}

export async function readSessionState(fetchImpl: typeof serverFetch = serverFetch): Promise<SessionState> {
  let res: Response;
  try {
    res = await fetchImpl("/api/auth/session", { credentials: "same-origin" });
  } catch (error) {
    return { kind: "unreachable", error: error instanceof Error ? error.message : String(error) };
  }
  const body: unknown = await res.json().catch(() => ({}));
  const record = Object(body) as Record<string, unknown>;
  if (res.status === 401 || res.status === 403) {
    const fallback = typeof record.error === "string" ? record.error : `${res.status}`;
    const errorKey = typeof record.errorKey === "string" && record.errorKey.startsWith("serverError.") ? record.errorKey : undefined;
    return { kind: "unauthenticated", error: serverErrorText(body, fallback), ...(errorKey ? { errorKey } : {}) };
  }
  if (!res.ok) return { kind: "unreachable", error: `${res.status} ${res.statusText}` };
  const server = typeof record.environmentId === "string" ? { environmentId: record.environmentId } : {};
  if (record.kind === "session" && typeof record.id === "string") {
    return {
      kind: "session",
      id: record.id,
      label: typeof record.label === "string" ? record.label : "",
      ...server,
      ...(typeof record.person === "string" ? { person: record.person } : {}),
      ...(typeof record.email === "string" ? { email: record.email } : {}),
      ...(typeof record.owner === "string" ? { owner: record.owner } : {}),
      scopes: Array.isArray(record.scopes) ? record.scopes.filter((s): s is string => typeof s === "string") : [],
      expiresAt: typeof record.expiresAt === "number" ? record.expiresAt : 0,
      ...(typeof record.reactor === "string" ? { reactor: record.reactor } : {}),
      ...(typeof record.speaker === "string" ? { speaker: record.speaker } : {}),
      ...(typeof record.teamSignIn === "string" ? { teamSignIn: record.teamSignIn } : {}),
      ...(teamSessionOf(record.team) ? { team: teamSessionOf(record.team)!, openedThreads: Array.isArray(record.openedThreads) ? record.openedThreads.filter((id): id is string => typeof id === "string") : [] } : {}),
      ...(record.cloudGuest === true ? {
        cloudGuest: true as const,
        openedThreads: Array.isArray(record.openedThreads) ? record.openedThreads.filter((id): id is string => typeof id === "string") : [],
      } : {}),
    };
  }
  return record.trust === "service" ? { kind: "loopback", trust: "service" } : { kind: "loopback", ...server, ...(typeof record.speaker === "string" ? { speaker: record.speaker } : {}) };
}

function teamSessionOf(value: unknown): TeamSession | null {
  const team = Object(value) as { id?: unknown; name?: unknown; role?: unknown };
  return typeof team.id === "string" && typeof team.name === "string" && typeof team.role === "string" ? { id: team.id, name: team.name, role: team.role } : null;
}

export const SERVICE_TRUST_REASON = "This server does not treat this computer as its owner. Sign in or pair this browser to continue.";

export function isConnected(state: SessionState | null): boolean {
  return state?.kind === "session" || (state?.kind === "loopback" && state.trust !== "service");
}

export function isOwnerOrAdmin(state: SessionState | null): boolean {
  if (!state) return false;
  return state.kind === "loopback" ? state.trust !== "service" : state.kind === "session" && state.scopes.includes("admin");
}

export function takePairingCodeFromLocation(): string | null {
  const m = /[#&]code=([^&]+)/.exec(location.hash);
  if (!m) return null;
  history.replaceState(history.state ?? null, "", location.pathname + location.search);
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

/** A single-use sign-in credential: taken off the address bar and out of history before anything renders, never shown. */
export function takeBrowserSignInFromLocation(): string | null {
  if (!/[#&]signin=/.test(location.hash)) return null;
  const m = /[#&]signin=(omb_pair_[A-Za-z0-9_-]{43})(?:&|$)/.exec(location.hash);
  history.replaceState(history.state ?? null, "", location.pathname + location.search);
  return m ? m[1] : null;
}

export const BROWSER_SIGN_IN_FAILED = "This sign-in link has expired or was already used. On My Cloud, choose “Use in your browser” again.";

/** Never trusted on its own; the one-time code still goes to the address itself. */
export function takeInvitedEmailFromLocation(): string | null {
  const params = new URLSearchParams(location.search);
  const email = params.get("email")?.trim().toLowerCase() ?? "";
  if (!email) return null;
  params.delete("email");
  const search = params.toString();
  history.replaceState(history.state ?? null, "", location.pathname + (search ? `?${search}` : "") + location.hash);
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : null;
}

type DeviceBrowser = "edge" | "opera" | "chrome" | "firefox" | "safari" | "browser";
type DeviceOs = "iphone" | "ipad" | "android" | "mac" | "windows" | "linux";

function deviceFromUserAgent(userAgent: string): { browser: DeviceBrowser; os?: DeviceOs } {
  const browser: DeviceBrowser = /Edg(?:A|iOS)?\//.test(userAgent) ? "edge"
    : /OPR\//.test(userAgent) ? "opera"
    : /Chrome\//.test(userAgent) ? "chrome"
    : /Firefox\//.test(userAgent) ? "firefox"
    : /Safari\//.test(userAgent) ? "safari"
    : "browser";
  const os: DeviceOs | undefined = /iPhone/.test(userAgent) ? "iphone"
    : /iPad/.test(userAgent) ? "ipad"
    : /Android/.test(userAgent) ? "android"
    : /Mac OS X/.test(userAgent) ? "mac"
    : /Windows/.test(userAgent) ? "windows"
    : /Linux/.test(userAgent) ? "linux"
    : undefined;
  return os ? { browser, os } : { browser };
}

/** The desktop app's window is Chromium too, so its user agent alone would name it Chrome. */
export function defaultDeviceLabel(userAgent: string = navigator.userAgent, desktopApp = typeof window !== "undefined" && Boolean(window.ogb?.workspaces)): string {
  const { browser, os } = deviceFromUserAgent(userAgent);
  const browserName = desktopApp ? productName() : t(`pair.deviceBrowser.${browser}`);
  if (!os) return browserName;
  return t("pair.deviceOnOs", { browser: browserName, os: t(`pair.deviceOs.${os}`) });
}

/** A retry with the same id returns the same session, and nobody who merely shares this address can guess it. */
export function newAttemptId(): string {
  return randomUuid();
}

function refusalText(body: unknown, res: Response, wordless = `${res.status} ${res.statusText}`): string {
  const error = Reflect.get(Object(body), "error");
  return serverErrorText(body, typeof error === "string" ? error : wordless);
}

export async function pairWithCode(
  input: { code: string; label: string; attemptId?: string; browser?: boolean },
  fetchImpl: typeof serverFetch = serverFetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  let res: Response;
  try {
    res = await fetchImpl("/api/auth/pair", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: input.code, label: input.label, cookie: true, attemptId: input.attemptId ?? newAttemptId(), ...(input.browser ? { browser: true } : {}) }),
    });
  } catch (error) {
    return { ok: false, error: t("pair.unreachable", { error: error instanceof Error ? error.message : String(error) }) };
  } finally {
    forgetSharedSession();
  }
  const body: unknown = await res.json().catch(() => ({}));
  if (res.ok) return { ok: true };
  return { ok: false, error: refusalText(body, res) };
}

export async function previewBrowserSignIn(credential: string, fetchImpl: typeof serverFetch = serverFetch): Promise<{ owner: string; team?: string } | null> {
  try {
    const res = await fetchImpl("/api/auth/pair", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: credential, browser: true, preview: true }),
    });
    const body = Object(await res.json().catch(() => ({})));
    const owner: unknown = Reflect.get(body, "owner"), team: unknown = Reflect.get(body, "team");
    return res.ok && typeof owner === "string" && owner ? { owner, ...(typeof team === "string" && team.trim() ? { team: team.trim() } : {}) } : null;
  } catch {
    return null;
  }
}

export function signInWithBrowserGrant(credential: string, attemptId: string, fetchImpl: typeof serverFetch = serverFetch): Promise<{ ok: true } | { ok: false; error: string }> {
  return pairWithCode({ code: credential, label: defaultDeviceLabel(), attemptId, browser: true }, fetchImpl);
}

export function cloudOwnerOf(session: unknown): string | null {
  const record = Object(session) as { cloudHome?: unknown; owner?: unknown };
  return record.cloudHome === true && typeof record.owner === "string" && record.owner ? record.owner : null;
}

/** `limited`: the server asked to wait (429). A code emailed earlier may still work; after a 409 none does. */
type EmailSignInResult = { ok: true } | { ok: false; error: string; limited?: true };

async function postAuth(path: string, body: Record<string, unknown>, fetchImpl: typeof serverFetch): Promise<EmailSignInResult> {
  let res: Response;
  try {
    res = await fetchImpl(path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch (error) {
    return { ok: false, error: t("pair.unreachable", { error: error instanceof Error ? error.message : String(error) }) };
  } finally {
    forgetSharedSession();
  }
  const parsed: unknown = await res.json().catch(() => ({}));
  if (res.ok) return { ok: true };
  // A proxy with its own error pages drops the server's sentence.
  const wordless = res.status === 409 ? t("pair.noCodeSent") : undefined;
  return { ok: false, error: refusalText(parsed, res, wordless), ...(res.status === 429 ? { limited: true as const } : {}) };
}

export function startEmailSignIn(email: string, fetchImpl: typeof serverFetch = serverFetch): Promise<EmailSignInResult> {
  return postAuth("/api/auth/email/start", { email }, fetchImpl);
}

export function verifyEmailSignIn(input: { email: string; code: string; label: string }, fetchImpl: typeof serverFetch = serverFetch): Promise<EmailSignInResult> {
  return postAuth("/api/auth/email/verify", { email: input.email, code: input.code, label: input.label }, fetchImpl);
}

const QUIET_PAIR_AUTH_ERRORS = new Set([
  "serverError.auth.proxyPair",
  "serverError.auth.loopbackPair",
  "serverError.auth.crossOrigin",
  "serverError.auth.browserNotSignedIn",
]);

export function reasonWorthShowing(reason: string | undefined, errorKey?: string): string | null {
  if (!reason) return null;
  if (errorKey && QUIET_PAIR_AUTH_ERRORS.has(errorKey)) return null;
  if (/through a proxy|loopback host required|cross-origin request|passata da un proxy|host loopback|richiesta cross-origin|^40[13]$/i.test(reason)) return null;
  return reason;
}
