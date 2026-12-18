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
import { bitwardenItemMatches, bitwardenLoginDisposition, bitwardenLoginPlaces, bitwardenPlaceForPage, bitwardenUriRules, type BitwardenLoginDisposition, type BitwardenUriPlace, type BitwardenUriRule } from "./bitwarden-uri-match.ts";

const ID_PREFIX = "bitwarden:";
const STALE_MS = 10 * 60_000;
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

const nameKey = (value: string) => value.trim().toLowerCase();
const sameText = (a: string, b: string) => nameKey(a) === nameKey(b);
const hostOf = (serverUrl: string) => { try { return new URL(serverUrl).host; } catch { return serverUrl; } };
const credentialKey = (credentials: BitwardenCredentials) => `${credentials.serverUrl}\0${credentials.clientId}`;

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

type ListPriority = "primary" | "unplacedLogin" | "matchingLogin" | "other";

function listPriority(disposition: BitwardenLoginDisposition, hasPlaces: boolean, entry: ItemEntry): ListPriority {
  if ((disposition === "login" && hasPlaces) || listedAsSecret(entry)) return "primary";
  if (disposition === "unplaced") return "unplacedLogin";
  if (disposition === "login") return "matchingLogin";
  return "other";
}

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
  private session: { key: string; credentials: string; hasAccount: boolean; account?: string } | null = null;
  /** The client_id the tool is signed in with; null once signed out, or when this process has not signed it in yet. */
  private signedInAs: string | null = null;
  private unlocking: { credentials: string; generation: number; promise: Promise<string> } | null = null;
  private connecting: number | null = null;
  private disconnecting: Promise<void> | null = null;
  private account: string | undefined;
  private logins: LoginEntry[] = [];
  private entries = new Map<string, ItemEntry>();
  private allEntries = new Map<string, ItemEntry>();
  private knownIds = new Set<string>();
  private ambiguousNames = new Set<string>();
  /** Logins that filled no site — an empty or non-http(s) URI list — so they list as secrets, not nowhere. */
  private unplaced = new Set<string>();
  private refreshedAt: number | null = null;
  private syncedAt: number | null = null;
  private emptySummary: BitwardenEmptySummary | undefined;
  private error: BitwardenProblem | undefined;
  private refreshing: Promise<BitwardenStatus> | null = null;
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
    const items = this.logins.filter((entry) => entry.listed).length + this.listedSecrets().length;
    const loading = this.refreshedAt === null && !this.error && this.refreshing !== null;
    return {
      connected: true, server: hostOf(credentials.serverUrl), ...(this.account ? { account: this.account } : {}),
      items,
      ...(loading ? { loading: true } : {}),
      ...(items === 0 && !loading && !this.error && this.emptySummary ? { empty: this.emptySummary } : {}),
      ...(this.error ? { error: this.error.message } : {}),
    };
  }

  /** Why it is not working, as the Admin's report says it. */
  failure(): VaultProviderFailure | undefined {
    return this.credentials() ? this.error?.failure : undefined;
  }

  refresh(candidate?: BitwardenCredentials): Promise<BitwardenStatus> {
    if (!candidate && this.refreshing) return this.refreshing;
    const run = this.load(candidate).finally(() => { if (this.refreshing === run) this.refreshing = null; });
    if (!candidate) this.refreshing = run;
    return run;
  }

  async fresh(): Promise<void> {
    if (!this.credentials()) return;
    if (this.refreshedAt === null || this.now() - this.refreshedAt > STALE_MS) await this.refresh();
  }

  /** Signs the tool out and forgets its settings folder: the account's cached vault goes with it. */
  disconnect(): Promise<void> {
    if (this.disconnecting) return this.disconnecting;
    const generation = ++this.generation;
    this.connecting = null;
    const inFlightUnlock = this.unlocking?.promise ?? null;
    this.unlocking = null;
    const pending = (async () => {
      if (inFlightUnlock) await inFlightUnlock.catch(() => null);
      if (this.generation !== generation) return;
      if (inFlightUnlock || this.signedInAs !== null || this.session) await this.run(["logout"]).catch(() => null);
      if (this.generation === generation) {
        this.clear();
        this.signedInAs = null;
        this.forgetAppData();
      }
    })().finally(() => {
      if (this.disconnecting === pending) this.disconnecting = null;
    });
    this.disconnecting = pending;
    return pending;
  }

  clear(): void {
    this.generation++;
    this.connecting = null;
    this.refreshing = null;
    this.unlocking = null;
    this.session = null;
    this.account = undefined;
    this.logins = [];
    this.entries = new Map();
    this.allEntries = new Map();
    this.knownIds = new Set();
    this.ambiguousNames = new Set();
    this.unplaced = new Set();
    this.refreshedAt = null;
    this.syncedAt = null;
    this.emptySummary = undefined;
    this.error = undefined;
    this.lastUsed.clear();
  }

  private async load(candidate?: BitwardenCredentials): Promise<BitwardenStatus> {
    if (this.disconnecting) {
      if (candidate) throw new BitwardenProblem(UNREADABLE, "unavailable");
      return this.status();
    }
    // Keep saved-account polling off the single bw CLI profile while validating a candidate connection.
    if (!candidate && this.connecting !== null) return this.status();
    const credentials = candidate ?? this.credentials();
    if (!credentials) { this.clear(); return this.status(); }
    if (candidate) { this.generation++; this.refreshing = null; this.connecting = this.generation; }
    const generation = this.generation;
    const stale = () => {
      if (generation === this.generation) return false;
      if (candidate) throw new BitwardenProblem(UNREADABLE, "unavailable");
      return true;
    };
    try {
      if (candidate) { this.session = null; await this.unlock(candidate, true, generation); }
      if (stale()) return this.status();
      await this.sync(credentials, true, generation);
      if (stale()) return this.status();
      // Every value in this answer is dropped here and read again when a bot uses it.
      const listed = JSON.parse(await this.call(credentials, ["list", "items"], generation)) as unknown;
      if (stale()) return this.status();
      if (!Array.isArray(listed) || listed.some((item) => !item || typeof item !== "object" || Array.isArray(item) || typeof (item as Partial<BwItem>).id !== "string" || typeof (item as Partial<BwItem>).type !== "number")) {
        throw new BitwardenProblem(UNREADABLE, "unreadable");
      }
      const active = (listed as BwItem[]).filter((item) => !item.deletedDate);
      let hiddenPasswords = 0;
      const knownIds = new Set<string>();
      const allEntries = new Map<string, ItemEntry>();
      const buckets: Record<ListPriority, Array<{ item: BwItem; entry: ItemEntry; rules: BitwardenUriRule[]; disposition: BitwardenLoginDisposition; places: BitwardenUriPlace[] }>> = {
        primary: [],
        unplacedLogin: [],
        matchingLogin: [],
        other: [],
      };
      for (const item of active) {
        knownIds.add(item.id);
        if (item.type !== LOGIN && item.type !== SECURE_NOTE) continue;
        const entry = entryOf(item);
        allEntries.set(item.id, entry);
        let rules: BitwardenUriRule[] = [];
        let disposition: BitwardenLoginDisposition = "skip";
        if (item.type === LOGIN) {
          if (!item.login?.password) hiddenPasswords++;
          else {
            rules = bitwardenUriRules(item.login.uris);
            disposition = bitwardenLoginDisposition(rules);
          }
        }
        const places = disposition === "login" ? bitwardenLoginPlaces(rules) : [];
        buckets[listPriority(disposition, places.length > 0, entry)].push({ item, entry, rules, disposition, places });
      }
      const ordered = [...buckets.primary, ...buckets.unplacedLogin, ...buckets.matchingLogin, ...buckets.other];
      const nameCounts = new Map<string, number>();
      for (const { entry } of ordered) nameCounts.set(nameKey(entry.name), (nameCounts.get(nameKey(entry.name)) ?? 0) + 1);
      const ambiguousNames = new Set<string>();
      for (const [key, count] of nameCounts) if (count >= 2) ambiguousNames.add(key);
      const logins: LoginEntry[] = [];
      const entries = new Map<string, ItemEntry>();
      const unplaced = new Set<string>();
      for (const { item, entry, rules, disposition, places } of ordered.slice(0, MAX_ITEMS)) {
        entries.set(item.id, entry);
        if (item.type !== LOGIN || !item.login?.password) continue;
        if (disposition === "unplaced") { unplaced.add(item.id); continue; }
        if (disposition !== "login") continue;
        const username = item.login.username ?? "";
        const hasTotp = Boolean(parseTotpKey(item.login.totp));
        if (places.length === 0) {
          // A secret of this item is `bitwarden:<item id>`, so a login with no host keeps a suffix.
          logins.push({ id: `${ID_PREFIX}${item.id}:uri`, itemId: item.id, site: "", hosts: [], exactHost: true, username, hasTotp, uris: rules, listed: false });
          continue;
        }
        for (const place of places) {
          logins.push({ id: `${ID_PREFIX}${item.id}:${place.site}`, itemId: item.id, ...place, username, hasTotp, uris: rules, listed: true });
        }
      }
      if (stale()) return this.status();
      this.logins = logins.sort((a, b) => a.site.localeCompare(b.site) || a.username.localeCompare(b.username));
      this.entries = entries;
      this.allEntries = allEntries;
      this.knownIds = knownIds;
      this.unplaced = unplaced;
      this.ambiguousNames = ambiguousNames;
      if (this.session?.credentials === credentialKey(credentials) && this.session.hasAccount) this.account = this.session.account;
      else if (candidate) this.account = undefined;
      const totalListed = this.logins.filter((entry) => entry.listed).length + this.listedSecrets().length;
      this.emptySummary = totalListed === 0 ? { total: active.length, hiddenPasswords } : undefined;
      this.refreshedAt = this.now();
      this.error = undefined;
      return this.status();
    } catch (error) {
      if (candidate && generation === this.generation && this.session?.credentials === credentialKey(candidate)) this.session = null;
      // A failure this code does not recognise says only that the vault could not be read.
      // Its own message may carry the tool's output, and that output can name the client's
      // secret, so it never becomes the message the person reads. The one exception is the
      // tool failing to install, whose own message names the download and never the account.
      const problem = error instanceof BitwardenProblem ? error
        : error instanceof BitwardenCliUnavailable ? new BitwardenProblem(MISSING_TOOL, "unavailable")
        : new BitwardenProblem(UNREADABLE, "unavailable");
      if (candidate) throw problem;
      if (generation === this.generation) this.error = problem;
      return this.status();
    } finally {
      if (candidate && this.connecting === generation) this.connecting = null;
    }
  }

  /** Signs in with the API key when the tool is signed out (or signed in elsewhere), then unlocks with the master password.
   * `again`: a new connection, so whatever account the tool holds is signed out first. */
  private unlock(credentials: BitwardenCredentials, again = false, generation = this.generation): Promise<string> {
    const credsKey = credentialKey(credentials);
    const current = this.unlocking;
    if (!again && current && current.credentials === credsKey && current.generation === generation && generation === this.generation) {
      return current.promise;
    }
    const run = async (): Promise<string> => {
      if (current) await current.promise.catch(() => null);
      if (generation !== this.generation) throw new BitwardenProblem(UNREADABLE, "unavailable");
      return this.unlockNow(credentials, again, generation);
    };
    const promise = run().finally(() => {
      if (this.unlocking?.promise === promise) this.unlocking = null;
    });
    this.unlocking = { credentials: credsKey, generation, promise };
    return promise;
  }

  private async unlockNow(credentials: BitwardenCredentials, again: boolean, generation: number): Promise<string> {
    const host = hostOf(credentials.serverUrl);
    const check = (result: BwResult) => { if (result.code !== 0 || result.timedOut) throw bitwardenProblem(result, host); return result.stdout; };
    const guard = () => { if (generation !== this.generation) throw new BitwardenProblem(UNREADABLE, "unavailable"); };
    guard();
    const before = this.statusOf(check(await this.run(["status"])));
    guard();
    let signedOut = before.status === "unauthenticated";
    const server = bitwardenServerUrl(before.serverUrl ?? DEFAULT_SERVER);
    const elsewhere = server !== bitwardenServerUrl(credentials.serverUrl) || (this.signedInAs !== null && this.signedInAs !== credentials.clientId);
    if (!signedOut && (again || elsewhere)) {
      await this.run(["logout"]);
      guard();
      this.signedInAs = null;
      signedOut = true;
    }
    if (signedOut) {
      check(await this.run(["config", "server", credentials.serverUrl]));
      guard();
      check(await this.run(["login", "--apikey"], { BW_CLIENTID: credentials.clientId, BW_CLIENTSECRET: credentials.clientSecret }));
      guard();
      // The CLI now holds credentials.clientId on disk; track it so later unlocks or disconnects sign it out.
      this.signedInAs = credentials.clientId;
    }
    const key = check(await this.run(["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], { BW_PASSWORD: credentials.password })).trim();
    guard();
    if (!key) throw new BitwardenProblem(LOCKED, "unreadable");
    const after = await this.run(["status"], { BW_SESSION: key });
    guard();
    let hasAccount = false;
    let account: string | undefined;
    if (after.code === 0 && !after.timedOut) {
      const afterStatus = this.statusOf(after.stdout);
      if (afterStatus.status === "locked" || afterStatus.status === "unauthenticated") throw new BitwardenProblem(LOCKED, "unreadable");
      hasAccount = true;
      account = afterStatus.userEmail ?? undefined;
    }
    this.session = { key, credentials: credentialKey(credentials), hasAccount, account };
    this.signedInAs = credentials.clientId;
    return key;
  }

  private statusOf(text: string): { status?: string; serverUrl?: string | null; userEmail?: string | null } {
    try { return JSON.parse(text) as { status?: string; serverUrl?: string | null; userEmail?: string | null }; }
    catch { return {}; }
  }

  /** One call with the session, unlocking again once if the session ended. */
  private async call(credentials: BitwardenCredentials, args: string[], generation = this.generation): Promise<string> {
    const host = hostOf(credentials.serverUrl);
    for (let attempt = 0; ; attempt++) {
      if (generation !== this.generation) throw new BitwardenProblem(UNREADABLE, "unavailable");
      const key = this.session?.credentials === credentialKey(credentials) ? this.session.key : await this.unlock(credentials, false, generation);
      if (generation !== this.generation) throw new BitwardenProblem(UNREADABLE, "unavailable");
      const result = await this.run(args, { BW_SESSION: key });
      if (generation !== this.generation) throw new BitwardenProblem(UNREADABLE, "unavailable");
      if (result.code === 0 && !result.timedOut && result.stdout.trim()) return result.stdout;
      const problem = bitwardenProblem(result, host);
      if (result.code === 0 && !result.timedOut && !problem.relock) return result.stdout;
      if (!problem.relock || attempt > 0) throw problem;
      this.session = null;
    }
  }

  private async sync(credentials: BitwardenCredentials, force = false, generation = this.generation): Promise<void> {
    if (!force && this.syncedAt !== null && this.now() - this.syncedAt < SYNC_EVERY_MS) return;
    if (generation !== this.generation) throw new BitwardenProblem(UNREADABLE, "unavailable");
    await this.call(credentials, force ? ["sync", "--force"] : ["sync"], generation);
    if (generation !== this.generation) throw new BitwardenProblem(UNREADABLE, "unavailable");
    this.syncedAt = this.now();
  }

  private async item(itemId: string): Promise<BwItem | null> {
    const credentials = this.credentials();
    if (!credentials) return null;
    if (this.connecting !== null || this.disconnecting !== null) throw new BitwardenProblem(UNREADABLE, "unavailable");
    const generation = this.generation;
    await this.sync(credentials, false, generation);
    try { return JSON.parse(await this.call(credentials, ["get", "item", itemId], generation)) as BwItem; }
    catch (error) {
      if (error instanceof BitwardenProblem && !error.gone) throw error;
      return null;
    }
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
      found.push({
        id: entry.id, site: place.site, hosts: [...place.hosts], exactHost: place.exactHost, username: entry.username, source: "bitwarden", bots: "all",
        acceptsPage: (url) => bitwardenItemMatches(uris, url),
        secrets: async () => {
          const { password, totp } = await this.read(entry.id);
          if (!password) throw new Error(`This login is no longer in ${this.label}, or has no password there.`);
          return { password, totp: totp ?? null };
        },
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
    const byId = this.allEntries.get(ref.item);
    let entry: ItemEntry | undefined;
    if (byId) entry = byId;
    else if (this.knownIds.has(ref.item) || this.ambiguousNames.has(nameKey(ref.item))) return null;
    else {
      const matches = [...this.allEntries.values()].filter((candidate) => sameText(candidate.name, ref.item));
      if (matches.length !== 1) return null;
      entry = matches[0];
    }
    if (!entry) return null;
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
    const entry = this.allEntries.get(id);
    if (!entry) return {};
    const item = await this.item(id);
    const value = item ? valueOf(item, entry, field, this.now()) : undefined;
    return value ? { value } : {};
  }

  markUsed(id: string): void {
    const itemId = this.logins.find((entry) => entry.id === id)?.itemId ?? (id.startsWith(ID_PREFIX) ? id.slice(ID_PREFIX.length) : "");
    if (this.allEntries.has(itemId)) this.lastUsed.set(itemId, this.now());
  }
}

export function isBitwardenLoginId(id: string): boolean {
  return id.startsWith(ID_PREFIX);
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
