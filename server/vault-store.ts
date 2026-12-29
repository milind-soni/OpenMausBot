// The Vault: saved logins and saved secrets. Sealed under a key of its own (a 0600 file beside it), never the browser
// engine's, which every browser process gets in its environment. None of its files is ever backed up, exported or moved: a
// saved value stays on its computer, unless the person sends it to their own Cloud with Also use on My Cloud
// (login-handoff.ts).
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { addHeldCredentialScreen, addHeldSecretScrubber, addHeldWordScrubber, HELD_SECRET_MASK } from "../shared/redact.ts";
import { LOGIN_FIELD_MAX, LOGIN_HOSTS_MAX, loginMatchesHost, loginPlace, loginSite, loginUsableBy, type BitwardenCredentials, type BitwardenSecretsCredentials, type LoginBots, type LoginPlace, type LoginSummary } from "../shared/logins.ts";
import { MASKED_ENTRY_NAMES, VAULT_SECRET_NAME_MAX, vaultNameKey, type MaskedEntry, type MaskedEntryNameKey, type MaskedEntrySource, type VaultSecret } from "../shared/vault.ts";
import { writeFileAtomic } from "./atomic.ts";
import { baseBotId } from "./audience.ts";
import { decryptBrowserState, encryptBrowserState } from "./browser-sites.ts";
import type { TotpKey } from "./totp.ts";
import { STORED_VAULT_VALUE_MAX_BYTES, VAULT_VALUE_MAX_BYTES } from "./vault/value-limits.ts";

export const LOGINS_FILE = "logins.json.enc";
export const LOGINS_KEY_FILE = "logins-key";
/** A Team Cloud member's own secrets, sealed under the same key. A file of their own, so the previous release, which
 * would read them as the team's, never opens it. */
export const MEMBER_SECRETS_FILE = "member-secrets.json.enc";

const totpSchema = z.object({
  secret: z.string().regex(/^[A-Z2-7]{16,}$/u),
  algorithm: z.enum(["SHA1", "SHA256", "SHA512"]),
  digits: z.number().int().min(6).max(8),
  period: z.number().int().min(10).max(300),
});

const botsSchema = z.union([z.literal("all"), z.array(z.string())]);

function checkNewSecretValue(value: string): void {
  if (Buffer.byteLength(value) > VAULT_VALUE_MAX_BYTES) {
    throw new RangeError(`A new Vault secret value can be at most ${VAULT_VALUE_MAX_BYTES} bytes.`);
  }
}

// The previous release reads `version: 1` records by `host` alone and replaces a file it cannot parse, so every record
// keeps `host` (its first sign-in host) and the version stays 1: going back a release never loses a saved login.
const diskLoginSchema = z.object({
  id: z.string().min(1),
  host: z.string().min(1),
  site: z.string().min(1).optional(),
  hosts: z.array(z.string().min(1)).min(1).max(LOGIN_HOSTS_MAX).optional(),
  exactHost: z.boolean().optional(),
  username: z.string().max(LOGIN_FIELD_MAX),
  password: z.string().min(1).max(LOGIN_FIELD_MAX),
  totp: totpSchema.optional(),
  source: z.enum(["card", "settings"]),
  bots: botsSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  lastUsedAt: z.number().optional(),
});

const diskSecretSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(VAULT_SECRET_NAME_MAX),
  value: z.string().min(1).refine((value) => Buffer.byteLength(value) <= STORED_VAULT_VALUE_MAX_BYTES),
  source: z.enum(["card", "settings"]),
  bots: botsSchema,
  refOnly: z.literal(true).optional(),
  /** Only `false` is written: absent means the held-secret scrubber masks the value. */
  masked: z.boolean().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastUsedAt: z.number().optional(),
});

const maskedWordSchema = z.object({
  id: z.string().min(1),
  value: z.string().min(1),
  bots: botsSchema,
  createdAt: z.number(),
  label: z.string().max(VAULT_SECRET_NAME_MAX).optional(),
});

// The previous release parses this file with a non-strict object, so it reads its logins and skips `secrets`.
const fileSchema = z.object({
  version: z.literal(1),
  logins: z.array(diskLoginSchema),
  secrets: z.array(diskSecretSchema).optional(),
  onePassword: z.object({ token: z.string().min(1), connectedAt: z.number() }).optional(),
  /** Bitwarden's server address, API key and master password, read only by its command line tool's environment. */
  bitwarden: z.object({ serverUrl: z.string().min(1), clientId: z.string().min(1), clientSecret: z.string().min(1), password: z.string().min(1), connectedAt: z.number() }).optional(),
  /** Bitwarden Secrets Manager's server address and a machine account's access token. */
  bitwardenSecrets: z.object({ serverUrl: z.string().min(1), accessToken: z.string().min(1), connectedAt: z.number() }).optional(),
  /** Vault id → the bots that may use its logins; a vault not named here is for every bot. Kept across reconnects. */
  onePasswordGrants: z.record(z.string(), botsSchema).optional(),
  /** 1Password item (`<vault id>:<item id>`) → the bots that may use it, ahead of its vault's choice. Kept across reconnects. */
  onePasswordItemGrants: z.record(z.string(), botsSchema).optional(),
  /** Security: MCP server name → the items whose `vault:<id>` that server may read. Written only when a bot's secretRef
   * is redeemed into the server (or a move carries the server), so a pointer planted in config.json reads nothing. */
  mcpKeys: z.record(z.string(), z.array(z.string().min(1))).optional(),
  /** A pasted GitHub token per sign-in (`owner`, or a Team Cloud member's person key): server-side git and GitHub calls
   * only (server/github/sign-in.ts), never a bot's, never listed with the saved secrets. */
  github: z.record(z.string(), z.object({ token: z.string().min(1), login: z.string(), savedAt: z.number() })).optional(),
  /** Words the owner added for the held-secret scrubber to mask, for the bots named. */
  maskedWords: z.array(maskedWordSchema).optional(),
});

const memberSecretsSchema = z.object({
  version: z.literal(1),
  secrets: z.array(diskSecretSchema.extend({ person: z.string().regex(/^p_[\w-]{22}$/u) })),
});

