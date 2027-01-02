// Bitwarden in the Vault, through its own command line tool (bitwarden-cli.ts). Its logins and secrets join the Vault's
// list by name and site only; every value is read from Bitwarden at the moment a bot uses it and never kept. The
// session key lives in this process's memory alone. Bitwarden has no per-collection bots here: the account's own
// collections are the boundary, so its items are for every bot.
import { join } from "node:path";

import { loginUsableBy, type BitwardenCredentials, type BitwardenEmptySummary, type BitwardenStatus, type LoginPlace } from "../../shared/logins.ts";
import type { LinkedSecret } from "../../shared/vault.ts";
import type { FillCandidate } from "../login-fill.ts";
import type { VaultProviderFailure } from "../onepassword.ts";
import { parseTotpKey, totpCode } from "../totp.ts";
import type { LinkedItem, LinkedValue, VaultProvider } from "../vault/providers.ts";
import { BitwardenCliUnavailable, bitwardenRunner, forgetBitwardenAppData, installBitwardenCli, type BwResult, type BwRun } from "./bitwarden-cli.ts";
import { bitwardenItemMatches, bitwardenLoginDisposition, bitwardenLoginPlaces, bitwardenPlaceForPage, bitwardenUriRules, type BitwardenUriRule } from "./bitwarden-uri-match.ts";

const ID_PREFIX = "bitwarden:";
const STALE_MS = 10 * 60_000;
/** Fills close together share one vault sync and listing. */
const FILL_FRESH_MS = 5_000;
/** `bw sync` asks Bitwarden's server for the whole vault, so it runs at most this often. */
const SYNC_EVERY_MS = 60_000;
const MAX_ITEMS = 1_000;
const FIELDS_MAX = 20;
const LOGIN = 1;
const SECURE_NOTE = 2;
/** What a reference may name besides a custom field: Bitwarden's own fields of an item. */
const BUILT_IN = ["password", "username", "totp", "notes"] as const;
type BuiltIn = typeof BUILT_IN[number];
const DEFAULT_SERVER = "https://vault.bitwarden.com";

interface BwField { name?: string | null; value?: string | null; type?: number }
interface BwItem {
  id: string; name?: string | null; type: number; notes?: string | null; fields?: BwField[] | null; deletedDate?: string | null;
  login?: { uris?: Array<{ uri?: string | null; match?: number | null }> | null; username?: string | null; password?: string | null; totp?: string | null } | null;
}

const isTrashed = (item: BwItem): boolean => typeof item.deletedDate === "string" && item.deletedDate.trim().length > 0;

/** One item, without a single value: what its name and a reference may read. */
interface ItemEntry {
  itemId: string;
  name: string;
  type: number;
  /** Custom fields by name, never one named like a built-in field (a reference reads the built-in). */
  custom: string[];
  /** The custom field the item's name alone reads. */
  main?: string;
  has: Record<BuiltIn, boolean>;
}

interface LoginEntry extends LoginPlace { id: string; itemId: string; username: string; hasTotp: boolean; uris: BitwardenUriRule[]; listed: boolean }

export const BITWARDEN_WRONG_PASSWORD = "Bitwarden did not accept the master password. Check it and connect again.";
export const BITWARDEN_BAD_KEY = "Bitwarden did not accept the API key. Copy client_id and client_secret again in Bitwarden's Account settings → Security → Keys → View API key, then connect again.";
const TIMEOUT = "Bitwarden did not answer in time. Try again in a moment.";
const LIMITED = "Bitwarden is limiting requests right now. Try again in a few minutes.";
const LOCKED = "Bitwarden stayed locked. Connect it again with the master password.";
const UNREADABLE = "Bitwarden could not be read. Try again, or connect it again.";
/** The tool could not be put in place on this computer. Its own reason names the download, never the account. */
const MISSING_TOOL = "Bitwarden's command line tool is missing on this computer. Connect again to set it up.";
const unreachable = (host: string) => `Could not reach the Bitwarden server at ${host}. Check the address and the internet connection, then try again.`;

