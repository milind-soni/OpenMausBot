// A Team Cloud's rules: one document the team's Owner and Admins keep on the Admin (openmaus-cloud docs/team-cloud.md
// "Rules"). The Cloud fetches it signed with its bootstrap secret at boot, on a timer and when the Admin nudges it,
// keeps the last valid one on its volume, and feeds the one enforcement every caller already passes (managed-policy.ts).
// Security invariants: the rules only restrict, except a bot's "also works with" (coordination.bots[id].also), which lets it
// past the department rule and so holds only while the Admin confirmed the rules recently (team-coordination-rules.ts).
// A change applies without a restart. Kept rules never lapse: an Admin that can't be reached leaves them in force. A document this version can't read leaves the last good one in force.
// The cache is 0600, no backup carries it, it is bound to this team and ignored unless it validates, and it holds nothing
// that could redirect a fetch.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import type { CloudHomeConfig } from "./cloud-home.ts";
import type { CloudTeam } from "./cloud-team.ts";
import type { ManagedDesktopPolicy, ManagedPolicy } from "./managed-policy.ts";
import { CLI_LOGIN_PATH } from "../shared/cli-login.ts";
import { TEAM_PHONE_PAIRING_PATH } from "./routes/team-phone.ts";
import type { SessionRegistry } from "./sessions.ts";
import { cloudSignedTimestamp } from "./cloud-clock.ts";
import type { TeamCoordinationRules } from "../shared/department-reach.ts";
import { setTeamCoordinationRules, teamRoster, type TeamRoster } from "./team-coordination-rules.ts";
import { setTeamTiers, type TeamTiersRules } from "./team-tiers.ts";

export const TEAM_POLICY_SCHEMA = 1;
/** On the Admin; must match openmaus-cloud's TEAM_POLICY_MACHINE_PATH. */
export const TEAM_POLICY_ADMIN_PATH = "/api/cloud/machines/team-policy";
/** The Admin's signed word that the rules changed: `{}`, fetched at once rather than at the next timer. */
export const CLOUD_TEAM_POLICY_CHANGED_PATH = "/api/cloud/team/policy-changed";
/** In the data folder; excluded from backups (workspace-backup-policy.ts): a restored Cloud asks the Admin. */
export const TEAM_POLICY_FILE = "team-policy.json";
export const TEAM_POLICY_REFRESH_MS = 5 * 60_000;
/** A team that requires fresh rules refuses new turns once the last good fetch is this old: three missed refreshes. */
export const TEAM_POLICY_FRESH_MS = 15 * 60_000;
const FETCH_TIMEOUT_MS = 15_000, KICK_GAP_MS = 30_000, ANSWER_MAX_BYTES = 256 * 1024;

const department = z.string().trim().min(1).max(80);
const botIds = z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)).max(500);
/** The team's own coordination rules (shared/department-reach.ts TeamCoordinationRules). */
const coordinationSchema = z.object({
  reach: z.enum(["chiefs", "closed"]).optional(),
  blocked: z.array(z.tuple([department, department])).max(500).optional(),
  bots: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/), z.object({ only: botIds.optional(), never: botIds.optional(), also: botIds.optional() }).strict())
    .refine((bots) => Object.keys(bots).length <= 1000).optional(),
}).strict();
const allowed = <T extends z.ZodType>(entry: T, max: number) => z.union([z.literal("all"), z.array(entry).max(max)]);
const appSlug = z.string().regex(/^(?!__proto__$)[a-z0-9_][a-z0-9_-]{0,63}$/);
const tierId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
/** Role tiers (team-tiers.ts): which apps each member may connect and use. */
const tiersSchema = z.object({
  list: z.array(z.object({
    id: tierId, name: z.string().trim().min(1).max(60), apps: z.union([z.literal("all"), z.array(appSlug).max(200)]),
    engines: allowed(z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/), 64).optional(),
    models: allowed(z.string().trim().min(1).max(120), 100).optional(),
  }).strict()).max(20),
  people: z.record(z.string().trim().toLowerCase().email().max(320), tierId).refine((people) => Object.keys(people).length <= 5000),
  default: tierId.optional(),
}).strict();
/** What this version reads beyond the first rules; the admin portal sends a key only to a Cloud that names it. */
export const TEAM_POLICY_SUPPORTS = ["coordination", "tiers"] as const;
const ROSTER_BOTS_MAX = 300, ROSTER_DEPARTMENTS_MAX = 100, ROSTER_NAME_MAX = 80, ROSTER_MODELS_MAX = 200;