type DiskLogin = z.infer<typeof diskLoginSchema>;
type DiskFile = z.infer<typeof fileSchema>;

/** One saved login with its secrets. Server-only: no route returns this. */
export type StoredLogin = Omit<DiskLogin, "host" | "site" | "hosts" | "exactHost"> & LoginPlace;
type StoreFile = Omit<DiskFile, "logins" | "secrets"> & { logins: StoredLogin[]; secrets?: StoredSecret[] };
/** One saved secret with its value. Server-only: no route returns this. `person`: a Team Cloud member's own, typed
 * into a card in their private chat; absent: the team's (every secret off a Team Cloud). */
export type StoredSecret = z.infer<typeof diskSecretSchema> & { person?: string };
type StoredMaskedWord = z.infer<typeof maskedWordSchema>;

export interface NewMaskedWord {
  value: string;
  bots: LoginBots;
  label?: string;
}

/** A custom masked word without its value. */
export interface MaskedWordSummary {
  id: string;
  bots: LoginBots;
  createdAt: number;
  length: number;
  label?: string;
}

/** The owner typed a word that is already masked. */
export class MaskedWordExistsError extends Error {
  constructor() {
    super("That word is already masked.");
    this.name = "MaskedWordExistsError";
  }
}

/** Who reads the Vault: `person`'s own secrets, and the team's when `team`. */
export interface VaultReader {
  person: string | null;
  team: boolean;
}

/** A turn off a Team Cloud, or in a conversation that is no one person's own, and an admin's view with no person. */
export const TEAM_READER: VaultReader = { person: null, team: true };

/** Security: a member's own secret reaches only their own turns and their own Settings, never an admin's. */
export function secretReadable(secret: { person?: string }, reader: VaultReader): boolean {
  return secret.person ? secret.person === reader.person : reader.team;
}

export interface NewSecret {
  masked?: boolean;
  name: string;
  value: string;
  source: "card" | "settings";
  bots: LoginBots;
  refOnly?: boolean;
  person?: string;
}

export interface SecretPatch {
  masked?: boolean;
  name?: string;
  value?: string;
  bots?: LoginBots;
}

export interface NewLogin extends LoginPlace {
  username: string;
  password: string;
  totp?: TotpKey | null;
  source: "card" | "settings";
  bots: LoginBots;
}

export interface LoginPatch {
  /** A new host for the login: its site becomes that host's, and its sign-in hosts just that host. */
  site?: string;
  username?: string;
  password?: string;
  totp?: TotpKey | null;
  bots?: LoginBots;
  exactHost?: boolean;
}

const EMPTY: StoreFile = { version: 1, logins: [] };

/** A record written before logins had a site: its one host becomes its sign-in host, and its site the host's. */
function fromDisk({ host, site, hosts, exactHost, ...rest }: DiskLogin): StoredLogin {
  return { ...rest, site: site ?? loginSite(host), hosts: hosts ?? [host], exactHost: exactHost ?? false };
}

function toDisk(login: StoredLogin): DiskLogin {
  return { ...login, host: login.hosts[0]! };
}

export function summarizeLogin(login: StoredLogin): LoginSummary {
  return {
    id: login.id, site: login.site, hosts: [...login.hosts], exactHost: login.exactHost, username: login.username, hasTotp: Boolean(login.totp),
    source: login.source, bots: login.bots, createdAt: login.createdAt,
    ...(login.lastUsedAt === undefined ? {} : { lastUsedAt: login.lastUsedAt }),
  };
}

export function summarizeSecret({ value: _value, person: _person, masked, ...secret }: StoredSecret): VaultSecret {
  return { ...secret, ...(masked === false ? { masked: false } : {}) };
}

function sameBots(a: LoginBots, b: LoginBots): boolean {
  if (a === "all" || b === "all") return a === b;
  return a.length === b.length && a.every((id) => b.includes(id));
}

/** The same account: one username on one site, unless either is kept to hosts the other does not share. */
function sameAccount(login: StoredLogin, input: NewLogin): boolean {
  if (login.username.toLowerCase() !== input.username.toLowerCase() || login.site !== input.site) return false;
  return (!login.exactHost && !input.exactHost) || login.hosts.some((host) => input.hosts.includes(host));
}

function checkMaskedWordValue(value: string): void {
  if (value.length < MIN_SECRET) throw new RangeError(`A masked word needs at least ${MIN_SECRET} characters.`);
  checkNewSecretValue(value);
}

function summarizeMaskedWord({ id, bots, createdAt, value, label }: StoredMaskedWord): MaskedWordSummary {
  return { id, bots, createdAt, length: value.length, ...(label === undefined ? {} : { label }) };
}

// One predicate for the scrubber and its list, so the two never disagree about a saved secret.
function secretMaskedFor(secret: StoredSecret, botId: string | undefined): boolean {
  return secret.masked !== false && visibleTo(secret.bots, botId);
}

function lockedEntry(id: string, source: MaskedEntrySource, nameKey: MaskedEntryNameKey, value: string): MaskedEntry {
  return { id, source, name: MASKED_ENTRY_NAMES[nameKey], nameKey, bots: "all", length: value.length, removable: false };
}

function githubEntries(github: StoreFile["github"], reader: VaultReader): MaskedEntry[] {
  return Object.entries(github ?? {}).filter(([audience]) => audience === "owner" ? reader.team : audience === reader.person)
    .map(([audience, saved]) => lockedEntry(`github-token:${audience}`, "github-token", "githubToken", saved.token));
}

function loginEntries(logins: StoredLogin[], botId: string | undefined): MaskedEntry[] {
  return logins.filter((login) => visibleTo(login.bots, botId)).flatMap((login): MaskedEntry[] => {
    const shared = { name: `${login.site} (${login.username})`, bots: login.bots, removable: false };
    return [
      { id: login.id, source: "login-password", length: login.password.length, ...shared },
      ...(login.totp ? [{ id: `totp:${login.id}`, source: "totp" as const, length: login.totp.secret.length, ...shared }] : []),
    ];
  });
}