/** Words for the person and a fixed class for the Admin's report; never what the tool printed. */
export class BitwardenProblem extends Error {
  readonly failure: VaultProviderFailure;
  /** The session ended or the account was signed out: unlocking again may fix it. */
  readonly relock: boolean;
  /** The item is not in the vault the account sees. */
  readonly gone: boolean;
  constructor(message: string, failure: VaultProviderFailure, options: { relock?: boolean; gone?: boolean } = {}) {
    super(message);
    this.name = "BitwardenProblem";
    this.failure = failure;
    this.relock = options.relock ?? false;
    this.gone = options.gone ?? false;
  }
}

export function bitwardenProblem(result: Pick<BwResult, "code" | "stdout" | "stderr" | "timedOut">, host: string): BitwardenProblem {
  // The tool's output is only ever read to decide which known problem this is. It is
  // matched against, never carried into a message, so no branch can hand it to the person.
  const printed = `${result.stderr}\n${result.stdout}`;
  if (result.timedOut) return new BitwardenProblem(TIMEOUT, "cant-connect");
  if (result.code === 127) return new BitwardenProblem(MISSING_TOOL, "unavailable");
  if (/invalid master password/iu.test(printed)) return new BitwardenProblem(BITWARDEN_WRONG_PASSWORD, "refused");
  if (/client_id or client_secret|invalid_client|invalid client/iu.test(printed)) return new BitwardenProblem(BITWARDEN_BAD_KEY, "refused");
  if (/vault is locked|not logged in|unauthenticated|\bmaster password\s*:/iu.test(printed)) return new BitwardenProblem(LOCKED, "unreadable", { relock: true });
  if (/^\s*not found\.?\s*$/imu.test(printed)) return new BitwardenProblem("That item is no longer in Bitwarden.", "unreadable", { gone: true });
  if (/too many requests|rate limit|\b429\b/iu.test(printed)) return new BitwardenProblem(LIMITED, "rate-limited");
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|fetch failed|ETIMEDOUT|ECONNRESET|socket hang up|network|certificate|UNABLE_TO_VERIFY/iu.test(printed)) {
    return new BitwardenProblem(unreachable(host), "cant-connect");
  }
  return new BitwardenProblem(UNREADABLE, "unreadable");
}

/** A Bitwarden reference, `bw://<item id or name>[/<field>]`: the field is password, username, totp, notes or a custom
 * field's name. Null for anything else. */
export function parseBitwardenReference(reference: string): { item: string; field?: string } | null {
  const match = /^bw:\/\/([^/?#]+)(?:\/([^/?#]+))?$/u.exec(reference.trim());
  if (!match) return null;
  return { item: match[1]!.trim(), ...(match[2] ? { field: match[2].trim() } : {}) };
}

/** An https address with no path, query or credentials; null for anything else. */
export function bitwardenServerUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
  } catch {
    return null;
  }
}

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const hostOf = (serverUrl: string) => { try { return new URL(serverUrl).host; } catch { return serverUrl; } };
const credentialKey = (credentials: BitwardenCredentials) => `${credentials.serverUrl}\0${credentials.clientId}`;
const sameCredentials = (a: BitwardenCredentials | null, b: BitwardenCredentials) =>
  a !== null && a.serverUrl === b.serverUrl && a.clientId === b.clientId && a.clientSecret === b.clientSecret && a.password === b.password;

function problemOf(error: unknown): BitwardenProblem {
  return error instanceof BitwardenProblem ? error
    : error instanceof BitwardenCliUnavailable ? new BitwardenProblem(MISSING_TOOL, "unavailable")
    : new BitwardenProblem(UNREADABLE, "unavailable");
}

function entryOf(item: BwItem): ItemEntry {
  const usable = (item.fields ?? []).filter((field) => field.name?.trim() && field.value && (field.type ?? 0) <= 2);
  const custom: string[] = [];
  for (const field of usable) {
    const name = field.name!.trim();
    if (!BUILT_IN.some((one) => sameText(one, name)) && !custom.some((one) => sameText(one, name)) && custom.length < FIELDS_MAX) custom.push(name);
  }
  const hidden = usable.find((field) => field.type === 1 && custom.includes(field.name!.trim()));
  const notes = Boolean(item.notes?.trim());
  const main = item.type === SECURE_NOTE && notes ? undefined : (hidden?.name?.trim() ?? custom[0]);
  return {
    itemId: item.id, name: item.name?.trim() || "Untitled", type: item.type, custom, ...(main ? { main } : {}),
    has: { password: Boolean(item.login?.password), username: Boolean(item.login?.username), totp: Boolean(item.login?.totp), notes },
  };
}

