// Hook point for the source-available enterprise layer (enterprise/, under its own licence), loaded only when present:
// core never imports it statically. Its one obligation is `register()`, turning a licence key into entitlements. The key
// comes from <data>/license.key, OMB_LICENSE_KEY or the kept copy of the last one accepted (license-source.ts), and is
// read again while a server install runs.
import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RequestAuth } from "./request-auth.ts";
import type { SessionRegistry } from "./sessions.ts";

import { licenseStateProof } from "./license-proof.ts";
import { LAST_GOOD_FILE, LICENSE_FILE, licenseFilePath, readLicenseFile, writeLastGood, type LicenseFileRead, type LicenseSource } from "./license-source.ts";
import { graceDaysAllowed, keptRenewal, licenseRenewalState, renewalOnTime, startRenewal, stopRenewal, type RenewalStatus, type StartRenewal } from "./license-renewal.ts";
import { SERVER_ROOT } from "./proxy-paths.ts";

export interface EditionStatus {
  edition: "oss" | "enterprise";
  /** Enterprise only: who the license was issued to. */
  customer?: string;
  /** Entitlement ids the license grants (sorted). Empty for the open-source edition. */
  features: string[];
  /** Enterprise only: ISO date the license stops working, null for perpetual. */
  expiresAt?: string | null;
  /** With an expiry only: whole days until `expiresAt`; zero or negative once the grace period runs. */
  expiresInDays?: number;
  /** Enterprise in its grace period only: when the features stop. */
  graceEndsAt?: string;
  /** Why this is not the enterprise edition although something hinted it should be, or that the key needs renewing. */
  notice?: string;
}

/** What the enterprise layer's register() must return; validated because it is external code. */
const layerSchema = z.object({
  customer: z.string().min(1),
  features: z.array(z.string().min(1)),
  expiresAt: z.string().nullable(),
  seats: z.number().int().positive().optional(),
  /** Read as absent when malformed, never as zero; what it allows is the layer's `allowedTenants`. */
  tenants: z.number().int().positive().optional().catch(undefined),
  /** A problem that does not refuse the licence (a malformed `tenants`): logged once, reported as the licence's notice. */
  warning: z.string().min(1).max(500).optional().catch(undefined),
  plan: z.string().min(1).optional(),
  sub: z.string().min(1).optional(),
  server: z.string().min(1).optional(),
  /** When the licence was issued (YYYY-MM-DD) and, finer, `iat` (epoch ms): which of two licences is newer. */
  issued: z.string().optional(),
  iat: z.number().int().nonnegative().optional(),
  /** The licence's own grace (0 to 14 days), applied only where automatic renewal runs (license-renewal.ts); read as absent when malformed. */
  graceDays: z.number().int().min(0).max(14).optional().catch(undefined),
  /** The address automatic renewal asks; read as absent when malformed. */
  refresh: z.string().min(1).max(512).optional().catch(undefined),
});
type Layer = z.infer<typeof layerSchema>;

/** The layer accepts a key that expired less than the grace period ago. */
export const LICENSE_WARN_DAYS = 30;
/** The one grace period: how long after expiry licensed features keep working. */
export const LICENSE_GRACE_DAYS = 14;
const DAY_MS = 24 * 60 * 60_000;

/** OMB_ENTERPRISE_DIR alone when set; else beside the server root (a checkout, the npm package), then inside it (the Docker
 * image and the desktop ship dist-server/ alone). */
export function enterpriseLayerDirs(env: NodeJS.ProcessEnv = process.env, serverRoot: string = SERVER_ROOT): string[] {
  if (env.OMB_ENTERPRISE_DIR) return [env.OMB_ENTERPRISE_DIR];
  return [join(serverRoot, "..", "enterprise"), join(serverRoot, "enterprise")];
}

function layerEntry(dir: string): string | undefined {
  return [join(dir, "server", "index.ts"), join(dir, "server", "index.js")].find((candidate) => existsSync(candidate));
}