function providerEntries({ onePassword, bitwarden, bitwardenSecrets }: Pick<StoreFile, "onePassword" | "bitwarden" | "bitwardenSecrets">): MaskedEntry[] {
  return [
    ...(onePassword ? [lockedEntry("onepassword:token", "onepassword", "onepasswordToken", onePassword.token)] : []),
    ...(bitwarden ? [
      lockedEntry("bitwarden:client-secret", "bitwarden", "bitwardenClientSecret", bitwarden.clientSecret),
      lockedEntry("bitwarden:password", "bitwarden", "bitwardenPassword", bitwarden.password),
    ] : []),
    ...(bitwardenSecrets ? [lockedEntry("bitwarden-secrets:access-token", "bitwarden", "bitwardenSecretsToken", bitwardenSecrets.accessToken)] : []),
  ];
}

function secretEntry(secret: StoredSecret): MaskedEntry {
  return { id: secret.id, source: "vault-secret", name: secret.name, bots: secret.bots, length: secret.value.length, removable: true };
}

export function maskedWordEntry(word: MaskedWordSummary): MaskedEntry {
  const named = word.label === undefined ? { name: MASKED_ENTRY_NAMES.customWord, nameKey: "customWord" as const } : { name: word.label };
  return { id: word.id, source: "custom", ...named, bots: word.bots, length: word.length, removable: true };
}

/** What a save puts in each file: the team's logins, secrets and masking policy, and the members' own secrets. */
function filesOf(data: StoreFile) {
  const team = data.secrets?.filter((secret) => !secret.person);
  return {
    team: fileSchema.parse({ ...data, logins: data.logins.map(toDisk), ...(team ? { secrets: team } : {}) }),
    member: memberSecretsSchema.parse({ version: 1, secrets: (data.secrets ?? []).filter((secret) => secret.person) }),
  };
}

export class VaultStore {
  private readonly file: string;
  private readonly memberFile: string;
  private readonly keyFile: string;
  private readonly now: () => number;
  private readonly secretChanged: (id: string) => void;
  private readonly writeFile: typeof writeFileAtomic;
  private cache: StoreFile | null = null;
  private unreadableWarned = false;
  /** The file that exists but could not be opened, so a save refuses rather than writing over it. */
  private unreadable: string | null = null;
  private revision = 0;
  get version(): number { this.read(); return this.revision; }

  /** `secretChanged`: a saved secret's value or who may use it changed, or it is gone. */
  constructor(options: { dataDir: string; now?: () => number; secretChanged?: (id: string) => void; writeFile?: typeof writeFileAtomic }) {
    this.file = join(options.dataDir, LOGINS_FILE);
    this.memberFile = join(options.dataDir, MEMBER_SECRETS_FILE);
    this.keyFile = join(options.dataDir, LOGINS_KEY_FILE);
    this.now = options.now ?? Date.now;
    this.secretChanged = options.secretChanged ?? (() => {});
    this.writeFile = options.writeFile ?? writeFileAtomic;
  }

  private key(create: boolean): string | null {
    try {
      const existing = readFileSync(this.keyFile, "utf8").trim();
      if (/^[0-9a-f]{64}$/u.test(existing)) return existing;
    } catch {
    }
    if (!create) return null;
    const key = randomBytes(32).toString("hex");
    mkdirSync(join(this.keyFile, ".."), { recursive: true });
    writeFileAtomic(this.keyFile, `${key}\n`, { mode: 0o600 });
    return key;
  }

  private read(): StoreFile {
    if (this.cache) return this.cache;
    this.unreadable = null;
    let data: StoreFile = EMPTY;
    if (existsSync(this.file)) {
      const key = this.key(false);
      try {
        if (!key) throw new Error("missing key");
        const disk = fileSchema.parse(JSON.parse(decryptBrowserState(readFileSync(this.file), key)));
        data = { ...disk, logins: disk.logins.map(fromDisk) };
      } catch {
        // Never log an unreadable file's contents.
        this.unreadable = LOGINS_FILE;
        if (!this.unreadableWarned) console.warn("saved logins: the saved logins file could not be opened; nothing is written over it until it is repaired");
        this.unreadableWarned = true;
        data = EMPTY;
      }
    }
    const members = this.readMembers();
    if (members.length) data = { ...data, secrets: [...data.secrets ?? [], ...members] };
    // A file that could not be opened is read again next time, so a repaired or moved-aside one is picked up without a restart.
    if (this.unreadable) return data;
    this.cache = data;
    this.revision++;
    return data;
  }

  private readMembers(): StoredSecret[] {
    if (!existsSync(this.memberFile)) return [];
    try {
      const key = this.key(false);
      if (!key) throw new Error("missing key");
      return memberSecretsSchema.parse(JSON.parse(decryptBrowserState(readFileSync(this.memberFile), key))).secrets;
    } catch {
      this.unreadable ??= MEMBER_SECRETS_FILE;
      if (!this.unreadableWarned) console.warn("saved logins: the members' secrets file could not be opened; nothing is written over it until it is repaired");
      this.unreadableWarned = true;
      return [];
    }
  }