/** Whether the item's name alone reads something: a Secure Note's text, or a custom field. */
const listedAsSecret = (entry: ItemEntry) => (entry.type === SECURE_NOTE && entry.has.notes) || entry.main !== undefined;

function valueOf(item: BwItem, entry: ItemEntry, field: string | undefined, now: number): string | undefined {
  if (!field) {
    const own = item.type === SECURE_NOTE && item.notes?.trim() ? item.notes : customValue(item, entry.main);
    if (entry.main !== undefined) return own;
    // A login has no custom field of its own to read: its name reads the password, like `bw://<name>` does.
    return own ?? (item.type === LOGIN ? item.login?.password ?? undefined : undefined);
  }
  const builtIn = BUILT_IN.find((one) => sameText(one, field));
  if (builtIn === "password") return item.login?.password ?? undefined;
  if (builtIn === "username") return item.login?.username ?? undefined;
  if (builtIn === "notes") return item.notes ?? undefined;
  if (builtIn === "totp") {
    const key = parseTotpKey(item.login?.totp);
    return key ? totpCode(key, now) : undefined;
  }
  return customValue(item, field);
}

function customValue(item: BwItem, name: string | undefined): string | undefined {
  if (!name) return undefined;
  return (item.fields ?? []).find((field) => field.name && sameText(field.name, name) && field.value)?.value ?? undefined;
}

export class BitwardenLogins implements VaultProvider {
  readonly id = "bitwarden";
  readonly label = "Bitwarden";
  private readonly credentials: () => BitwardenCredentials | null;
  private readonly run: BwRun;
  private readonly now: () => number;
  private readonly forgetAppData: () => void;
  private session: { key: string; credentials: string } | null = null;
  /** The client_id the tool is signed in with; null once signed out, or when this process has not signed it in yet. */
  private signedInAs: string | null = null;
  private unlocking: Promise<string> | null = null;
  private account: string | undefined;
  private logins: LoginEntry[] = [];
  private entries = new Map<string, ItemEntry>();
  /** Logins that filled no site — an empty or non-http(s) URI list — so they list as secrets, not nowhere. */
  private unplaced = new Set<string>();
  private refreshedAt: number | null = null;
  private fillCheckedAt: number | null = null;
  private syncedAt: number | null = null;
  private syncChain: Promise<void> = Promise.resolve();
  private syncing: { credentials: string; generation: number; run: Promise<void> } | null = null;
  private fillSyncFailed: { at: number; error: BitwardenProblem; credentials: string; generation: number } | null = null;
  private emptySummary: BitwardenEmptySummary | undefined;
  private error: BitwardenProblem | undefined;
  private refreshing: { forceCli: boolean; run: Promise<BitwardenStatus> } | null = null;
  /** Bumped on disconnect, clear, or a new connection so in-flight reads from an earlier connection are ignored. */
  private generation = 0;
  private readonly lastUsed = new Map<string, number>();

  constructor(options: { credentials: () => BitwardenCredentials | null; run: BwRun; now?: () => number; forgetAppData?: () => void }) {
    this.credentials = options.credentials;
    this.run = options.run;
    this.now = options.now ?? Date.now;
    this.forgetAppData = options.forgetAppData ?? (() => {});
  }

  status(): BitwardenStatus {
    const credentials = this.credentials();
    if (!credentials) return { connected: false };
    const count = this.logins.filter((entry) => entry.listed).length + this.listedSecrets().length;
    return {
      connected: true, server: hostOf(credentials.serverUrl), ...(this.account ? { account: this.account } : {}),
      items: count,
      ...(count === 0 && !this.error && this.emptySummary ? { empty: this.emptySummary } : {}),
      ...(this.error ? { error: this.error.message } : {}),
    };
  }

