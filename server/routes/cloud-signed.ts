// The Admin's signed requests to a Cloud home. They run before the session gate: the signature is the credential. Never
// log their headers, bodies or codes. A bad pairing signature counts against the pairing lockout; a health or power read
// opens nothing, so each route has its own nonces and never locks the Admin out of pairing. The power routes are the sleep
// handshake of a plan that sleeps (server/cloud-power.ts); the Admin calls them for no other plan.
import { CLOUD_TIER } from "../host/cloud-plan-tier.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { BoxReport } from "../bot-box/box.ts";
import { boxSummary } from "../cloud-health.ts";
import { CLOUD_DIAGNOSE_PATH, type CloudDiagnose } from "../cloud-diagnose.ts";
import { parseMoveWindow } from "../perf/move-damage.ts";
import type { CloudClockGate, CloudClockReport } from "../cloud-clock.ts";
import { CLOUD_HEALTH_PATH, CLOUD_PAIRING_PATH, createCloudPairing, createCloudRequestVerifier, readSignedBody } from "../cloud-home.ts";
import { teamMemberEmail, type CloudTeam } from "../cloud-team.ts";
import { CLOUD_TEAM_ADMIN_PATH, type TeamAdminSummary } from "../cloud-team-admin.ts";
import { CLOUD_TEAM_POLICY_CHANGED_PATH } from "../cloud-team-policy.ts";
import type { CloudHealth } from "../cloud-health.ts";
import { CLOUD_IDLE_ACTIVITY_MS, CLOUD_POWER_PATH, CLOUD_POWER_SLEEP_PATH, type CloudPower } from "../cloud-power.ts";
import { json } from "../harness/http.ts";
import { requestSource } from "../request-auth.ts";
import type { SessionRegistry } from "../sessions.ts";
import { isInstallation } from "../../shared/session-end.ts";

export interface CloudSignedRequest { req: IncomingMessage; res: ServerResponse; url: URL; path: string; method: string }

/** The bot box's self-report (server/bot-box): `{ box: "bwrap" | "off" | …, checks: "n/n" }`, read like health. */
export const CLOUD_BOX_PATH = "/api/cloud/box";

/** A Team Cloud's member left (removed, or they left): `{ email }`, signed with the body like the sleep request. What was
 * theirs alone is deleted here (host/team-member-left.ts). */
export const CLOUD_TEAM_MEMBER_LEFT_PATH = "/api/cloud/team/member-left";

/** The Admin's word on the plan, signed with the body like the sleep request: `{"v":1,"cancelled":true|false}`, `{"v":1,"tier":"starter"}`,
 * `{"v":1,"limits":{…}}` (docs/cloud-turn-cap.md), `{"v":1,"name":"Studio"}` (host/cloud-name.ts), or any of them together. While it is cancelled the home's routines wait (host/routine-holds-host.ts); the tier is kept by host/cloud-plan-tier.ts. */
export const CLOUD_PLAN_PATH = "/api/cloud/plan";

/** The account removed a copy of MausBot (the device, sign out of all devices, a sign-out at the Admin's sign-in provider, or a two-step reset):
 * `{ installation, account: { email } }`, signed with the body like the sleep request. That account's sessions of the copy
 * end here (on a Team Cloud that member's only), and its codes are refused until the Admin signs a fresh pairing. */
export const CLOUD_INSTALLATION_REMOVED_PATH = "/api/cloud/installation-removed";