  private write(data: StoreFile): void {
    // Security: read() answers EMPTY for a file it could not open, so saving over it would replace every login,
    // secret and 2FA key with whatever this one save holds. Refusing keeps the file for a person to repair.
    if (this.unreadable) {
      throw new Error(`The saved logins file (${this.unreadable}) exists but could not be opened, so nothing was written over it. Restore it, or move it aside, then try again.`);
    }
    const next = filesOf(data);
    const before = this.cache ? filesOf(this.cache) : null;
    const key = this.key(true)!;
    mkdirSync(join(this.file, ".."), { recursive: true });
    // A file whose content did not change is not rewritten, so a team-only change cannot be held up by the members' file.
    const memberChanged = before ? JSON.stringify(before.member) !== JSON.stringify(next.member) || (next.member.secrets.length > 0 && !existsSync(this.memberFile))
      : next.member.secrets.length > 0 || existsSync(this.memberFile);
    const teamChanged = !before || !existsSync(this.file) || JSON.stringify(before.team) !== JSON.stringify(next.team);
    // The team file holds the masking policy and is written last: it is the commit point, so a crash between the two
    // leaves the old policy on disk, and a failed write puts the members' file back.
    const memberBefore = memberChanged && existsSync(this.memberFile) ? readFileSync(this.memberFile) : null;
    if (memberChanged) this.writeFile(this.memberFile, encryptBrowserState(JSON.stringify(next.member), key), { mode: 0o600 });
    if (teamChanged) {
      try {
        this.writeFile(this.file, encryptBrowserState(JSON.stringify(next.team), key), { mode: 0o600 });
      } catch (error) {
        if (memberChanged) this.undoWrite(this.memberFile, memberBefore);
        throw error;
      }
    }
    this.cache = { ...next.team, logins: next.team.logins.map(fromDisk), ...(next.member.secrets.length ? { secrets: [...next.team.secrets ?? [], ...next.member.secrets] } : {}) };
    this.revision++;
  }

  /** The two files are one save: when the one written last fails, the first goes back, so a restart applies exactly what
   * the live cache holds (a change a person was told failed is not applied later). If it cannot go back, the cache is
   * dropped and read again, so what runs is what is on disk. */
  private undoWrite(path: string, before: Buffer | null): void {
    try {
      if (before) this.writeFile(path, before, { mode: 0o600 });
      else unlinkSync(path);
    } catch {
      this.cache = null;
    }
  }

  list(): LoginSummary[] {
    return this.read().logins.map(summarizeLogin).sort((a, b) => a.site.localeCompare(b.site) || a.username.localeCompare(b.username));
  }

  /** When each login last changed, for Send to My Cloud's comparison: never a secret. */
  changes(): Array<{ id: string; site: string; hosts: string[]; exactHost: boolean; username: string; updatedAt: number }> {
    return this.read().logins.map(({ id, site, hosts, exactHost, username, updatedAt }) => ({ id, site, hosts, exactHost, username, updatedAt }));
  }

  onePasswordConnectedAt(): number | null {
    return this.read().onePassword?.connectedAt ?? null;
  }

  get(id: string): StoredLogin | null {
    return this.read().logins.find((login) => login.id === id) ?? null;
  }

  /** The same account saved again replaces its password, adds its sign-in hosts and widens who may use it; being kept
   * to exact hosts is never undone here. */
  create(input: NewLogin): LoginSummary {
    const data = this.read();
    const at = this.now();
    const same = data.logins.find((login) => sameAccount(login, input));
    if (same) {
      const bots: LoginBots = same.bots === "all" || input.bots === "all" ? "all" : [...new Set([...same.bots, ...input.bots])];
      const updated: StoredLogin = { ...same, username: input.username, password: input.password, bots, updatedAt: at,
        hosts: [...new Set([...same.hosts, ...input.hosts])].slice(0, LOGIN_HOSTS_MAX), exactHost: same.exactHost || input.exactHost,
        ...(input.totp ? { totp: input.totp } : {}) };
      this.write({ ...data, logins: data.logins.map((login) => login.id === same.id ? updated : login) });
      return summarizeLogin(updated);
    }
    const login: StoredLogin = {
      id: randomUUID(), site: input.site, hosts: input.hosts.slice(0, LOGIN_HOSTS_MAX), exactHost: input.exactHost,
      username: input.username, password: input.password,
      ...(input.totp ? { totp: input.totp } : {}),
      source: input.source, bots: input.bots, createdAt: at, updatedAt: at,
    };
    this.write({ ...data, logins: [...data.logins, login] });
    return summarizeLogin(login);
  }

  /** "taken" when the login would move onto a site where the same account is already saved. */
  update(id: string, patch: LoginPatch): LoginSummary | null | "taken" {
    const data = this.read();
    const current = data.logins.find((login) => login.id === id);
    if (!current) return null;
    const moved = patch.site !== undefined && !current.hosts.includes(patch.site);
    const next: StoredLogin = {
      ...current,
      ...(moved ? loginPlace(patch.site!, [], current.exactHost) : {}),
      ...(patch.username === undefined ? {} : { username: patch.username }),
      ...(patch.password === undefined ? {} : { password: patch.password }),
      ...(patch.bots === undefined ? {} : { bots: patch.bots }),
      ...(patch.exactHost === undefined ? {} : { exactHost: patch.exactHost }),
      updatedAt: this.now(),
    };
    if (patch.totp === null) delete next.totp;
    else if (patch.totp) next.totp = patch.totp;
    if (moved && data.logins.some((login) => login.id !== id && sameAccount(login, next))) return "taken";
    this.write({ ...data, logins: data.logins.map((login) => login.id === id ? next : login) });
    return summarizeLogin(next);
  }

  remove(id: string): boolean {
    const data = this.read();
    if (!data.logins.some((login) => login.id === id)) return false;
    this.write({ ...data, logins: data.logins.filter((login) => login.id !== id) });
    return true;
  }

  usableFor(pageHost: string, botId: string | readonly string[]): StoredLogin[] {
    return this.read().logins.filter((login) => loginMatchesHost(login, pageHost) && loginUsableBy(login, botId));
  }

  /** Where each login a bot may use fills, and its username, for the bot's prompt. */
  sitesFor(botId: string | readonly string[]): Array<LoginPlace & { username: string }> {
    return this.read().logins.filter((login) => loginUsableBy(login, botId))
      .map((login) => ({ site: login.site, hosts: [...login.hosts], exactHost: login.exactHost, username: login.username }))
      .sort((a, b) => a.site.localeCompare(b.site) || a.username.localeCompare(b.username));
  }

  markUsed(id: string): void {
    const data = this.read();
    // Only bookkeeping: while a file can't be opened, a use is not worth a refused save.
    if (this.unreadable) return;
    const at = this.now();
    if (data.logins.some((login) => login.id === id)) {
      this.write({ ...data, logins: data.logins.map((login) => login.id === id ? { ...login, lastUsedAt: at } : login) });
    } else if (data.secrets?.some((secret) => secret.id === id)) {
      this.write({ ...data, secrets: data.secrets.map((secret) => secret.id === id ? { ...secret, lastUsedAt: at } : secret) });
    }
  }