  /** Why it is not working, as the Admin's report says it. */
  failure(): VaultProviderFailure | undefined {
    return this.credentials() ? this.error?.failure : undefined;
  }

  refresh(candidate?: BitwardenCredentials): Promise<BitwardenStatus> {
    return this.reload({ candidate, forceCli: true });
  }

  private reload({ candidate, forceCli }: { candidate?: BitwardenCredentials; forceCli: boolean }): Promise<BitwardenStatus> {
    if (!candidate && this.refreshing && (!forceCli || this.refreshing.forceCli)) return this.refreshing.run;
    if (candidate) return this.load(candidate, forceCli);
    const generation = this.generation;
    const load = () => generation === this.generation ? this.load(undefined, forceCli) : this.status();
    // Wait for the prior list operation too, so stale results cannot overwrite a manual refresh.
    const pending = this.refreshing ? this.refreshing.run.then(load, load) : this.load(undefined, forceCli);
    const run = pending.finally(() => { if (this.refreshing?.run === run) this.refreshing = null; });
    this.refreshing = { forceCli, run };
    return run;
  }

  async fresh(): Promise<void> {
    if (!this.credentials()) return;
    if (this.refreshedAt === null || this.now() - this.refreshedAt > STALE_MS) await this.reload({ forceCli: false });
  }

  async freshForFill(): Promise<void> {
    const credentials = this.credentials();
    if (!credentials) return;
    const generation = this.generation;
    if (this.refreshing) {
      await this.refreshing.run;
      if (this.error && generation === this.generation && sameCredentials(this.credentials(), credentials)) this.fillCheckedAt = this.now();
      return;
    }
    if (this.refreshedAt !== null && this.now() - this.refreshedAt < FILL_FRESH_MS) return;
    if (this.fillCheckedAt !== null && this.now() - this.fillCheckedAt < FILL_FRESH_MS) return;
    await this.reload({ forceCli: false });
    if (generation === this.generation && sameCredentials(this.credentials(), credentials)) this.fillCheckedAt = this.now();
  }

  /** Signs the tool out and forgets its settings folder: the account's cached vault goes with it. */
  async disconnect(): Promise<void> {
    this.generation++;
    if (this.signedInAs !== null || this.session) await this.run(["logout"]).catch(() => null);
    this.clear();
    this.signedInAs = null;
    this.forgetAppData();
  }

  clear(): void {
    this.generation++;
    this.refreshing = null;
    this.unlocking = null;
    this.session = null;
    this.account = undefined;
    this.logins = [];
    this.entries = new Map();
    this.unplaced = new Set();
    this.refreshedAt = null;
    this.fillCheckedAt = null;
    this.syncedAt = null;
    this.syncing = null;
    this.fillSyncFailed = null;
    this.emptySummary = undefined;
    this.error = undefined;
    this.lastUsed.clear();
  }