/** Omitted, or a permissive value: allowed. Only an explicit restriction restricts, and nothing can force anything on. */
const limitsSchema = z.object({
  allowedEngines: allowed(z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/), 64).optional(),
  allowedApps: allowed(appSlug, 200).optional(),
  /** `"team"`: only what the team's admins add; a list: only those, whoever adds them. */
  allowedMcpServers: z.union([z.literal("team"), allowed(z.string().trim().min(1).max(200), 100)]).optional(),
  allowedComputers: allowed(z.enum(["cloudDesktop", "vps", "memberComputer"]), 3).optional(),
  remoteAccess: z.enum(["allowed", "off"]).optional(),
  requireFreshPolicy: z.boolean().optional(),
  coordination: coordinationSchema.optional(),
  tiers: tiersSchema.optional(),
}).strict();
/** Unknown keys are refused here too: a key this version can't enforce must not look enforced. */
export const teamPolicyDocumentSchema = z.object({ schema: z.literal(TEAM_POLICY_SCHEMA), limits: limitsSchema }).strict();
export type TeamPolicyDocument = z.infer<typeof teamPolicyDocumentSchema>;

const fingerprintSchema = z.string().regex(/^[0-9a-f]{16}$/);
const answerSchema = z.object({
  policy: z.object({ version: z.number().int().min(0).max(2_147_483_647), fingerprint: fingerprintSchema, document: z.unknown() }).nullable(),
  /** `"roster"`: the portal wants this Cloud's departments and bots with each check-in. */
  wants: z.array(z.string()).optional(),
});
const storedSchema = z.object({ v: z.literal(1), teamId: z.string(), version: z.number().int().min(0).max(2_147_483_647), fingerprint: fingerprintSchema, document: teamPolicyDocumentSchema, fetchedAt: z.number() });
type Stored = z.infer<typeof storedSchema>;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
/** Must match openmaus-cloud's teamPolicyFingerprint: its keys sorted, sixteen hex digits of its SHA-256. */
export function teamPolicyFingerprint(document: unknown): string {
  return createHash("sha256").update(canonical(document)).digest("hex").slice(0, 16);
}
/** Must match openmaus-cloud's teamPolicySignature. */
export function teamPolicySignature(secret: string, machineId: string, timestamp: string, nonce: string, body: string): string {
  const bodyHash = createHash("sha256").update(body).digest("base64url");
  return createHmac("sha256", secret).update(`omb-team-policy-v1\n${machineId}\n${timestamp}\n${nonce}\n${bodyHash}`).digest("base64url");
}

/** The document in the one shape every refusal site reads. Null when it restricts nothing, as with no document at all. */
export function teamManagedPolicy(document: TeamPolicyDocument, team: Pick<CloudTeam, "id" | "name">, version: number): ManagedPolicy | null {
  const { allowedEngines = "all", allowedApps = "all", allowedMcpServers = "all", allowedComputers = "all", remoteAccess = "allowed", requireFreshPolicy = false } = document.limits;
  if (allowedEngines === "all" && allowedApps === "all" && allowedMcpServers === "all" && allowedComputers === "all" && remoteAccess === "allowed" && !requireFreshPolicy) return null;
  const computer = (kind: "cloudDesktop" | "vps" | "memberComputer") => allowedComputers === "all" || allowedComputers.includes(kind);
  return {
    organizationId: team.id, organizationName: team.name, expiresAt: null, version, companyModelsOnly: false,
    allowedEngines,
    mcp: allowedMcpServers === "all" || allowedMcpServers === "team" ? { allowCustom: true, allowlist: [] } : { allowCustom: false, allowlist: allowedMcpServers },
    apps: allowedApps === "all" ? { allowAll: true, allowlist: [] } : { allowAll: false, allowlist: allowedApps },
    computers: { thisComputer: computer("memberComputer"), localVm: computer("memberComputer"), box: computer("cloudDesktop"), vps: computer("vps") },
    remoteAccess: remoteAccess !== "off",
    team: { requireFresh: requireFreshPolicy, ownMcpOnly: allowedMcpServers === "team" },
  };
}