  /** One saved secret with its value, for handing to a bot. */
  secret(id: string): StoredSecret | null {
    return this.read().secrets?.find((secret) => secret.id === id) ?? null;
  }

  listSecrets(reader: VaultReader): VaultSecret[] {
    return (this.read().secrets ?? []).filter((secret) => secretReadable(secret, reader)).map(summarizeSecret).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The secret `botId` may use by this name, as a ref or a file, in a turn `reader` names: the person's own before the
   * team's of the same name, whichever was saved later; then one kept to some bots before one for every bot; then the
   * newest. */
  usableSecret(name: string, botId: string, delivery: "ref" | "file", reader: VaultReader): StoredSecret | null {
    const key = vaultNameKey(name);
    const matches = (this.read().secrets ?? []).filter((secret) => vaultNameKey(secret.name) === key && loginUsableBy(secret, botId) &&
      secretReadable(secret, reader) && (delivery === "ref" || !secret.refOnly));
    return matches.sort((a, b) => Number(Boolean(b.person)) - Number(Boolean(a.person)) || Number(b.bots !== "all") - Number(a.bots !== "all") ||
      b.updatedAt - a.updatedAt)[0] ?? null;
  }

  secretNamesFor(botId: string, reader: VaultReader): Array<{ name: string; refOnly?: true }> {
    return (this.read().secrets ?? []).filter((secret) => loginUsableBy(secret, botId) && secretReadable(secret, reader))
      .map(({ name, refOnly }) => ({ name, ...(refOnly ? { refOnly } : {}) }));
  }

  /** The same name saved again for the same bots and the same person replaces its value; otherwise it is a new secret. */
  saveSecret(input: NewSecret): VaultSecret {
    checkNewSecretValue(input.value);
    const data = this.read();
    const secrets = data.secrets ?? [];
    const at = this.now();
    const same = secrets.find((secret) => vaultNameKey(secret.name) === vaultNameKey(input.name) && sameBots(secret.bots, input.bots) && secret.person === input.person);
    if (same) {
      const { refOnly: _refOnly, masked: _masked, ...rest } = same;
      const updated: StoredSecret = { ...rest, ...(input.masked === false ? { masked: false } : {}), value: input.value, updatedAt: at, ...(input.refOnly ? { refOnly: true } : {}) };
      this.write({ ...data, secrets: secrets.map((secret) => secret.id === same.id ? updated : secret) });
      this.secretChanged(same.id);
      return summarizeSecret(updated);
    }
    const secret: StoredSecret = {
      ...(input.masked === false ? { masked: false } : {}),
      id: randomUUID(), name: input.name, value: input.value, source: input.source, bots: input.bots, ...(input.refOnly ? { refOnly: true } : {}), createdAt: at, updatedAt: at,
      ...(input.person ? { person: input.person } : {}),
    };
    this.write({ ...data, secrets: [...secrets, secret] });
    return summarizeSecret(secret);
  }

  /** A secret arriving from this person's other computer, under the id it has there: an MCP server's `vault:<id>` moves
   * with it. Sent again, it replaces the one it came from; never another person's own, and on a Team Cloud never a
   * team-owned one (no person) either. `teamCloud` defaults to true, so a caller that does not say keeps teams safe. */
  receiveSecret(input: Omit<NewSecret, "person"> & { id: string; person?: string; teamCloud?: boolean }): VaultSecret | null {
    const data = this.read();
    const secrets = data.secrets ?? [];
    const at = this.now();
    const current = secrets.find((secret) => secret.id === input.id);
    const teamOwned = input.teamCloud !== false && !current?.person;
    if (current && (teamOwned || current.person !== input.person)) return null;
    checkNewSecretValue(input.value);
    const received: StoredSecret = {
      id: input.id, name: input.name, value: input.value, source: input.source, bots: input.bots, ...(input.refOnly ? { refOnly: true } : {}),
      createdAt: current?.createdAt ?? at, updatedAt: at, ...(current?.lastUsedAt === undefined ? {} : { lastUsedAt: current.lastUsedAt }),
      ...(input.person ? { person: input.person } : {}),
    };
    this.write({ ...data, secrets: current ? secrets.map((secret) => secret.id === input.id ? received : secret) : [...secrets, received] });
    this.secretChanged(input.id);
    return summarizeSecret(received);
  }

  updateSecret(id: string, patch: SecretPatch): VaultSecret | null {
    const data = this.read();
    const current = data.secrets?.find((secret) => secret.id === id);
    if (!data.secrets || !current) return null;
    if (patch.value !== undefined) checkNewSecretValue(patch.value);
    const { masked, ...rest } = current;
    const edited = patch.name !== undefined || patch.value !== undefined || patch.bots !== undefined;
    const next: StoredSecret = {
      ...rest,
      ...((patch.masked ?? (patch.value === undefined ? masked : true)) === false ? { masked: false } : {}),
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.value === undefined ? {} : { value: patch.value }),
      ...(patch.bots === undefined ? {} : { bots: patch.bots }),
      updatedAt: edited ? this.now() : current.updatedAt,
    };
    this.write({ ...data, secrets: data.secrets.map((secret) => secret.id === id ? next : secret) });
    if (edited) this.secretChanged(id);
    return summarizeSecret(next);
  }

  /** `false` keeps the value out of the scrubber; it stays a saved secret, and when it was saved stays as it was. */
  setSecretMasked(id: string, masked: boolean): VaultSecret | null {
    return this.updateSecret(id, { masked });
  }

  removeSecret(id: string): boolean {
    const data = this.read();
    if (!data.secrets?.some((secret) => secret.id === id)) return false;
    this.write({ ...data, secrets: data.secrets.filter((secret) => secret.id !== id) });
    this.secretChanged(id);
    return true;
  }