let current: EditionStatus = { edition: "oss", features: [] };
let workspaceAccessFactory: ((options: WorkspaceAccessOptions) => WorkspaceAccess) | undefined;
/** The layer's `allowedTenants`: whether a licence allows more than core's one tenant (license-tenants.ts). */
let tenantAllowance: ((layer: Layer) => unknown) | undefined;
type Register = (options: { licenseKey: string; graceDays: number; now?: number }) => unknown;
/** What the last load saw, so a re-read uses the same layer, data folder and environment key. */
let loaded: { entry: string | undefined; dataDir: string | undefined; envKey: string | undefined; keyAtStart: boolean; register?: Register; env: NodeJS.ProcessEnv;
  renewal?: StartRenewal } | null = null;
/** The licence in force beyond what EditionStatus carries; kept out of /api/edition, which bot shells may read. `key`: the
 * licence itself, only for automatic renewal to present (license-renewal.ts); never reported. `renewed`: it is an automatic
 * renewal of the licence installed by hand, so license.last-good is where it belongs and nothing is wrong. */
let held: { source: LicenseSource; layer: Layer; proof: string; key: string; renewed: boolean } | null = null;
/** licenseStateProof of each licence the last read accepted, and of the one in force: what the connector may present. */
let acceptedProofs: ReadonlySet<string> = new Set();
let everOffered = false;
let clockWarned: string | undefined;
/** The licence (licenseStateProof) whose layer warning was last logged. */
let layerWarned: string | undefined;
let lastChangeLog = Number.NEGATIVE_INFINITY;
/** The last licence problem logged, so an hourly re-read of the same bad file logs it once. */
let lastProblem: string | undefined;
let rereading: Promise<unknown> = Promise.resolve();
/** The licence in force whose copy (license.last-good) is not saved yet: each re-read tries again. A renewed licence is in
 * no other file, so without the retry one full disk would lose it at a later restart. */
let unsaved: string | null = null;

export interface WorkspaceAccessOptions {
  sessions: SessionRegistry;
  cookieName: string;
  closeSessionStreams(sessionId: string): void;
  entitled(): boolean;
  /** The `chrome-extension://` origins whose copy of MausBot may redeem an app grant here. */
  extensionOrigins?(): ReadonlySet<string>;
  /** This workspace's description, returned with an app session. */
  environment?(): unknown;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface WorkspaceAccess {
  handlePublic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  authorize(req: IncomingMessage, auth: RequestAuth): Promise<{ status: 401 | 403 | 503; error: string } | null>;
  revalidate(): Promise<void>;
}

export function hostedWorkspaceConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMB_ADMIN_URL !== undefined || env.OMB_ADMIN_WORKSPACE !== undefined || env.OMB_ADMIN_MEMBERSHIP !== undefined;
}

/** A partial setting is never standalone. */
export function hostedWorkspaceConfiguration(env: NodeJS.ProcessEnv = process.env): { admin: URL; tenant: URL; workspace: string; portalMembership: boolean } | null {
  try {
    const origin = (raw: string | undefined) => {
      if (!raw || raw !== raw.trim()) throw new Error("missing origin");
      const url = new URL(raw);
      if (url.protocol !== "https:" || (raw !== url.origin && raw !== `${url.origin}/`)) throw new Error("invalid origin");
      return url;
    };
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(env.OMB_ADMIN_WORKSPACE ?? "")) return null;
    if (env.OMB_ADMIN_MEMBERSHIP !== undefined && !["local", "portal"].includes(env.OMB_ADMIN_MEMBERSHIP)) return null;
    return { admin: origin(env.OMB_ADMIN_URL), tenant: origin(env.OMB_PUBLIC_URL), workspace: env.OMB_ADMIN_WORKSPACE!, portalMembership: env.OMB_ADMIN_MEMBERSHIP === "portal" };
  } catch { return null; }
}

/** A hosted workspace never issues pairing codes or email sign-in: people come in through the portal. */
export function workspaceMembership(env: NodeJS.ProcessEnv = process.env):
  { authority: "local" | "portal"; pairingCodes: boolean; peopleUrl?: string } {
  const hosted = hostedWorkspaceConfiguration(env);
  const pairingCodes = !hostedWorkspaceConfigured(env);
  if (!hosted?.portalMembership) return { authority: "local", pairingCodes };
  const people = new URL("/people", hosted.admin);
  people.search = new URLSearchParams({ workspace: hosted.workspace }).toString();
  return { authority: "portal", pairingCodes, peopleUrl: people.href };
}