export function createCloudSignedRoutes(deps: {
  secret: string;
  sessions: Pick<SessionRegistry, "openPairing" | "revokeMember" | "attemptAllowed" | "noteFailure" | "clearFailures" | "revokeInstallation">;
  /** A Team Cloud: every pairing body must carry the Admin's member claim (cloud-team.ts). */
  team?: CloudTeam | null;
  /** A pairing's `member.invitedBy`: who invited that member (team-welcome.ts); absent on a My Cloud. */
  invited?: (member: string, by: string) => void;
  /** The team's rule turned remote access off: no browser sign-in for a User. */
  memberBrowserOff?: () => boolean;
  health: Pick<CloudHealth, "report">;
  /** The home's power once the server listens (null before, and on a server that is not a Cloud home). */
  power?: () => Pick<CloudPower, "report" | "prepareSleep"> | null;
  /** The bot box's report; absent on a server without one. */
  box?: () => BoxReport;
  /** A Team Cloud's shared connections and AI for its admins on the Admin; absent on a My Cloud. */
  teamAdmin?: { summary(): Promise<TeamAdminSummary> } | null;
  /** A Team Cloud's member left: delete what was theirs alone; absent on a My Cloud. */
  memberLeft?: ((email: string) => Promise<Record<string, unknown>>) | null;
  /** A Team Cloud's rules changed on the Admin: fetch them now; absent on a My Cloud. */
  policyChanged?: (() => void) | null;
  /** The plan was cancelled (true) or renews again (false); absent on a server that is not a Cloud home. */
  plan?: ((cancelled: boolean) => void) | null;
  /** Which plan this Cloud is on now; absent on a server that is not a Cloud home. */
  planTier?: ((tier: string) => void) | null;
  /** The limits the Admin sets for this Cloud (host/cloud-turn-cap.ts), and what is in force after them, sent back. */
  planLimits?: ((limits: unknown) => unknown) | null;
  /** What the account calls this Cloud now; absent on a Team Cloud, which goes by its team's name. */
  cloudName?: ((name: string) => void) | null;
  /** The home's clock watch (server/cloud-clock.ts); absent on a server that is not a Cloud home. */
  clock?: (CloudClockGate & { report(): CloudClockReport }) | null;
  /** The diagnose read (cloud-diagnose.ts); absent on a server that is not a Cloud home. */
  diagnose?: Pick<CloudDiagnose, "read"> | null;
  now?: () => number;
}) {
  const clock = deps.clock ?? null;
  const pairing = createCloudPairing({ secret: deps.secret, sessions: deps.sessions, team: deps.team ?? null, ...(deps.invited ? { invited: deps.invited } : {}), ...(deps.memberBrowserOff ? { memberBrowserOff: deps.memberBrowserOff } : {}), clock, now: deps.now });
  // Only the read-only reads the Admin manages a home by (health, power, and the diagnose read it sends when one looks wrong)
  // are tolerant of a clock measured behind (cloud-home.ts).
  const healthRequests = createCloudRequestVerifier({ secret: deps.secret, now: deps.now, clock, tolerant: true });
  const powerReads = createCloudRequestVerifier({ secret: deps.secret, now: deps.now, clock, tolerant: true });
  const sleepRequests = createCloudRequestVerifier({ secret: deps.secret, now: deps.now, clock });
  const boxReads = createCloudRequestVerifier({ secret: deps.secret, now: deps.now, clock });
  const teamAdminReads = createCloudRequestVerifier({ secret: deps.secret, now: deps.now, clock });
  const memberLeftRequests = createCloudRequestVerifier({ secret: deps.secret, now: deps.now, clock });
  const planRequests = createCloudRequestVerifier({ secret: deps.secret, now: deps.now, clock });
  const policyNudges = createCloudRequestVerifier({ secret: deps.secret, now: deps.now, clock });
  const removals = createCloudRequestVerifier({ secret: deps.secret, now: deps.now, clock });
  const diagnoseReads = createCloudRequestVerifier({ secret: deps.secret, now: deps.now, clock, tolerant: true });
  /** A refusal's body; a stale one also says this clock's measured error, when known, so the Admin can tell a clock from an attack. */
  const refusal = (error: string) => {
    const measured = error === "stale_request" ? clock?.report().errorMs ?? null : null;
    return measured === null ? { error } : { error, clockErrorMs: measured };
  };
  /** True when the request was one of these and has been answered. */
  return async ({ req, res, url, path, method }: CloudSignedRequest): Promise<boolean> => {
    const power = path === CLOUD_POWER_PATH || path === CLOUD_POWER_SLEEP_PATH ? deps.power?.() ?? null : null;
    const teamAdmin = path === CLOUD_TEAM_ADMIN_PATH && deps.team ? deps.teamAdmin ?? null : null;
    const memberLeft = path === CLOUD_TEAM_MEMBER_LEFT_PATH && deps.team ? deps.memberLeft ?? null : null;
    const plan = path === CLOUD_PLAN_PATH && (deps.plan || deps.planTier || deps.planLimits) ? true : null;
    const policyChanged = path === CLOUD_TEAM_POLICY_CHANGED_PATH && deps.team ? deps.policyChanged ?? null : null;
    const diagnose = path === CLOUD_DIAGNOSE_PATH ? deps.diagnose ?? null : null;
    if (path !== CLOUD_PAIRING_PATH && path !== CLOUD_HEALTH_PATH && path !== CLOUD_BOX_PATH && path !== CLOUD_INSTALLATION_REMOVED_PATH && !power && !teamAdmin && !memberLeft && !plan && !policyChanged && !diagnose) return false;
    res.setHeader("cache-control", "no-store");
    const source = requestSource(req);
    const header = (name: string) => { const value = req.headers[name]; return typeof value === "string" ? value : undefined; };
    const signed = { timestamp: header("x-omb-cloud-timestamp"), nonce: header("x-omb-cloud-nonce"), signature: header("x-omb-cloud-signature") };
    if (power && path === CLOUD_POWER_PATH) {
      if (method !== "GET") { json(res, 405, { error: "method_not_allowed" }); return true; }
      const verdict = powerReads.verify({ ...signed, method, target: `${path}${url.search}`, body: "" });
      if (!verdict.ok) { console.warn(`cloud power read refused from ${source}: ${verdict.error}`); json(res, verdict.status, refusal(verdict.error)); return true; }
      const minutes = url.searchParams.get("idleMinutes");
      const window = minutes !== null && /^\d{1,4}$/.test(minutes) && Number(minutes) >= 1 && Number(minutes) <= 24 * 60 ? Number(minutes) * 60_000 : CLOUD_IDLE_ACTIVITY_MS;
      json(res, 200, power.report(window));
      return true;
    }
    if (power) {
      if (method !== "POST") { json(res, 405, { error: "method_not_allowed" }); return true; }
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) { json(res, 415, { error: "send the sleep request as JSON (content-type: application/json)" }); return true; }
      const body = await readSignedBody(req);
      const verdict = sleepRequests.verify({ ...signed, method, target: `${path}${url.search}`, body });
      if (!verdict.ok) { console.warn(`cloud sleep request refused from ${source}: ${verdict.error}`); json(res, verdict.status, { error: verdict.error }); return true; }
      let parsed: unknown;
      try { parsed = body.length ? JSON.parse(body.toString("utf8")) : {}; } catch { json(res, 400, { error: "invalid_body" }); return true; }
      const minutes = (parsed as { idleMinutes?: unknown } | null)?.idleMinutes;
      if (minutes !== undefined && !(Number.isInteger(minutes) && (minutes as number) >= 1 && (minutes as number) <= 24 * 60)) { json(res, 400, { error: "invalid_idle_minutes" }); return true; }
      const answer = power.prepareSleep(minutes === undefined ? CLOUD_IDLE_ACTIVITY_MS : (minutes as number) * 60_000);
      json(res, answer.ok ? 200 : 409, answer);
      return true;
    }
    if (teamAdmin) {
      if (method !== "GET") { json(res, 405, { error: "method_not_allowed" }); return true; }
      const verdict = teamAdminReads.verify({ ...signed, method, target: `${path}${url.search}`, body: "" });
      if (!verdict.ok) { console.warn(`team admin read refused from ${source}: ${verdict.error}`); json(res, verdict.status, { error: verdict.error }); return true; }
      json(res, 200, await teamAdmin.summary());
      return true;
    }
    if (memberLeft) {
      if (method !== "POST") { json(res, 405, { error: "method_not_allowed" }); return true; }
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) { json(res, 415, { error: "send the request as JSON (content-type: application/json)" }); return true; }
      const body = await readSignedBody(req);
      const verdict = memberLeftRequests.verify({ ...signed, method, target: `${path}${url.search}`, body });
      if (!verdict.ok) { console.warn(`team member-left request refused from ${source}: ${verdict.error}`); json(res, verdict.status, { error: verdict.error }); return true; }
      let parsed: unknown;
      try { parsed = JSON.parse(body.toString("utf8")); } catch { json(res, 400, { error: "invalid_body" }); return true; }
      const email = teamMemberEmail((parsed as { email?: unknown } | null)?.email);
      if (!email) { json(res, 400, { error: "invalid_member" }); return true; }
      json(res, 200, { ok: true, ...(await memberLeft(email)) });
      return true;
    }
    if (policyChanged) {
      if (method !== "POST") { json(res, 405, { error: "method_not_allowed" }); return true; }
      const verdict = policyNudges.verify({ ...signed, method, target: `${path}${url.search}`, body: await readSignedBody(req) });
      if (!verdict.ok) { console.warn(`team rules nudge refused from ${source}: ${verdict.error}`); json(res, verdict.status, { error: verdict.error }); return true; }
      policyChanged();
      json(res, 200, { ok: true });
      return true;
    }
    if (path === CLOUD_INSTALLATION_REMOVED_PATH) {
      if (method !== "POST") { json(res, 405, { error: "method_not_allowed" }); return true; }
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) { json(res, 415, { error: "send the request as JSON (content-type: application/json)" }); return true; }
      const body = await readSignedBody(req);
      const verdict = removals.verify({ ...signed, method, target: `${path}${url.search}`, body });
      if (!verdict.ok) { console.warn(`installation removal refused from ${source}: ${verdict.error}`); json(res, verdict.status, { error: verdict.error }); return true; }
      let parsed: unknown;
      try { parsed = JSON.parse(body.toString("utf8")); } catch { json(res, 400, { error: "invalid_body" }); return true; }
      const { installation, account } = (parsed ?? {}) as { installation?: unknown; account?: { email?: unknown } };
      if (!isInstallation(installation)) { json(res, 400, { error: "invalid_installation" }); return true; }
      // Security: the removal is the signed account's own. On a Team Cloud it ends that member's sessions of the copy and
      // blocks only their renewals, so a teammate who learns the ID ends nobody else's; a My Cloud is that one person's.
      const email = account && typeof account === "object" ? teamMemberEmail(account.email) : null;
      if (!email) { json(res, 400, { error: "invalid_account" }); return true; }
      json(res, 200, { ok: true, ended: deps.sessions.revokeInstallation(installation, deps.team ? email : undefined) });
      return true;
    }
    if (plan) {
      if (method !== "POST") { json(res, 405, { error: "method_not_allowed" }); return true; }
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) { json(res, 415, { error: "send the request as JSON (content-type: application/json)" }); return true; }
      const body = await readSignedBody(req);
      const verdict = planRequests.verify({ ...signed, method, target: `${path}${url.search}`, body });
      if (!verdict.ok) { console.warn(`cloud plan request refused from ${source}: ${verdict.error}`); json(res, verdict.status, { error: verdict.error }); return true; }
      let parsed: unknown;
      try { parsed = JSON.parse(body.toString("utf8")); } catch { json(res, 400, { error: "invalid_body" }); return true; }
      const { cancelled, tier, limits, name } = (parsed ?? {}) as { cancelled?: unknown; tier?: unknown; limits?: unknown; name?: unknown };
      const saysCancelled = typeof cancelled === "boolean", saysTier = typeof tier === "string" && CLOUD_TIER.test(tier);
      // Limits that are not an object are passed over, never refused: the Admin does not ask again after a refusal.
      const saysLimits = Boolean(deps.planLimits) && typeof limits === "object" && limits !== null && !Array.isArray(limits);
      const saysName = Boolean(deps.cloudName) && typeof name === "string";
      if ((cancelled !== undefined && !saysCancelled) || (tier !== undefined && !saysTier) || (!saysCancelled && !saysTier && !saysLimits && !saysName)) { json(res, 400, { error: "invalid_plan" }); return true; }
      if (saysCancelled) deps.plan?.(cancelled);
      if (saysTier) deps.planTier?.(tier);
      if (saysName) deps.cloudName?.(name as string);
      // The plan above is already taken: limits that throw are left out of the answer, never a refusal of the whole message.
      let inForce: unknown;
      try { inForce = saysLimits ? deps.planLimits!(limits) : undefined; } catch (error) { console.warn(`cloud plan: limits not taken: ${error instanceof Error ? error.message : String(error)}`); }
      json(res, 200, { ok: true, ...(inForce === undefined ? {} : { limits: inForce }) });
      return true;
    }
    if (diagnose) {
      if (method !== "GET") { json(res, 405, { error: "method_not_allowed" }); return true; }
      const verdict = diagnoseReads.verify({ ...signed, method, target: `${path}${url.search}`, body: "" });
      if (!verdict.ok) { console.warn(`cloud diagnose read refused from ${source}: ${verdict.error}`); json(res, verdict.status, refusal(verdict.error)); return true; }
      // The Admin's move window (move-damage.ts): bounded and in the past, else refused, so it never makes the walk longer.
      const moveWindow = parseMoveWindow(url.searchParams.get("moveSince"), url.searchParams.get("moveUntil"), (deps.now ?? Date.now)());
      if (moveWindow === "invalid") { json(res, 400, { error: "invalid_move_window" }); return true; }
      json(res, 200, await diagnose.read(moveWindow));
      return true;
    }
    if (path === CLOUD_BOX_PATH) {
      if (method !== "GET") { json(res, 405, { error: "method_not_allowed" }); return true; }
      const verdict = boxReads.verify({ ...signed, method, target: `${path}${url.search}`, body: "" });
      if (!verdict.ok) { console.warn(`bot box report read refused from ${source}: ${verdict.error}`); json(res, verdict.status, { error: verdict.error }); return true; }
      json(res, 200, { v: 1, at: (deps.now ?? Date.now)(), ...(boxSummary(deps.box?.()) ?? { box: "off", reason: "not-cloud", checks: null, failed: [], boxed: 0, refused: { egress: 0, harness: 0 }, broker: { on: false, tokens: 0, forwarded: 0, refused: 0, unbrokered: [] }, hardening: { seccomp: "off", denied: 0, hidepid: false, flyApiPrivate: true } }) });
      return true;
    }
    if (path === CLOUD_HEALTH_PATH) {
      if (method !== "GET") { json(res, 405, { error: "method_not_allowed" }); return true; }
      const verdict = healthRequests.verify({ ...signed, method, target: `${path}${url.search}`, body: "" });
      if (!verdict.ok) {
        console.warn(`cloud health refused from ${source}: ${verdict.error}`);
        json(res, verdict.status, refusal(verdict.error));
        return true;
      }
      const report = deps.health.report(url.searchParams.get("after"));
      json(res, 200, clock ? { ...report, clock: clock.report() } : report);
      return true;
    }
    if (method !== "POST") { json(res, 405, { error: "method_not_allowed" }); return true; }
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
      json(res, 415, { error: "send the pairing request as JSON (content-type: application/json)" });
      return true;
    }
    const result = pairing.handle({ ...signed, body: await readSignedBody(req), source });
    if (result.status !== 200) console.warn(`cloud pairing refused from ${source}: ${String(result.body.error)}`);
    json(res, result.status, result.body);
    return true;
  };
}