  /** A member who left the team: every secret of their own goes. */
  forgetPerson(person: string): number {
    const data = this.read();
    const gone = (data.secrets ?? []).filter((secret) => secret.person === person).map((secret) => secret.id);
    if (data.github?.[person]) this.setGithubToken(person, null);
    if (!gone.length) return 0;
    this.write({ ...this.read(), secrets: data.secrets!.filter((secret) => secret.person !== person) });
    for (const id of gone) this.secretChanged(id);
    return gone.length;
  }

  /** A deleted bot leaves every secret kept to it; a secret kept only to it goes with it. */
  forgetBot(botId: string): void {
    const data = this.read();
    if (!data.secrets) return;
    const touched: string[] = [];
    const at = this.now();
    const secrets = data.secrets.flatMap((secret) => {
      if (secret.bots === "all" || !secret.bots.includes(botId)) return [secret];
      touched.push(secret.id);
      const bots = secret.bots.filter((id) => id !== botId);
      return bots.length ? [{ ...secret, bots, updatedAt: at }] : [];
    });
    if (!touched.length) return;
    this.write({ ...data, secrets });
    for (const id of touched) this.secretChanged(id);
  }

  /** The items this MCP server may read a `vault:<id>` key from. */
  mcpServerKeys(server: string): string[] {
    return this.read().mcpKeys?.[server] ?? [];
  }

  /** The MCP servers given this item's key. */
  serversUsingKey(id: string): string[] {
    return Object.entries(this.read().mcpKeys ?? {}).filter(([, ids]) => ids.includes(id)).map(([server]) => server);
  }

  /** `server` may read these items' `vault:<id>` keys from now on; what it could read before is kept. */
  grantMcpKeys(server: string, ids: readonly string[]): void {
    if (!ids.length) return;
    const data = this.read();
    const { [server]: current = [], ...others } = data.mcpKeys ?? {};
    this.write({ ...data, mcpKeys: { ...others, [server]: [...new Set([...current, ...ids])] } });
  }

  forgetMcpServer(server: string): void {
    const data = this.read();
    if (!data.mcpKeys?.[server]) return;
    const { [server]: _gone, ...others } = data.mcpKeys;
    const { mcpKeys: _keys, ...rest } = data;
    this.write(Object.keys(others).length ? { ...rest, mcpKeys: others } : rest);
  }

  onePasswordToken(): string | null {
    return this.read().onePassword?.token ?? null;
  }

  setOnePasswordToken(token: string | null): void {
    const data = this.read();
    const { onePassword: _previous, ...rest } = data;
    this.write(token ? { ...rest, onePassword: { token, connectedAt: this.now() } } : rest);
  }

  bitwardenCredentials(): BitwardenCredentials | null {
    const saved = this.read().bitwarden;
    return saved ? { serverUrl: saved.serverUrl, clientId: saved.clientId, clientSecret: saved.clientSecret, password: saved.password } : null;
  }

  setBitwardenCredentials(credentials: BitwardenCredentials | null): void {
    const { bitwarden: _previous, ...rest } = this.read();
    this.write(credentials ? { ...rest, bitwarden: { ...credentials, connectedAt: this.now() } } : rest);
  }

  bitwardenSecretsCredentials(): BitwardenSecretsCredentials | null {
    const saved = this.read().bitwardenSecrets;
    return saved ? { serverUrl: saved.serverUrl, accessToken: saved.accessToken } : null;
  }

  setBitwardenSecretsCredentials(credentials: BitwardenSecretsCredentials | null): void {
    const { bitwardenSecrets: _previous, ...rest } = this.read();
    this.write(credentials ? { ...rest, bitwardenSecrets: { ...credentials, connectedAt: this.now() } } : rest);
  }

  onePasswordGrants(): Record<string, LoginBots> {
    return this.read().onePasswordGrants ?? {};
  }

  /** "all" opens a vault to every bot again. */
  setOnePasswordGrant(vaultId: string, bots: LoginBots): void {
    const data = this.read();
    const { [vaultId]: _previous, ...others } = data.onePasswordGrants ?? {};
    const grants = bots === "all" ? others : { ...others, [vaultId]: bots };
    const { onePasswordGrants: _grants, ...rest } = data;
    this.write(Object.keys(grants).length ? { ...rest, onePasswordGrants: grants } : rest);
  }

  onePasswordItemGrants(): Record<string, LoginBots> {
    return this.read().onePasswordItemGrants ?? {};
  }

  /** null hands the item back to its vault's choice. */
  setOnePasswordItemGrant(key: string, bots: LoginBots | null): void {
    const { [key]: _previous, ...others } = this.onePasswordItemGrants();
    this.setOnePasswordItemGrants(bots === null ? others : { ...others, [key]: bots });
  }

  /** Every item's own bots at once: an item left out goes back to its vault's choice. */
  setOnePasswordItemGrants(grants: Record<string, LoginBots>): void {
    const { onePasswordItemGrants: _grants, ...rest } = this.read();
    this.write(Object.keys(grants).length ? { ...rest, onePasswordItemGrants: grants } : rest);
  }

  /** The GitHub token pasted for one sign-in (sign-in.ts): never a route's answer, never a bot's. */
  githubToken(audience: string): { token: string; login: string } | null {
    const saved = this.read().github?.[audience];
    return saved ? { token: saved.token, login: saved.login } : null;
  }

  setGithubToken(audience: string, saved: { token: string; login: string } | null): void {
    const { github, ...rest } = this.read();
    const { [audience]: _previous, ...others } = github ?? {};
    const next = saved ? { ...others, [audience]: { ...saved, savedAt: this.now() } } : others;
    this.write(Object.keys(next).length ? { ...rest, github: next } : rest);
  }

  addMaskedWord(input: NewMaskedWord): MaskedWordSummary {
    checkMaskedWordValue(input.value);
    const data = this.read();
    if (data.maskedWords?.some((word) => word.value === input.value)) throw new MaskedWordExistsError();
    const word: StoredMaskedWord = { id: randomUUID(), value: input.value, bots: input.bots, createdAt: this.now(), ...(input.label === undefined ? {} : { label: input.label }) };
    this.write({ ...data, maskedWords: [...data.maskedWords ?? [], word] });
    return summarizeMaskedWord(word);
  }