  private async load(candidate?: BitwardenCredentials, forceCli = true): Promise<BitwardenStatus> {
    const credentials = candidate ?? this.credentials();
    if (!credentials) { this.clear(); return this.status(); }
    const generation = candidate ? ++this.generation : this.generation;
    if (candidate) {
      this.refreshing = null;
      this.unlocking = null;
      this.session = null;
      this.syncing = null;
      this.syncedAt = null;
      this.fillCheckedAt = null;
      this.fillSyncFailed = null;
    }
    const active = () => generation === this.generation && (Boolean(candidate) || sameCredentials(this.credentials(), credentials));
    try {
      if (candidate) await this.unlock(candidate, true);
      if (!active()) {
        if (candidate) throw new BitwardenProblem(UNREADABLE, "unavailable");
        return this.status();
      }
      await this.sync(credentials, { force: true, forceCli });
      if (!active()) {
        if (candidate) throw new BitwardenProblem(UNREADABLE, "unavailable");
        return this.status();
      }
      // Every value in this answer is dropped here and read again when a bot uses it.
      const listed = JSON.parse(await this.call(credentials, ["list", "items"])) as unknown;
      if (!Array.isArray(listed)) throw new BitwardenProblem(UNREADABLE, "unreadable");
      const activeItems = (listed as BwItem[]).filter((item) => item !== null && typeof item === "object" && typeof item.id === "string" && !isTrashed(item));
      const items = activeItems.filter((item) => item.type === LOGIN || item.type === SECURE_NOTE).slice(0, MAX_ITEMS);
      const logins: LoginEntry[] = [];
      const entries = new Map<string, ItemEntry>();
      const unplaced = new Set<string>();
      for (const item of items) {
        const entry = entryOf(item);
        entries.set(item.id, entry);
        if (item.type !== LOGIN || !item.login?.password) continue;
        const rules = bitwardenUriRules(item.login.uris);
        const disposition = bitwardenLoginDisposition(rules);
        if (disposition === "unplaced") { unplaced.add(item.id); continue; }
        if (disposition !== "login") continue;
        const username = item.login.username ?? "";
        const hasTotp = Boolean(parseTotpKey(item.login.totp));
        const places = bitwardenLoginPlaces(rules);
        if (places.length === 0) {
          // A secret of this item is `bitwarden:<item id>`, so a login with no host keeps a suffix.
          logins.push({ id: `${ID_PREFIX}${item.id}:uri`, itemId: item.id, site: "", hosts: [], exactHost: true, username, hasTotp, uris: rules, listed: false });
          continue;
        }
        for (const place of places) {
          logins.push({ id: `${ID_PREFIX}${item.id}:${place.site}`, itemId: item.id, ...place, username, hasTotp, uris: rules, listed: true });
        }
      }
      if (!active()) {
        if (candidate) throw new BitwardenProblem(UNREADABLE, "unavailable");
        return this.status();
      }
      const listedCount = logins.filter((entry) => entry.listed).length
        + [...entries.values()].filter((entry) => listedAsSecret(entry) || unplaced.has(entry.itemId)).length;
      this.logins = logins.sort((a, b) => a.site.localeCompare(b.site) || a.username.localeCompare(b.username));
      this.entries = entries;
      this.unplaced = unplaced;
      this.emptySummary = listedCount === 0
        ? {
            total: activeItems.length,
            hiddenPasswords: activeItems.filter((item) => item.type === LOGIN && !item.login?.password).length,
          }
        : undefined;
      this.refreshedAt = this.now();
      this.error = undefined;
      return this.status();
    } catch (error) {
      // A failure this code does not recognise says only that the vault could not be read.
      // Its own message may carry the tool's output, and that output can name the client's
      // secret, so it never becomes the message the person reads. The one exception is the
      // tool failing to install, whose own message names the download and never the account.
      const problem = problemOf(error);
      if (candidate) throw problem;
      if (active()) {
        this.error = problem;
        this.fillSyncFailed = { at: this.now(), error: problem, credentials: credentialKey(credentials), generation };
      }
      return this.status();
    }
  }

  /** Signs in with the API key when the tool is signed out (or signed in elsewhere), then unlocks with the master password.
   * `again`: a new connection, so whatever account the tool holds is signed out first. */
  private unlock(credentials: BitwardenCredentials, again = false): Promise<string> {
    if (!again && this.unlocking) return this.unlocking;
    const running = this.unlockNow(credentials, again).finally(() => { if (this.unlocking === running) this.unlocking = null; });
    this.unlocking = running;
    return running;
  }