/** The POST paths the remote-access limit refuses. On a Team Cloud the Admin-signed pairing is how every member's app, and
 * the Admin itself, reach it, so refusing `/api/auth/pair` would lock the whole team out: there, only what a member's own
 * code opens counts as remote access (the sessions of those codes end when the limit lands: `closeMemberPhones`). */
export function remoteAccessPaths(team: boolean): readonly string[] {
  return team ? ["/api/auth/pairing", TEAM_PHONE_PAIRING_PATH, CLI_LOGIN_PATH] : ["/api/auth/pair", "/api/pair", "/api/auth/pairing", "/api/auth/email/start", "/api/auth/email/verify", "/api/speech/devices/status", "/api/speech/devices/begin", "/api/speech/devices/finish", "/api/speech/devices/challenge", "/api/speech/devices/confirm", "/api/auth/email/app-verify", "/pair/extension", "/api/auth/member-code", CLI_LOGIN_PATH];
}

/** The roster as sent: a team past the limits sends its first departments and bots. */
function boundedRoster(roster: TeamRoster | null): TeamRoster | null {
  if (!roster) return null;
  const name = (value: string) => value.trim().slice(0, ROSTER_NAME_MAX);
  return {
    departments: roster.departments.map(name).filter(Boolean).slice(0, ROSTER_DEPARTMENTS_MAX),
    bots: roster.bots.slice(0, ROSTER_BOTS_MAX).map((bot) => ({ id: bot.id, name: name(bot.name), department: name(bot.department), chief: bot.chief })),
    ...(roster.models ? { models: roster.models.slice(0, ROSTER_MODELS_MAX).map((model) => ({ engine: model.engine.slice(0, 64), id: model.id.slice(0, 120), label: name(model.label) })) } : {}),
  };
}

/** What a document's refusal says of itself, for the Rules page: which key, never a value. */
function documentProblem(document: unknown): string {
  const parsed = teamPolicyDocumentSchema.safeParse(document);
  if (parsed.success) return "";
  const schema = (document as { schema?: unknown } | null)?.schema;
  if (schema !== TEAM_POLICY_SCHEMA) return `rules of a newer kind (schema ${typeof schema === "number" ? schema : "unknown"})`;
  const issue = parsed.error.issues[0], keys = (issue as { keys?: string[] } | undefined)?.keys;
  return `${[...(issue?.path ?? []).map(String), ...(keys?.length ? [keys[0]] : [])].join(".") || "the document"} can't be read`;
}

interface Timer { unref?(): unknown }