  removeMaskedWord(id: string): boolean {
    const data = this.read();
    if (!data.maskedWords?.some((word) => word.id === id)) return false;
    const kept = data.maskedWords.filter((word) => word.id !== id);
    const { maskedWords: _previous, ...rest } = data;
    this.write(kept.length ? { ...rest, maskedWords: kept } : rest);
    return true;
  }

  listMaskedWords(): MaskedWordSummary[] {
    return (this.read().maskedWords ?? []).map(summarizeMaskedWord).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Security: a custom word's value, for the owner to reveal; only an admin-only route may answer with it. */
  maskedWordValue(id: string): string | null {
    return this.read().maskedWords?.find((word) => word.id === id)?.value ?? null;
  }

  /** What secretValuesFor(botId) masks that `reader` may know of, one row per value and never the value. */
  maskedEntries(botId: string | undefined, reader: VaultReader): MaskedEntry[] {
    const data = this.read();
    return [
      ...githubEntries(data.github, reader),
      ...(reader.team ? loginEntries(data.logins, botId) : []),
      ...(reader.team ? providerEntries(data) : []),
      ...(data.secrets ?? []).filter((secret) => secretMaskedFor(secret, botId) && secretReadable(secret, reader)).map(secretEntry),
      ...(reader.team ? (data.maskedWords ?? []).filter((word) => visibleTo(word.bots, botId)).map((word) => maskedWordEntry(summarizeMaskedWord(word))) : []),
    ];
  }

  wordValuesFor(botId?: string): string[] {
    return (this.read().maskedWords ?? []).filter(word => visibleTo(word.bots, botId)).map(word => word.value);
  }

  /** `includeUnmasked`: also the saved secrets a person kept out of chat masking, for a gate that must still refuse them. */
  secretValuesFor(botId?: string, includeWords = true, includeUnmasked = false): string[] {
    const data = this.read();
    return [
      ...Object.values(data.github ?? {}).map((saved) => saved.token),
      ...data.logins.filter((login) => visibleTo(login.bots, botId)).flatMap((login) => [login.password, ...(login.totp ? [login.totp.secret] : [])]),
      ...(data.onePassword ? [data.onePassword.token] : []),
      ...(data.bitwarden ? [data.bitwarden.clientSecret, data.bitwarden.password] : []),
      ...(data.bitwardenSecrets ? [data.bitwardenSecrets.accessToken] : []),
      ...(data.secrets ?? []).filter((secret) => includeUnmasked ? visibleTo(secret.bots, botId) : secretMaskedFor(secret, botId)).map((secret) => secret.value),
      ...(includeWords ? this.wordValuesFor(botId) : []),
    ];
  }

  /** Every saved value, for tests and callers that have no bot id. */
  secretValues(): string[] {
    return this.secretValuesFor();
  }
}

// Saved secrets, passwords filled this run and recent one-time codes are masked wherever text crosses to a bot or a
// transcript. A value kept to some bots is masked only in their text; text with no bot id keeps every value
// masked. A screenshot cannot be scrubbed.

const MIN_SECRET = 4;
const CODE_MEMORY_MS = 5 * 60_000;
const FILLED_LIMIT = 500;
const FORMS_CACHE_LIMIT = 32;

function htmlEscaped(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}

export function secretForms(value: string): string[] {
  const forms = new Set([value, JSON.stringify(value).slice(1, -1), htmlEscaped(value)]);
  try {
    forms.add(encodeURIComponent(value));
    forms.add(encodeURIComponent(value).replace(/%20/gu, "+"));
    // A submitted form (application/x-www-form-urlencoded) also percent-encodes ! ' ( ) ~, which encodeURIComponent keeps.
    forms.add(new URLSearchParams([["", value]]).toString().slice(1));
  } catch {}
  return [...forms].filter((form) => form.length >= MIN_SECRET);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// Built from the ESC character itself, because a control character in a regex literal fails the no-control-regex lint.
const ESC = String.fromCharCode(27);
const ESCAPE = new RegExp(String.raw`(?:${ESC}|\\(?:u001b|x1b|033|e))\[[0-9;]*[a-z]|\\[nrtbfv0]|\\x[\da-f]{2}|\\u[\da-f]{4}|%(?:25)*[\da-f]{2}|=[\da-f]{2}`, "gi");
const WORD_CHAR = /[A-Za-z0-9_]/u;

function escapeEnds(text: string): Set<number> {
  const ends = new Set<number>();
  for (const match of text.matchAll(ESCAPE)) {
    const end = match.index + match[0].length;
    if (match[0][0] === "%") {
      for (let at = match.index + 3; at < end; at += 2) ends.add(at);
    }
    ends.add(end);
  }
  return ends;
}

function maskMatches(text: string, forms: MaskForm[], words: boolean): string {
  if (!words && !forms.some(f => !f.custom && text.includes(f.text))) return text;
  let escapes: Set<number> | undefined;
  let starts: Int32Array | undefined;
  for (const form of forms) {
    if (words && !form.custom) continue;
    for (let at = text.indexOf(form.text); at !== -1; at = text.indexOf(form.text, at + 1)) {
      const end = at + form.text.length;
      if (form.wholeWord) {
        if (end < text.length && WORD_CHAR.test(text[end]!)) continue;
        if (at && WORD_CHAR.test(text[at - 1]!) && !(escapes ??= escapeEnds(text)).has(at)) continue;
      }
      starts ??= new Int32Array(text.length);
      // Negative ends are word-only matches. An overlap with a credential must be masked in full before other scrubbers run.
      const prior = starts[at]!;
      starts[at] = Math.max(end, Math.abs(prior)) * (form.custom && prior <= 0 ? -1 : 1);
    }
  }
  if (!starts) return text;
  const parts: string[] = [];
  let last = 0;
  for (let i = 0; i < starts.length; ) {
    if (!starts[i]) { i++; continue; }
    const begin = i;
    let end = Math.abs(starts[i]!), hide = words;
    while (i < end) {
      const match = starts[i++]!;
      if (match > 0) hide = true;
      end = Math.max(end, Math.abs(match));
    }
    if (!hide) continue;
    parts.push(text.slice(last, begin), HELD_SECRET_MASK);
    last = end;
  }
  return parts.join("") + text.slice(last);
}

/** `custom`: the form comes only from a custom word, so it is masked after every credential. */
type MaskForm = { text: string; wholeWord: boolean; custom: boolean };

// A room or member memory layer belongs to its base bot, so a scoped value follows that bot into the layer.
const visibleTo = (bots: LoginBots, botId?: string): boolean => !botId || loginUsableBy({ bots }, baseBotId(botId));
const widen = (bots: LoginBots | undefined, more: LoginBots): LoginBots => bots === undefined ? more : bots === "all" || more === "all" ? "all" : [...new Set([...bots, ...more])];

type MaskSource = Pick<VaultStore, "version" | "secretValuesFor"> & Partial<Pick<VaultStore, "wordValuesFor">>;

export class HeldSecrets {
  private readonly filled = new Map<string, LoginBots>();
  private readonly codes = new Map<string, { until: number; bots: LoginBots }>();
  private readonly forms = new Map<string, { forms: MaskForm[]; builtFor: number; builtFilled: number }>();
  private filledVersion = 0;
  private readonly stored: MaskSource;
  private readonly now: () => number;

  constructor(stored: MaskSource, now: () => number = Date.now) {
    this.stored = stored;
    this.now = now;
  }

  remember(value: string, kind: "password" | "code", bots: LoginBots = "all"): void {
    if (!value) return;
    if (kind === "code") {
      const now = this.now();
      const previous = this.codes.get(value);
      const stillHeld = previous && previous.until > now ? previous.bots : undefined;
      this.codes.set(value, { until: now + CODE_MEMORY_MS, bots: widen(stillHeld, bots) });
      return;
    }
    if (value.length < MIN_SECRET) return;
    if (this.filled.has(value)) {
      this.filled.set(value, widen(this.filled.get(value), bots));
      this.filledVersion++;
      return;
    }
    if (this.filled.size >= FILLED_LIMIT) this.filled.delete(this.filled.keys().next().value!);
    this.filled.set(value, bots);
    this.filledVersion++;
  }

  private currentForms(botId: string | undefined): MaskForm[] {
    const key = botId ?? "";
    const cached = this.forms.get(key);
    if (!cached || cached.builtFor !== this.stored.version || cached.builtFilled !== this.filledVersion) {
      const all = new Map<string, MaskForm>();
      const add = (value: string, custom: boolean) => {
        const wholeWord = custom && value.length < 16 && WORD_CHAR.test(value[0]!) && WORD_CHAR.test(value.at(-1)!);
        for (const text of secretForms(value)) {
          const prior = all.get(text);
          // The same text from a credential stays a credential, and masks as a substring, whatever a word says.
          if (!wholeWord || !prior) all.set(text, { text, wholeWord, custom: custom && (prior?.custom ?? true) });
        }
      };
      for (const value of this.stored.secretValuesFor(botId, false)) add(value, false);
      for (const [value, bots] of this.filled) if (visibleTo(bots, botId)) add(value, false);
      for (const value of this.stored.wordValuesFor?.(botId) ?? []) add(value, true);
      if (!this.forms.has(key) && this.forms.size >= FORMS_CACHE_LIMIT) this.forms.delete(this.forms.keys().next().value!);
      this.forms.set(key, { forms: [...all.values()], builtFor: this.stored.version, builtFilled: this.filledVersion });
    }
    return this.forms.get(key)!.forms;
  }

  /** The values a viewer holds, before encoding: a caller keeping only a prefix of a text asks with these, so a value
   * that looks one way in the store and another in the text is still recognised at its start. */
  values(botId?: string): string[] {
    const values = this.stored.secretValuesFor(botId);
    const filled = [...this.filled].filter(([, bots]) => visibleTo(bots, botId)).map(([value]) => value);
    return [...new Set([...values, ...filled])].filter((value) => value.length >= MIN_SECRET);
  }

  /** Both steps, credentials first. Registered with the scrubber registry, the steps run apart: see `attach`. */
  scrub(text: string, botId?: string): string {
    return this.scrubWords(this.scrubCredentials(text, botId), botId);
  }

  /** Whether `text` holds a saved credential in any form, masked in chat or not and kept to any bot. Words are left out. */
  holdsCredential(text: string): boolean {
    return text !== "" && this.stored.secretValuesFor(undefined, false, true).some((value) => secretForms(value).some((form) => text.includes(form)));
  }

  /** Registers the two steps so every credential scrubber runs before the words one. A word that overlaps a credential
   * another scrubber holds (Telegram's, Boat's) would otherwise mask part of it first, and that scrubber's exact match
   * would no longer find the rest. Returns its removal. */
  attach(): () => void {
    const removeCredentials = addHeldSecretScrubber((text, botId) => this.scrubCredentials(text, botId));
    const removeWords = addHeldWordScrubber((text, botId) => this.scrubWords(text, botId));
    const removeScreen = addHeldCredentialScreen((text) => this.holdsCredential(text));
    return () => { removeCredentials(); removeWords(); removeScreen(); };
  }

  private maskForms(text: string, botId: string | undefined, custom: boolean): string {
    return maskMatches(text, this.currentForms(botId), custom);
  }

  scrubWords(text: string, botId?: string): string {
    return text ? this.maskForms(text, botId, true) : text;
  }

  scrubCredentials(text: string, botId?: string): string {
    if (!text) return text;
    let out = this.maskForms(text, botId, false);
    if (this.codes.size) {
      const now = this.now();
      for (const [code, entry] of this.codes) {
        if (entry.until <= now) { this.codes.delete(code); continue; }
        if (!visibleTo(entry.bots, botId)) continue;
        if (out.includes(code)) out = out.replace(new RegExp(`(?<!\\d)${escapeRegExp(code)}(?!\\d)`, "gu"), HELD_SECRET_MASK);
      }
    }
    return out;
  }
}