/** Only on a dedicated, portal-managed server; never an HTTP setting or a desktop grant. */
export function sharedWorkspaceFullAccessConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMB_SHARED_WORKSPACE_FULL_ACCESS === "1" && env.OMB_DESKTOP_PARENT !== "1" &&
    hostedWorkspaceConfiguration(env)?.portalMembership === true;
}

/** A configured server without this hook must refuse hosted access, never fall back to email or QR credentials. */
export function createWorkspaceAccess(options: Omit<WorkspaceAccessOptions, "entitled">): WorkspaceAccess | null {
  if (!hostedWorkspaceConfigured(options.env)) return null;
  return workspaceAccessFactory?.({ ...options, entitled: () => entitled("admin") }) ?? null;
}

function oss(notice?: string): EditionStatus {
  current = notice ? { edition: "oss", features: [], notice } : { edition: "oss", features: [] };
  held = null;
  unsaved = null;
  acceptedProofs = new Set();
  return current;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

const LAYER_WITHOUT_KEY = "enterprise layer present but there is no licence: neither license.key nor OMB_LICENSE_KEY is set";
/** What a notice calls the licence in force: the file a person fixes, or the environment variable. */
const keyName = () => held && held.source !== "env" ? "license.key" : "OMB_LICENSE_KEY";

/** Never throws: a broken layer or key degrades to the open-source edition with a notice saying what to fix. With no key
 * and no hosted workspace nothing of the layer can be used, so it is not loaded. `dataDir`: where license.key and
 * license.last-good are; server/index.ts leaves it out on a desktop, a Cloud home and a hosted workspace, which read
 * OMB_LICENSE_KEY alone. */
export async function loadEnterpriseLayer(
  options: { dir?: string; licenseKey?: string; env?: NodeJS.ProcessEnv; serverRoot?: string; dataDir?: string; serverInstall?: boolean } = {},
): Promise<EditionStatus> {
  workspaceAccessFactory = undefined;
  tenantAllowance = undefined;
  stopRenewal();
  lastProblem = undefined;
  unsaved = null;
  lastChangeLog = Number.NEGATIVE_INFINITY;
  const dirs = options.dir ? [options.dir] : enterpriseLayerDirs(options.env, options.serverRoot);
  const envKey = options.licenseKey ?? process.env.OMB_LICENSE_KEY;
  const entry = dirs.map(layerEntry).find((candidate) => candidate !== undefined);
  const reads = await readSources(options.dataDir);
  const keyGiven = reads.file.state !== "absent" || reads.lastGood.state !== "absent" || Boolean(envKey);
  everOffered = keyGiven;
  loaded = { entry, dataDir: options.dataDir, envKey, keyAtStart: keyGiven || options.serverInstall === true, env: options.env ?? process.env };
  if (!entry) {
    const named = reads.file.state !== "absent" ? `${licenseFilePath(options.dataDir!)} holds a licence` : "OMB_LICENSE_KEY is set";
    return oss(keyGiven ? `${named} but no enterprise layer exists at ${dirs.join(" or ")}` : undefined);
  }
  if (!keyGiven && !hostedWorkspaceConfigured(options.env)) return oss(LAYER_WITHOUT_KEY);
  try {
    loaded.register = await importLayer(entry);
  } catch (error) {
    return oss(`enterprise layer disabled: ${message(error)}`);
  }
  if (!keyGiven) return oss(LAYER_WITHOUT_KEY);
  const status = await grant(reads, false, (line) => console.warn(line));
  startRenewalHere(options.dataDir ? await keptRenewal(options.dataDir) : null);
  return status;
}

/** Automatic renewal (license-renewal.ts) where licence files are read and the layer has it; it sends nothing until a
 * licence in force carries a `refresh` address. */
function startRenewalHere(kept: RenewalStatus | null) {
  if (!loaded?.dataDir || !loaded.renewal) return;
  startRenewal({ start: loaded.renewal, dataDir: loaded.dataDir, env: loaded.env, licence: () => held && current.edition === "enterprise" ? held.key : null, refresh: (renewal) => refreshLicense(undefined, renewal),
    held: () => held?.key ?? null, kept });
}

/** Whether server/index.ts starts the re-read: a layer, a data folder, and either a licence at start (file, environment
 * or kept copy) or a server install (license-source.ts licensePlace), whose first licence may arrive after it starts. */
export function licenseRefreshWanted(): boolean {
  return Boolean(loaded?.entry && loaded.dataDir && loaded.keyAtStart);
}

async function readSources(dataDir: string | undefined): Promise<{ file: LicenseFileRead; lastGood: LicenseFileRead }> {
  if (!dataDir) return { file: { state: "absent" }, lastGood: { state: "absent" } };
  const [file, lastGood] = await Promise.all([readLicenseFile(dataDir), readLicenseFile(dataDir, LAST_GOOD_FILE)]);
  return { file, lastGood };
}

async function importLayer(entry: string): Promise<Register> {
  const imported: unknown = await import(pathToFileURL(entry).href);
  const access: unknown = Reflect.get(Object(imported), "createWorkspaceAccess");
  if (typeof access === "function") workspaceAccessFactory = access as (options: WorkspaceAccessOptions) => WorkspaceAccess;
  const allowance: unknown = Reflect.get(Object(imported), "allowedTenants");
  if (typeof allowance === "function") tenantAllowance = allowance as (layer: Layer) => unknown;
  const register: unknown = Reflect.get(Object(imported), "register");
  if (typeof register !== "function") throw new Error(`${entry} does not export register()`);
  const renewal: unknown = Reflect.get(Object(imported), "startLicenseRenewal");
  if (loaded && typeof renewal === "function") loaded.renewal = renewal as StartRenewal;
  return register as Register;
}

function note(problem: string, log: (line: string) => void) {
  if (problem !== lastProblem) log(problem);
  lastProblem = problem;
}

/** Where a licence came from, as a person would look for it. */
function sourceName(source: LicenseSource): string {
  return source === "env" ? "OMB_LICENSE_KEY" : source === "file" ? "license.key" : "license.last-good";
}

/** Positive when `a` was issued after `b`: the issue date, then `iat` when both carry it, then the later expiry. Equal
 * (0) when none of those tell them apart: the same day's reissue without `iat` is not refused. */
export function issuedOrder(a: LicenseOrder, b: LicenseOrder): number {
  const issuedA = a.issued ?? "";
  const issuedB = b.issued ?? "";
  if (issuedA !== issuedB) return issuedA < issuedB ? -1 : 1;
  if (a.iat !== undefined && b.iat !== undefined && a.iat !== b.iat) return a.iat < b.iat ? -1 : 1;
  const ends = (expires: string | null) => expires === null ? Number.POSITIVE_INFINITY : Date.parse(expires);
  const endA = ends(a.expiresAt);
  const endB = ends(b.expiresAt);
  return endA === endB || (Number.isNaN(endA) && Number.isNaN(endB)) ? 0 : endA < endB ? -1 : 1;
}
export type LicenseOrder = Pick<Layer, "issued" | "iat" | "expiresAt">;

/** Off: a licence's `server` claim is carried, not checked. When it is switched on, a licence is refused only when this
 * server knows its own id and the licence names a different one; a licence that names none, or a server that does not
 * know its id, is never refused for it. */
const ENFORCE_LICENSE_SERVER = false;
export function licenseServerRefusal(licensed: string | undefined, own: string | undefined, enforce: boolean = ENFORCE_LICENSE_SERVER): string | null {
  if (!enforce || !licensed || !own || licensed === own) return null;
  return `the licence was issued for server ${licensed}, not this one`;
}

/** Saves the copy of the licence in force; false, and tried again at the next re-read, when that fails. */
async function keepCopy(dataDir: string, key: string, log: (line: string) => void): Promise<boolean> {
  unsaved = key;
  try {
    await writeLastGood(dataDir, key);
    if (unsaved === key) unsaved = null;
    return true;
  } catch (error) {
    note(`could not keep a copy of the licence: ${message(error)}`, log);
    return false;
  }
}

/** Whether `layer`, from license.last-good, is an automatic renewal of the licence installed by hand (license.key, or
 * OMB_LICENSE_KEY without a file), which stays as it was installed and is long expired from the second month on. A broken,
 * missing or unrelated one is not: then license.last-good stands in for it. Asked as of 1970, so expiry does not count. */
async function renewalOfInstalled(file: LicenseFileRead, layer: Layer): Promise<boolean> {
  const installed = file.state === "present" ? file.key : file.state === "absent" ? loaded!.envKey : undefined;
  if (!installed || !layer.refresh) return false;
  try {
    const first = layerSchema.parse(await loaded!.register!({ licenseKey: installed, graceDays: 0, now: 0 }));
    return first.refresh !== undefined && first.sub === layer.sub && (layer.sub !== undefined || first.customer === layer.customer) && issuedOrder(first, layer) < 0;
  } catch { return false; }
}

/** Every licence on offer (license.key, OMB_LICENSE_KEY, the kept copy), each verified by the layer; the one issued last
 * wins, and on a tie the file, then the environment. On a re-read (`keep`) a licence in force is never replaced by one
 * issued before it, nor dropped for a broken or missing file: it stays until its grace ends. */
async function grant(reads: { file: LicenseFileRead; lastGood: LicenseFileRead }, keep: boolean, log: (line: string) => void, renewal?: { key: string; presented: string }): Promise<EditionStatus> {
  const { dataDir, envKey, register } = loaded!;
  const now = Date.now();
  const active = keep && current.edition === "enterprise" && !expired(now) && held !== null;
  const problems: string[] = [];
  const offered: { key: string; source: LicenseSource }[] = [];
  for (const [read, source] of [[reads.file, "file"], [envKey ? { state: "present", key: envKey } as const : { state: "absent" } as const, "env"], [reads.lastGood, "last-good"]] as const) {
    if (read.state !== "absent") everOffered = true;
    if (read.state === "present") offered.push({ key: read.key, source });
    else if (read.state === "unreadable") problems.push(read.error);
  }
  if (renewal && held?.key === renewal.presented) offered.push({ key: renewal.key, source: "last-good" });
  const accepted: { key: string; source: LicenseSource; layer: Layer }[] = [];
  for (const candidate of offered) {
    try {
      // A layer that ignores graceDays refuses an expired key at startup.
      const layer = layerSchema.parse(await register!({ licenseKey: candidate.key, graceDays: LICENSE_GRACE_DAYS }));
      const refusal = licenseServerRefusal(layer.server, undefined);
      if (refusal) throw new Error(refusal);
      accepted.push({ ...candidate, layer });
    } catch (error) {
      problems.push(candidate.source === "env" ? message(error) : `the licence in ${licenseFilePath(dataDir!, candidate.source === "file" ? LICENSE_FILE : LAST_GOOD_FILE)} was refused: ${message(error)}`);
    }
  }
  const proofsOf = () => new Set([...accepted.map((candidate) => licenseStateProof(candidate.key)), ...(held ? [held.proof] : [])]);
  const best = accepted.reduce<(typeof accepted)[number] | undefined>((top, next) => !top || issuedOrder(next.layer, top.layer) > 0 ? next : top, undefined);
  const file = accepted.find((candidate) => candidate.source === "file");
  if (best && (!active || issuedOrder(best.layer, held!.layer) >= 0)) {
    const { layer } = best;
    const renewed = best.source === "last-good" && await renewalOfInstalled(reads.file, layer);
    const fileGone = active && held!.source === "file" && reads.file.state === "absent";
    current = { edition: "enterprise", customer: layer.customer, features: [...new Set(layer.features)].sort(), expiresAt: layer.expiresAt };
    held = { source: best.source, layer, proof: licenseStateProof(best.key), key: best.key, renewed };
    acceptedProofs = proofsOf();
    if (reads.file.state !== "absent" && best.source !== "file" && !renewed) {
      note(`${file ? `the licence in ${licenseFilePath(dataDir!)} was issued before the one in ${sourceName(best.source)}` : problems[0]}; using ${sourceName(best.source)} instead`, log);
    } else if (fileGone) note(`no licence in ${licenseFilePath(dataDir!)} any more; using ${sourceName(best.source)} instead`, log);
    else lastProblem = undefined;
    warnClock(layer, now, log);
    if (layer.warning && layerWarned !== held.proof) {
      layerWarned = held.proof;
      log(layer.warning);
    }
    if (dataDir) await keepCopy(dataDir, best.key, log);
    return current;
  }
  if (active) {
    acceptedProofs = proofsOf();
    held!.renewed = held!.source === "last-good" && await renewalOfInstalled(reads.file, held!.layer);
    // Only a save that failed is tried again: a copy deleted by hand, to remove the licence, is not put back.
    if (dataDir && unsaved === held!.key && (!await keepCopy(dataDir, unsaved, log) || held!.renewed)) return current;
    const why = held!.renewed ? `${licenseFilePath(dataDir!, LAST_GOOD_FILE)} no longer holds the renewed licence` : file && issuedOrder(file.layer, held!.layer) < 0 ? `the licence in ${licenseFilePath(dataDir!)} was issued before the one in force`
      : problems[0] ?? `no licence in ${licenseFilePath(dataDir!)} any more`;
    note(`${why}; keeping the licence in force until it expires`, log);
    return current;
  }
  if (!problems.length) return current;
  if (keep) note(`enterprise layer disabled: ${problems[0]}`, log);
  return oss(`enterprise layer disabled: ${problems[0]}`);
}

/** Once per licence: a clock more than a day before the issue date makes every expiry check wrong. */
function warnClock(layer: Layer, now: number, log: (line: string) => void) {
  if (!layer.issued || now >= Date.parse(layer.issued) - DAY_MS || clockWarned === layer.issued) return;
  clockWarned = layer.issued;
  log(`this server's clock says ${new Date(now).toISOString()}, before the licence was issued (${layer.issued}): set the clock right, or the licence's dates are judged wrongly`);
}

/** A re-read that has not finished after this long no longer holds up the next one. */
const REREAD_DEADLINE_MS = 30_000;
/** At most one "licence changed" line in this long. */
const CHANGE_LOG_GAP_MS = 10 * 60_000;

/** Reads the licence again (license-source.ts calls this hourly and when the file changes) and switches licensed
 * features on or off without a restart. Never throws; one re-read runs at a time, and a hung one stops blocking the
 * next after REREAD_DEADLINE_MS. */
export function refreshLicense(log: (line: string) => void = (line) => console.warn(line), renewal?: { key: string; presented: string }): Promise<EditionStatus> {
  const run = async (): Promise<EditionStatus> => {
    if (!loaded?.entry) return current;
    const reads = await readSources(loaded.dataDir);
    if (reads.file.state === "absent" && reads.lastGood.state === "absent" && !loaded.envKey && !(current.edition === "enterprise" && held)) return current;
    if (!loaded.register) {
      try {
        loaded.register = await importLayer(loaded.entry);
      } catch (error) {
        note(`enterprise layer disabled: ${message(error)}`, log);
        return current;
      }
      startRenewalHere(loaded.dataDir ? await keptRenewal(loaded.dataDir) : null);
    }
    // Which licence is in force, not where it was read from: the same licence kept or read again is no change.
    const before = JSON.stringify([current, held?.layer]);
    const status = await grant(reads, true, log, renewal);
    const now = Date.now();
    if (JSON.stringify([current, held?.layer]) !== before && status.edition === "enterprise" && now - lastChangeLog >= CHANGE_LOG_GAP_MS) {
      lastChangeLog = now;
      log(`licence changed: ${describeEdition(status)}`);
    }
    return status;
  };
  const next = rereading.then(run, run);
  rereading = Promise.race([next.catch(() => undefined), new Promise<void>((done) => setTimeout(done, REREAD_DEADLINE_MS).unref?.())]);
  return next.catch((error: unknown) => { log(`licence re-read failed: ${message(error)}`); return current; });
}

function expiryAt(): number | null {
  if (current.edition !== "enterprise" || !current.expiresAt) return null;
  const at = new Date(current.expiresAt).getTime();
  return Number.isFinite(at) ? at : null;
}

/** The grace of the licence in force, in days: LICENSE_GRACE_DAYS, or the licence's own shorter `graceDays` where automatic
 * renewal runs and has heard back in time (license-renewal.ts graceDaysAllowed). */
export function graceDaysInForce(): number {
  const days = held?.layer.graceDays;
  if (days === undefined || !held?.layer.refresh) return LICENSE_GRACE_DAYS;
  return graceDaysAllowed(expiryAt()) ? Math.min(days, LICENSE_GRACE_DAYS) : LICENSE_GRACE_DAYS;
}

/** When the grace of the licence in force ends (epoch ms), or null without an expiry. */
function graceEnd(): number | null {
  const at = expiryAt();
  return at === null ? null : at + graceDaysInForce() * DAY_MS;
}

/** A license expiring while the server runs stops granting when its grace ends, not at the next restart. */
function expired(now: number): boolean {
  const end = graceEnd();
  return end !== null && now >= end;
}

export function editionStatus(now: number = Date.now()): EditionStatus {
  const at = expiryAt();
  if (at === null) return current;
  if (expired(now)) {
    return {
      edition: "oss",
      features: [],
      notice: `enterprise layer disabled: ${keyName()} expired on ${current.expiresAt}; renew it to keep enterprise features`,
    };
  }
  const expiresInDays = Math.ceil((at - now) / DAY_MS);
  if (now < at) return { ...current, expiresInDays };
  const graceEndsAt = new Date(graceEnd()!).toISOString().slice(0, 10);
  return {
    ...current,
    expiresInDays,
    graceEndsAt,
    notice: `${keyName()} expired on ${current.expiresAt}; enterprise features keep working until ${graceEndsAt} while it is renewed`,
  };
}

/** The licence as the owner's Settings shows it (GET /api/license): never the key itself. `valid` while licensed features
 * work, grace included. `graceEndsAt` whenever the licence expires; `graceDaysLeft` only once it has expired: whole days
 * until the features stop, 0 after. `source`, `plan`, `seats` and `tenants` describe the last licence accepted, even once lapsed. */
export interface LicenseState {
  valid: boolean;
  source: LicenseSource | null;
  /** Only with source `last-good`, when that copy is an automatic renewal rather than a stand-in for a broken or missing file. */
  renewed?: true;
  customer: string | null;
  plan: string | null;
  seats: number | null;
  tenants: number | null;
  features: string[];
  expiresAt: string | null;
  expiresInDays: number | null;
  graceEndsAt: string | null;
  graceDaysLeft: number | null;
  notice: string | null;
  /** Only while the licence in force carries a `refresh` address (license-renewal.ts): when automatic renewal last asked
   * (ISO), what came of it (`renewed`, `current`, `refused`, `unreachable`, or `off` when OMB_LICENSE_REFRESH turns it off or
   * this server does not renew), and the refusal's reason or why it was unreachable. */
  refreshedAt?: string | null;
  refreshResult?: "renewed" | "current" | "refused" | "unreachable" | "off" | null;
  refreshDetail?: string | null;
}

export function licenseState(now: number = Date.now()): LicenseState {
  const status = editionStatus(now);
  const licensed = current.edition === "enterprise";
  const at = expiryAt();
  const graceEnds = graceEnd();
  return {
    valid: status.edition === "enterprise",
    source: licensed ? held?.source ?? null : null,
    ...(licensed && held?.renewed ? { renewed: true as const } : {}),
    customer: licensed ? current.customer ?? null : null,
    plan: licensed ? held?.layer.plan ?? null : null,
    seats: licensed ? held?.layer.seats ?? null : null,
    tenants: licensed ? held?.layer.tenants ?? null : null,
    features: status.features,
    expiresAt: licensed ? current.expiresAt ?? null : null,
    expiresInDays: at === null ? null : Math.ceil((at - now) / DAY_MS),
    graceEndsAt: graceEnds === null ? null : new Date(graceEnds).toISOString().slice(0, 10),
    graceDaysLeft: at === null || graceEnds === null || now < at ? null : Math.max(0, Math.ceil((graceEnds - now) / DAY_MS)),
    notice: status.notice ?? (status.edition === "enterprise" ? held?.layer.warning : undefined) ?? null,
    ...(licensed && held?.layer.refresh ? licenseRenewalState() : {}),
  };
}

/** The tenants the licence in force allows (grace included), as the layer's `allowedTenants` says; null: none beyond core's
 * one, as with no licence, no layer, a layer without it, or a licence past its grace. */
export function licensedTenants(now: number = Date.now()): number | null {
  if (!tenantAllowance || !held || current.edition !== "enterprise" || expired(now)) return null;
  const allowed = tenantAllowance(held.layer);
  return typeof allowed === "number" && Number.isSafeInteger(allowed) && allowed >= 1 ? allowed : null;
}

/** Whether this server reads licence files (a server install, or a server run from a checkout or npm), so has a licence
 * card and soft seats; false on a desktop, a Cloud home and a hosted workspace, which read OMB_LICENSE_KEY alone. */
export function licenseFilesUsed(): boolean {
  return Boolean(loaded?.dataDir);
}

/** Which licence `proof` (licenseStateProof) is of: the one in force, another this server accepted at its last read, or
 * none it knows. The MausBot connector presents it to read the licence state on a server where loopback is a service. */
export function licenseProofMatch(proof: string | undefined): "in-force" | "accepted" | null {
  if (!proof || !/^[0-9a-f]{64}$/.test(proof)) return null;
  const same = (known: string) => timingSafeEqual(Buffer.from(known), Buffer.from(proof));
  if (held && current.edition === "enterprise" && same(held.proof)) return "in-force";
  return [...acceptedProofs].some(same) ? "accepted" : null;
}

/** Whether this server has, or has had since it started, a licence on offer: license.key, OMB_LICENSE_KEY or the kept
 * copy, accepted or not. A server that never had one shows no licence card. */
export function licenseEverOffered(): boolean {
  return everOffered;
}

/** No countdown, grace date or operator notice for a non-admin session. */
export function editionForMembers(status: EditionStatus): EditionStatus {
  const { expiresInDays: _days, graceEndsAt: _grace, notice: _notice, ...shared } = status;
  return shared;
}

/** Core feature gates ask only this; unknown ids are never granted. */
export function entitled(feature: string, now: number = Date.now()): boolean {
  return !expired(now) && current.features.includes(feature);
}

/** Whether the licence in force renews itself, is on time and is saved: then neither the start log nor Settings mentions its
 * expiry. Otherwise both do, as for a licence installed by hand. */
function renewingQuietly(now: number): boolean {
  const at = expiryAt();
  return at !== null && Boolean(held?.layer.refresh) && unsaved === null && renewalOnTime(at, held!.layer.graceDays, now);
}

export function licenseWarning(status: EditionStatus, now: number = Date.now()): string | null {
  if (renewingQuietly(now)) return null;
  if (status.edition !== "enterprise" || !status.expiresAt || status.expiresInDays === undefined) return null;
  if (status.graceEndsAt) {
    return `${keyName()} expired on ${status.expiresAt}; enterprise features keep working until ${status.graceEndsAt} — renew the key before then`;
  }
  if (status.expiresInDays > LICENSE_WARN_DAYS) return null;
  const days = status.expiresInDays === 1 ? "1 day" : `${status.expiresInDays} days`;
  return `${keyName()} expires on ${status.expiresAt} (in ${days}); renew it before then to keep enterprise features`;
}

export function describeEdition(status: EditionStatus): string {
  if (status.edition === "enterprise") {
    const until = status.expiresAt ? ` until ${status.expiresAt}` : "";
    return `openmausbot enterprise edition for ${status.customer}${until}: ${status.features.join(", ") || "no features"}`;
  }
  return `openmausbot open-source edition${status.notice ? ` (${status.notice})` : ""}`;
}

/** The edition as Settings shows it: a licence block only while an Enterprise licence is near or past expiry, and not while it
 * renews itself on time. */
export function editionForSettings(status: EditionStatus, now: number = Date.now()) {
  const expiring = status.edition === "enterprise" && status.expiresAt && status.expiresInDays !== undefined &&
    (status.graceEndsAt !== undefined || status.expiresInDays <= LICENSE_WARN_DAYS) && !renewingQuietly(now);
  return {
    edition: status.edition,
    features: status.features,
    ...(expiring ? { license: { expiresAt: status.expiresAt!, expiresInDays: status.expiresInDays!, ...(status.graceEndsAt ? { graceEndsAt: status.graceEndsAt } : {}) } } : {}),
  };
}