  private async unlockNow(credentials: BitwardenCredentials, again: boolean): Promise<string> {
    const generation = this.generation;
    const host = hostOf(credentials.serverUrl);
    const check = (result: BwResult) => { if (result.code !== 0 || result.timedOut) throw bitwardenProblem(result, host); return result.stdout; };
    const ensureCurrent = () => {
      if (generation !== this.generation) throw new BitwardenProblem(UNREADABLE, "unavailable");
    };
    for (let attempt = 0; ; attempt++) {
      ensureCurrent();
      const before = this.statusOf(check(await this.run(["status"])));
      ensureCurrent();
      let signedOut = before.status === "unauthenticated";
      const server = bitwardenServerUrl(before.serverUrl ?? DEFAULT_SERVER);
      const elsewhere = server !== bitwardenServerUrl(credentials.serverUrl) || (this.signedInAs !== null && this.signedInAs !== credentials.clientId);
      if (!signedOut && ((again && attempt === 0) || elsewhere)) {
        await this.run(["logout"]);
        if (generation === this.generation) {
          this.signedInAs = null;
          this.syncedAt = null;
          this.fillCheckedAt = null;
          this.fillSyncFailed = null;
        }
        signedOut = true;
      }
      if (signedOut) {
        ensureCurrent();
        check(await this.run(["config", "server", credentials.serverUrl]));
        ensureCurrent();
        check(await this.run(["login", "--apikey"], { BW_CLIENTID: credentials.clientId, BW_CLIENTSECRET: credentials.clientSecret }));
        if (generation === this.generation) this.signedInAs = credentials.clientId;
      }
      ensureCurrent();
      const key = check(await this.run(["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], { BW_PASSWORD: credentials.password })).trim();
      if (!key) throw new BitwardenProblem(LOCKED, "unreadable");
      const after = await this.run(["status"], { BW_SESSION: key });
      if (after.code === 0) {
        const info = this.statusOf(after.stdout);
        if (info.status === "locked" || info.status === "unauthenticated") {
          if (attempt === 0) continue;
          throw new BitwardenProblem(LOCKED, "unreadable", { relock: true });
        }
        if (generation === this.generation) this.account = info.userEmail ?? undefined;
      }
      if (generation === this.generation) {
        this.session = { key, credentials: credentialKey(credentials) };
        this.signedInAs = credentials.clientId;
      }
      return key;
    }
  }

  private statusOf(text: string): { status?: string; serverUrl?: string | null; userEmail?: string | null } {
    try { return JSON.parse(text) as { status?: string; serverUrl?: string | null; userEmail?: string | null }; }
    catch { return {}; }
  }

  /** One call with the session, unlocking again once if the session ended. */
  private async call(credentials: BitwardenCredentials, args: string[]): Promise<string> {
    const generation = this.generation;
    for (let attempt = 0; ; attempt++) {
      const key = this.session?.credentials === credentialKey(credentials) ? this.session.key : await this.unlock(credentials);
      if (generation !== this.generation) throw new BitwardenProblem(UNREADABLE, "unavailable");
      const result = await this.run(args, { BW_SESSION: key });
      // `bw` under BW_NOINTERACTION can exit 0 with empty stdout when the session relocked.
      const emptyRelock = result.code === 0 && !result.timedOut && !result.stdout.trim() && (args[0] === "list" || args[0] === "get");
      if (result.code === 0 && !result.timedOut && !emptyRelock) return result.stdout;
      const problem = emptyRelock
        ? new BitwardenProblem(LOCKED, "unreadable", { relock: true })
        : bitwardenProblem(result, hostOf(credentials.serverUrl));
      if (!problem.relock || attempt > 0) throw problem;
      if (generation !== this.generation) throw new BitwardenProblem(UNREADABLE, "unavailable");
      this.session = null;
    }
  }

  private sync(credentials: BitwardenCredentials, options: { force?: boolean; forceCli?: boolean; maxAgeMs?: number } = {}): Promise<void> {
    const maxAgeMs = options.maxAgeMs ?? SYNC_EVERY_MS;
    const key = credentialKey(credentials);
    const generation = this.generation;
    if (!options.force && this.syncedAt !== null && this.now() - this.syncedAt < maxAgeMs) return Promise.resolve();
    if (!options.force && this.fillSyncFailed !== null
      && this.fillSyncFailed.credentials === key
      && this.fillSyncFailed.generation === generation
      && this.now() - this.fillSyncFailed.at < Math.min(maxAgeMs, FILL_FRESH_MS)) {
      return Promise.reject(this.fillSyncFailed.error);
    }
    if (!options.force && this.syncing?.credentials === key && this.syncing.generation === generation) return this.syncing.run;
    const prior = this.syncChain;
    const syncArgs = options.forceCli ? ["sync", "--force"] : ["sync"];
    const run = prior
      .then(() => { if (generation === this.generation) return this.call(credentials, syncArgs); })
      .then(() => {
        if (generation === this.generation) {
          this.syncedAt = this.now();
          this.fillSyncFailed = null;
        }
      }, (error) => {
        const problem = problemOf(error);
        if (generation === this.generation && sameCredentials(this.credentials(), credentials)) {
          this.fillSyncFailed = { at: this.now(), error: problem, credentials: key, generation };
        }
        throw problem;
      })
      .finally(() => { if (this.syncing?.run === run) this.syncing = null; });
    this.syncChain = run.catch(() => {});
    this.syncing = { credentials: key, generation, run };
    return run;
  }

  private async item(itemId: string, maxSyncAgeMs: number = SYNC_EVERY_MS): Promise<BwItem | null> {
    const credentials = this.credentials();
    if (!credentials) return null;
    const generation = this.generation;
    let found: BwItem;
    try {
      await this.sync(credentials, { maxAgeMs: maxSyncAgeMs });
      if (generation !== this.generation || !sameCredentials(this.credentials(), credentials)) return null;
      found = JSON.parse(await this.call(credentials, ["get", "item", itemId])) as BwItem;
    } catch (error) {
      if ((error instanceof BitwardenProblem && error.gone) || error instanceof SyntaxError) return null;
      throw problemOf(error);
    }
    // Security: an item read before the account was disconnected or replaced, or moved to trash, is dropped.
    return generation === this.generation && sameCredentials(this.credentials(), credentials) && !isTrashed(found) ? found : null;
  }

  private async readLogin(itemId: string, pageUrl: string) {
    const item = await this.item(itemId, FILL_FRESH_MS);
    if (!item || item.type !== LOGIN || !item.login?.password) {
      throw new Error(`This login is no longer in ${this.label}, or has no password there.`);
    }
    const rules = bitwardenUriRules(item.login.uris);
    const place = bitwardenLoginDisposition(rules) === "login" ? bitwardenPlaceForPage(rules, pageUrl) : null;
    return { place, rules, username: item.login.username ?? "", secrets: { password: item.login.password, totp: parseTotpKey(item.login.totp) } };
  }

  private secretOf(entry: ItemEntry): LinkedSecret {
    const used = this.lastUsed.get(entry.itemId);
    return { id: `${ID_PREFIX}${entry.itemId}`, name: entry.name, fields: entry.custom.filter((name) => name !== entry.main), source: "linked", provider: this.id,
      bots: "all", readOnly: true, ...(used === undefined ? {} : { lastUsedAt: used }) };
  }

  items(): LinkedItem[] {
    if (!this.credentials()) return [];
    return [
      ...this.logins.filter((entry) => entry.listed).map((entry): LinkedItem => {
        const used = this.lastUsed.get(entry.itemId);
        return { kind: "login", id: entry.id, site: entry.site, hosts: [...entry.hosts], exactHost: entry.exactHost, username: entry.username, hasTotp: entry.hasTotp,
          source: "bitwarden", bots: "all", createdAt: 0, ...(used === undefined ? {} : { lastUsedAt: used }) };
      }),
      ...this.listedSecrets().sort((a, b) => a.name.localeCompare(b.name)).map((entry): LinkedItem => ({ kind: "secret", ...this.secretOf(entry) })),
    ];
  }

  hasAutofillLogins(): boolean {
    return Boolean(this.credentials()) && this.logins.length > 0;
  }

  candidatesForPage(pageUrl: string, bots: string | readonly string[]): FillCandidate[] {
    if (!this.credentials() || !loginUsableBy({ bots: "all" }, bots)) return [];
    const seen = new Set<string>();
    const found: FillCandidate[] = [];
    for (const entry of this.logins) {
      if (seen.has(entry.itemId)) continue;
      const place = bitwardenPlaceForPage(entry.uris, pageUrl);
      if (!place) continue;
      seen.add(entry.itemId);
      const uris = entry.uris;
      const readSecrets = async () => {
        const live = await this.readLogin(entry.itemId, pageUrl);
        if (!live.place) throw new Error(`This login in ${this.label} does not match this page.`);
        return live.secrets;
      };
      found.push({
        id: entry.id, site: place.site, hosts: [...place.hosts], exactHost: place.exactHost, username: entry.username, source: "bitwarden", bots: "all",
        acceptsPage: (url) => bitwardenItemMatches(uris, url),
        prepare: async (url) => {
          const credentials = this.credentials();
          const generation = this.generation;
          if (!credentials) throw new Error(`This login is no longer in ${this.label}, or has no password there.`);
          const live = await this.readLogin(entry.itemId, url);
          if (!live.place) return null;
          const login: FillCandidate = {
            id: entry.id, site: live.place.site, hosts: [...live.place.hosts], exactHost: live.place.exactHost, username: live.username, source: "bitwarden", bots: "all",
            acceptsPage: (next) => bitwardenItemMatches(live.rules, next),
            revalidate: () => generation === this.generation && sameCredentials(this.credentials(), credentials)
              ? null
              : `This login is no longer in ${this.label}, or has no password there.`,
            secrets: readSecrets,
          };
          return { login, secrets: live.secrets };
        },
        secrets: readSecrets,
      });
    }
    return found;
  }

  /** The entries the list shows as secrets: a name reads a Secure Note's text or a custom field — or, for a login
   * that filled no site, its password. */
  private listedSecrets(): ItemEntry[] {
    return [...this.entries.values()].filter((entry) => listedAsSecret(entry) || this.unplaced.has(entry.itemId));
  }

  /** The item a `bw://` reference names, by id or by name: null for one that names no item, more than one (two items of
   * the same name), or a field the item does not have. */
  resolve(reference: string): { secret: LinkedSecret; field: string } | null {
    const ref = this.credentials() ? parseBitwardenReference(reference) : null;
    if (!ref) return null;
    const all = [...this.entries.values()];
    const byId = all.filter((entry) => entry.itemId === ref.item);
    const found = byId.length ? byId : all.filter((entry) => sameText(entry.name, ref.item));
    if (found.length !== 1) return null;
    const entry = found[0]!;
    const asked = ref.field ?? (entry.type === LOGIN ? "password" : "notes");
    const builtIn = BUILT_IN.find((one) => sameText(one, asked));
    if (builtIn) return entry.has[builtIn] ? { secret: this.secretOf(entry), field: builtIn } : null;
    const custom = entry.custom.find((name) => sameText(name, asked));
    return custom ? { secret: this.secretOf(entry), field: custom } : null;
  }

  async read(itemId: string, field?: string): Promise<LinkedValue> {
    const login = this.logins.find((entry) => entry.id === itemId);
    if (login) {
      const item = await this.item(login.itemId);
      if (!item?.login?.password) return {};
      return { password: item.login.password, totp: parseTotpKey(item.login.totp) };
    }
    const id = itemId.startsWith(ID_PREFIX) ? itemId.slice(ID_PREFIX.length) : "";
    const entry = this.entries.get(id);
    if (!entry) return {};
    const item = await this.item(id);
    const value = item ? valueOf(item, entry, field, this.now()) : undefined;
    return value ? { value } : {};
  }

  markUsed(id: string): void {
    const itemId = this.logins.find((entry) => entry.id === id)?.itemId ?? (id.startsWith(ID_PREFIX) ? id.slice(ID_PREFIX.length).split(":", 1)[0]! : "");
    if (this.entries.has(itemId)) this.lastUsed.set(itemId, this.now());
  }
}

/** Bitwarden for this server: the tool is fetched into `<data>/tools/bitwarden` the first time it is needed, and keeps
 * its own settings and the account's encrypted copy of the vault beside it, which no backup or move carries. */
export function createBitwardenVault(options: { dataDir: string; credentials: () => BitwardenCredentials | null }): BitwardenLogins {
  const appDataDir = join(options.dataDir, "tools", "bitwarden", "account");
  const vault = new BitwardenLogins({
    credentials: options.credentials,
    run: bitwardenRunner({ executable: () => installBitwardenCli({ dataDir: options.dataDir }), appDataDir }),
    forgetAppData: () => forgetBitwardenAppData(appDataDir),
  });
  if (options.credentials()) void vault.refresh();
  return vault;
}