export interface TeamPolicyClientOptions {
  team: Pick<CloudTeam, "id" | "name">;
  machineId: string;
  adminOrigin: string;
  secret: string;
  dataDir: string;
  apply(policy: ManagedPolicy | null): void;
  /** The team's coordination rules in force, and whether the Admin confirmed them recently. */
  coordination?(rules: TeamCoordinationRules | null, fresh: () => boolean): void;
  tiers?(rules: TeamTiersRules | null): void;
  /** Sent only once the Admin asks for it: an older Admin refuses a large check-in. */
  roster?(): TeamRoster | null;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  now?: () => number;
  random?: () => number;
  setTimer?: (run: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
}

export interface TeamPolicyClient {
  /** Fetch now, at once if none is in flight, else right after it. */
  nudge(): void;
  /** Whether the Admin confirmed the rules recently. */
  fresh(): boolean;
  /** The fetch in flight or last finished; it never rejects. */
  settled(): Promise<void>;
  status(): { fingerprint: string | null; version: number | null; problem: string | null; fetchedAt: number | null };
  stop(): void;
}

export function startTeamPolicyClient(options: TeamPolicyClientOptions): TeamPolicyClient {
  const file = join(options.dataDir, TEAM_POLICY_FILE);
  const now = options.now ?? Date.now, log = options.log ?? (() => {}), random = options.random ?? Math.random;
  const fetcher = options.fetchImpl ?? globalThis.fetch;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let held: Stored | null = null, problem: string | null = null, fetchedAt: number | null = null;
  let timer: Timer | null = null, stopped = false, running = false, again = false, lastKick = 0, rosterWanted = false;
  let current: Promise<void> = Promise.resolve();

  /** False when the rules could not be put in force: the last good ones stay, and the Admin hears why. */
  const confirmed = () => fetchedAt !== null && now() - fetchedAt <= TEAM_POLICY_FRESH_MS;
  const putInForce = (next: Stored | null): boolean => {
    try {
      options.apply(next ? teamManagedPolicy(next.document, options.team, next.version) : null);
      options.coordination?.(next?.document.limits.coordination ?? null, confirmed);
      options.tiers?.(next?.document.limits.tiers ?? null);
      return true;
    } catch (error) {
      log(`team rules: could not apply them: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  const save = (stored: Stored) => {
    try { writeFileAtomic(file, `${JSON.stringify(stored)}\n`, { mode: 0o600 }); } catch (error) {
      log(`team rules: could not keep them on this Cloud: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
    }
  };

  const read = (): Stored | null => {
    let raw: string;
    try { raw = readFileSync(file, "utf8"); } catch { return null; }
    let parsed: z.ZodSafeParseResult<Stored>;
    try { parsed = storedSchema.safeParse(JSON.parse(raw)); } catch { log("team rules: the kept copy can't be read; asking the Admin"); return null; }
    if (!parsed.success || parsed.data.teamId !== options.team.id || teamPolicyFingerprint(parsed.data.document) !== parsed.data.fingerprint) {
      log("team rules: the kept copy can't be used; asking the Admin");
      return null;
    }
    return parsed.data;
  };

  const lift = () => {
    if (held || problem) log("team rules: the Admin holds none now; nothing is restricted");
    if (putInForce(null)) { held = null; problem = null; }
    rmSync(file, { force: true });
  };

  /** One signed ask, which also reports what is in force here. A failure changes nothing: what is held stays. */
  const ask = async (): Promise<void> => {
    const roster = rosterWanted ? boundedRoster(options.roster?.() ?? null) : null;
    const body = JSON.stringify({ v: 1, loaded: held ? { fingerprint: held.fingerprint, version: held.version } : null, problem, supports: TEAM_POLICY_SUPPORTS, ...(roster ? { roster } : {}) });
    const timestamp = cloudSignedTimestamp(now()), nonce = randomBytes(18).toString("base64url");
    let response: Response;
    try {
      response = await fetcher(`${options.adminOrigin}${TEAM_POLICY_ADMIN_PATH}`, { method: "POST", redirect: "error", cache: "no-store", body, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: {
        accept: "application/json", "content-type": "application/json", "x-omb-cloud-machine": options.machineId, "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce,
        "x-omb-cloud-signature": `v1=${teamPolicySignature(options.secret, options.machineId, timestamp, nonce, body)}`,
      } });
    } catch (error) {
      log(`team rules: the Admin can't be reached (${error instanceof Error ? error.name : "error"}); keeping the last rules`);
      return;
    }
    // An older Admin, or the Admin's own switch off, says so in JSON; anything else in the way is not its word.
    const json = /^application\/json\b/i.test(response.headers.get("content-type") ?? "");
    if (response.status === 404 && json) { await response.body?.cancel().catch(() => {}); fetchedAt = now(); lift(); return; }
    if (response.status !== 200 || !json) {
      await response.body?.cancel().catch(() => {});
      log(`team rules: the Admin answered HTTP ${response.status}; keeping the last rules`);
      return;
    }
    const text = await response.text().catch(() => "");
    let parsed: z.ZodSafeParseResult<z.infer<typeof answerSchema>>;
    try { parsed = text.length > ANSWER_MAX_BYTES ? answerSchema.safeParse(null) : answerSchema.safeParse(JSON.parse(text)); } catch { parsed = answerSchema.safeParse(null); }
    if (!parsed.success) { log("team rules: the Admin's answer can't be read; keeping the last rules"); return; }
    rosterWanted = parsed.data.wants?.includes("roster") === true;
    const policy = parsed.data.policy;
    if (!policy) { fetchedAt = now(); lift(); return; }
    const document = teamPolicyDocumentSchema.safeParse(policy.document);
    if (!document.success || teamPolicyFingerprint(policy.document) !== policy.fingerprint) {
      const why = document.success ? "they don't match their fingerprint" : documentProblem(policy.document);
      if (problem !== why) log(`team rules: ${why}; keeping the last rules`);
      problem = why;
      return;
    }
    fetchedAt = now();
    const next: Stored = { v: 1, teamId: options.team.id, version: policy.version, fingerprint: policy.fingerprint, document: document.data, fetchedAt };
    if (held?.fingerprint === next.fingerprint) {
      problem = null;
      if (held.version !== next.version || next.document.limits.requireFreshPolicy) { held = next; save(next); }
      return;
    }
    if (!putInForce(next)) { problem = "they could not be applied"; return; }
    held = next; problem = null;
    save(next);
    log(`team rules: version ${next.version} (${next.fingerprint}) in force`);
  };

  const told = () => `${held?.fingerprint ?? ""}\n${problem ?? ""}\n${rosterWanted}`;
  const schedule = () => {
    if (stopped) return;
    if (timer) clearTimer(timer);
    timer = setTimer(() => { timer = null; run(); }, Math.round(TEAM_POLICY_REFRESH_MS * (1 + 0.2 * random())));
    timer.unref?.();
  };
  const fetchRound = async (): Promise<void> => {
    try {
      // A change is reported at once, so the Rules page can say it is in force without waiting for the next refresh.
      for (let round = 0; round < 2 && !stopped; round++) {
        const before = told();
        await ask();
        if (told() === before) break;
      }
    } catch (error) {
      log(`team rules: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const run = () => {
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    current = (async () => {
      do { again = false; await fetchRound(); } while (again && !stopped);
      running = false;
      schedule();
    })();
  };

  const kept = read();
  if (kept && putInForce(kept)) { held = kept; fetchedAt = kept.fetchedAt; }
  run();

  return {
    nudge: run,
    fresh() {
      const isFresh = fetchedAt !== null && now() - fetchedAt <= TEAM_POLICY_FRESH_MS;
      // A Cloud that was asleep past its timer asks now, so the person's next try can pass.
      if (!isFresh && now() - lastKick >= KICK_GAP_MS) { lastKick = now(); run(); }
      return isFresh;
    },
    settled: () => current,
    status: () => ({ fingerprint: held?.fingerprint ?? null, version: held?.version ?? null, problem, fetchedAt }),
    stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}

let cloudTeam: TeamPolicyClient | null = null;

/** A Team Cloud only; a My Cloud has no team, no rules and no fetch. */
export function startCloudTeamPolicy(input: { cloudHome: CloudHomeConfig | null; dataDir: string; managed: ManagedDesktopPolicy; sessions: Pick<SessionRegistry, "closeMemberPhones" | "closeMemberBrowsers"> }): void {
  const { cloudHome, managed, sessions } = input;
  if (!cloudHome?.team || cloudTeam) return;
  cloudTeam = startTeamPolicyClient({
    team: cloudHome.team, machineId: cloudHome.machineId, adminOrigin: cloudHome.adminOrigin, secret: cloudHome.bootstrapSecret, dataDir: input.dataDir,
    log: (line) => console.log(`team cloud: ${line}`),
    coordination: (rules, fresh) => setTeamCoordinationRules({ rules, fresh }),
    tiers: setTeamTiers,
    roster: teamRoster,
    apply: (policy) => {
      managed.apply(policy);
      if (policy && !policy.remoteAccess) { sessions.closeMemberPhones(); sessions.closeMemberBrowsers(); }
    },
  });
  const client = cloudTeam;
  managed.setFreshness(() => client.fresh());
}

export function nudgeCloudTeamPolicy(): void { cloudTeam?.nudge(); }

export function stopCloudTeamPolicy(): void {
  cloudTeam?.stop();
  setTeamCoordinationRules({ rules: null, fresh: () => false });
  setTeamTiers(null);
  cloudTeam = null;
}
