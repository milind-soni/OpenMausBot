// Where MCP sign-ins are kept:
//  - Packaged desktop app, when the system has real encryption: mcp-oauth.sealed beside mcp-oauth.json, sealed under a
//    key the app keeps in the operating system's encrypted credential document. The key arrives in OMB_MCP_SIGN_IN_KEY
//    at start and is dropped from the environment at once. It never changes, so the server still writes every change
//    itself, synchronously, and a spent refresh token is marked on disk before it is sent.
//  - Anywhere else (from source, a server install, a Cloud, a Team Cloud member's own sign-ins, or a Linux desktop
//    without a keyring): mcp-oauth.json, owner-only (0600), in plain text.
//  - A packaged app that could not read its credential document this launch (empty OMB_MCP_SIGN_IN_KEY), in a folder
//    whose sign-ins are already sealed: nothing is read or written on disk. Sign-ins show locked and a new one is
//    refused, never kept in plain text. A folder never sealed keeps using its plain file.
// Neither file is in a backup, and the key never leaves the credential document.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { writeFileAtomic } from "./atomic.ts";
import { USER_ERROR } from "./user-errors.ts";

export const MCP_SIGN_IN_KEY_ENV = "OMB_MCP_SIGN_IN_KEY";
/** Why no sign-in can be kept now: the desktop app could not read its saved keys, or the sealed sign-ins could not be
 * read just now. */
export type SignInLock = "keys" | "read";
export const SIGN_IN_LOCK_ERROR = { keys: "serverError.mcp.signInsLocked", read: "serverError.mcp.signInsUnreadable" } as const;
export const MCP_SIGN_INS_LOCKED = USER_ERROR[SIGN_IN_LOCK_ERROR.keys];
/** How many set-aside copies (sealed files another key wrote, plain files that did not parse) are kept, newest first. */
const KEPT_ASIDE = 3;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type SignInSeal = { kind: "plain" } | { kind: "sealed"; key: Buffer } | { kind: "locked" };

export interface SignInRecord {
  tokens?: { refresh?: string; expiresAt?: number };
  clientSecret?: string;
}

export interface SignInDocument<R extends SignInRecord = SignInRecord> {
  servers: Record<string, R>;
  spentRefresh: Record<string, string>;
  /** When each spent refresh token went out, when the store keeps the time. */
  spentAt?: Record<string, number>;
}

export interface SignInParsers<R extends SignInRecord> {
  /** The whole document, or null when it is not one. */
  document: (raw: unknown) => SignInDocument<R> | null;
  /** One server's record, or null when it is not one. */
  record: (raw: unknown) => R | null;
}

export interface SignInBacking<R extends SignInRecord> {
  /** Set when nothing may be kept now: sign-ins show locked and a new one is refused. */
  readonly lock: SignInLock | null;
  /** The kept document, or null when there is none or it cannot be read. */
  load(): SignInDocument<R> | null;
  save(document: SignInDocument<R>): void;
}

export const PLAIN_SIGN_INS: SignInSeal = { kind: "plain" };

export function takeSignInSeal(env: NodeJS.ProcessEnv = process.env): SignInSeal {
  const value = env[MCP_SIGN_IN_KEY_ENV];
  delete env[MCP_SIGN_IN_KEY_ENV];
  if (value === undefined) return PLAIN_SIGN_INS;
  const key = Buffer.from(value, "base64");
  return key.length === 32 ? { kind: "sealed", key } : { kind: "locked" };
}

/** Taken when the server loads, before it starts anything: no process it starts may inherit the key. */
export const DESKTOP_SIGN_IN_SEAL = takeSignInSeal();

export const sealedFileOf = (file: string): string => `${file.replace(/\.json$/, "")}.sealed`;

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

function plainBacking<R extends SignInRecord>(file: string, parsers: SignInParsers<R>): SignInBacking<R> {
  return {
    lock: null,
    load: () => parsers.document(readJson(file)),
    save(document) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileAtomic(file, JSON.stringify(document, null, 2), { mode: 0o600 });
    },
  };
}

function lockedBacking<R extends SignInRecord>(lock: SignInLock): SignInBacking<R> {
  let held: SignInDocument<R> | null = null;
  return {
    lock,
    load: () => (held ? structuredClone(held) : null),
    save(document) {
      const secret = Object.keys(document.spentRefresh).length > 0
        || Object.values(document.servers).some((record) => record.tokens !== undefined || record.clientSecret !== undefined);
      if (secret) throw new Error(MCP_SIGN_INS_LOCKED);
      held = structuredClone(document);
    },
  };
}

interface Sealed { store: unknown; migrated?: string }

/** Bound into every seal, so a sealed file only opens as the kind of file it was written as. */
const purposeOf = (sealedFile: string) => Buffer.from(`openmausbot mcp sign-ins v1 ${basename(sealedFile)}`);

function seal(key: Buffer, purpose: Buffer, content: Sealed): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(purpose);
  const data = Buffer.concat([cipher.update(JSON.stringify(content), "utf8"), cipher.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") });
}

/** Throws when the text is not a seal this key and purpose wrote (another key, a changed or damaged file). */
function unseal(key: Buffer, purpose: Buffer, text: string): Sealed {
  const { v, iv, tag, data } = Object(JSON.parse(text)) as Record<string, unknown>;
  if (v !== 1 || typeof iv !== "string" || typeof tag !== "string" || typeof data !== "string") throw new Error("not a sealed sign-in file");
  const nonce = Buffer.from(iv, "base64");
  const authTag = Buffer.from(tag, "base64");
  if (nonce.length !== IV_BYTES || authTag.length !== TAG_BYTES) throw new Error("not a sealed sign-in file");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(purpose);
  decipher.setAuthTag(authTag);
  const opened = Object(JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8"))) as Sealed;
  if (!("store" in opened)) throw new Error("not a sealed sign-in file");
  return opened;
}

/** What reading the sealed file found: nothing there, a seal this key opens, one it cannot open, or a read that failed. */
type Found = { kind: "absent" } | { kind: "open"; sealed: Sealed } | { kind: "foreign" } | { kind: "failed"; error: Error };

const markFor = (sealedMark: string | undefined, plainMark: string | undefined, refresh: string | undefined) =>
  // Either side's mark that names the refresh token kept is the one that guards it.
  [sealedMark, plainMark].find((mark) => mark !== undefined && mark === refresh) ?? sealedMark ?? plainMark;

/** When the mark that guards the refresh token kept went out: a time means nothing beside another mark, and both files
 * can name the same mark, so the later send is the one that says how recently it was presented. */
const timeFor = <R extends SignInRecord>(sealedDoc: SignInDocument<R> | null, plain: SignInDocument<R>, name: string, mark: string): number | undefined => {
  const times = [
    sealedDoc?.spentRefresh[name] === mark ? sealedDoc.spentAt?.[name] : undefined,
    plain.spentRefresh[name] === mark ? plain.spentAt?.[name] : undefined,
  ].filter((at): at is number => at !== undefined);
  return times.length ? Math.max(...times) : undefined;
};

/** The sealed record stays unless the plain one is demonstrably newer: it holds tokens the sealed one lacks, or tokens
 * that expire later. The spent mark kept is the one that guards the refresh token kept, with the time it went out. */
export function mergeSignIns<R extends SignInRecord>(sealedDoc: SignInDocument<R> | null, plain: SignInDocument<R>): SignInDocument<R> {
  const servers: Record<string, R> = { ...sealedDoc?.servers };
  const spentRefresh = { ...sealedDoc?.spentRefresh };
  const spentAt: Record<string, number> = {};
  for (const [name, record] of Object.entries(plain.servers)) {
    const held = servers[name];
    const newer = !held || (record.tokens !== undefined && (held.tokens === undefined
      || (record.tokens.expiresAt ?? -Infinity) > (held.tokens.expiresAt ?? Infinity)));
    if (newer) servers[name] = record;
  }
  for (const name of new Set([...Object.keys(spentRefresh), ...Object.keys(plain.spentRefresh)])) {
    const mark = markFor(spentRefresh[name], plain.spentRefresh[name], servers[name]?.tokens?.refresh);
    if (mark === undefined) continue;
    spentRefresh[name] = mark;
    const at = timeFor(sealedDoc, plain, name, mark);
    if (at !== undefined) spentAt[name] = at;
  }
  return { servers, spentRefresh, ...(Object.keys(spentAt).length ? { spentAt } : {}) };
}

let toldPlainLeft = false;

function sealedBacking<R extends SignInRecord>(file: string, key: Buffer, parsers: SignInParsers<R>): SignInBacking<R> {
  const sealedFile = sealedFileOf(file);
  const purpose = purposeOf(sealedFile);
  const folder = dirname(sealedFile);
  const asidePrefix = `${basename(sealedFile)}.unreadable-`;
  // The digest of the plain file last moved in: a plain file that could not be removed is never merged a second time,
  // where its refresh tokens would replace ones rotated since.
  let migrated: string | undefined;
  // What the last load found: a document derived from a failed or foreign read must never be written over the file.
  let lastLoad: Found["kind"] = "absent";
  let plainLeft = false;
  let plainUnparsed = false;

  const find = (path = sealedFile): Found => {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "failed", error: error as Error };
    }
    try {
      return { kind: "open", sealed: unseal(key, purpose, text) };
    } catch {
      return { kind: "foreign" };
    }
  };

  const unparsedPrefix = `${basename(file)}.unparsed-`;
  const copies = (prefix: string): string[] => {
    try {
      return readdirSync(folder).filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
        .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
    } catch {
      return [];
    }
  };
  /** Moves a file to a new set-aside name under `prefix`; throws when it cannot. Prunes nothing. */
  const moveAside = (from: string, prefix: string): void => {
    let at = Date.now();
    while (existsSync(join(folder, `${prefix}${at}`))) at += 1;
    renameSync(from, join(folder, `${prefix}${at}`));
  };
  const prune = (prefix: string): void => {
    for (const old of copies(prefix).slice(KEPT_ASIDE)) rmSync(join(folder, old), { force: true });
  };

  const removePlain = (): void => {
    try {
      if (plainUnparsed) {
        moveAside(file, unparsedPrefix);
        prune(unparsedPrefix);
      } else rmSync(file, { force: true });
      plainLeft = false;
      plainUnparsed = false;
    } catch (error) {
      plainLeft = true;
      if (!toldPlainLeft) console.warn(`[mcp sign-in] could not remove the plain sign-in file yet; trying again on each change: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
      toldPlainLeft = true;
    }
  };

  const write = (store: SignInDocument<R>): void => {
    if (lastLoad === "failed") throw new Error("the sealed sign-ins could not be read just now, so nothing was saved");
    const now = find();
    if (now.kind === "failed") throw new Error("the sealed sign-ins could not be read just now, so nothing was saved");
    if (now.kind === "open" && lastLoad === "foreign") throw new Error("the sealed sign-ins changed while they were being saved");
    mkdirSync(folder, { recursive: true });
    if (now.kind === "foreign") {
      moveAside(sealedFile, asidePrefix);
      prune(asidePrefix);
    }
    writeFileAtomic(sealedFile, seal(key, purpose, { store, ...(migrated ? { migrated } : {}) }), { mode: 0o600 });
    lastLoad = "open";
    if (plainLeft || plainUnparsed) removePlain();
  };

  const load = (): SignInDocument<R> | null => {
    const found = find();
    lastLoad = found.kind;
    if (found.kind !== "open") return null;
    migrated = found.sealed.migrated;
    return parsers.document(found.sealed.store);
  };

  // A file another key wrote may be set aside here earlier and this key's own one with it: when the key that opens an
  // aside copy comes back, that copy is the current one again. It is moved into place before anything is pruned.
  let current = find();
  // A read that failed now may work later: nothing is moved, merged or removed this time, and writes wait for a read.
  if (current.kind === "failed") {
    lastLoad = "failed";
    return { get lock() { return lastLoad === "failed" ? "read" : null; }, load, save: write };
  }
  if (current.kind !== "open") {
    const own = copies(asidePrefix).find((name) => find(join(folder, name)).kind === "open");
    if (own) {
      const ownPath = join(folder, own);
      if (current.kind === "foreign") moveAside(sealedFile, asidePrefix);
      renameSync(ownPath, sealedFile);
      prune(asidePrefix);
      current = find();
    }
  }

  // Seal what the plain file holds, read it back, and only then remove the plain file: a crash at any step leaves a
  // sign-in in one place or both. A plain file that does not parse is never removed, only set aside at the first write;
  // a record in it that does not parse keeps the file aside too, and the others move in.
  const plain = (() => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  })();
  if (plain !== null) {
    const digest = createHash("sha256").update(plain).digest("hex");
    const before = current.kind === "open" ? current.sealed : null;
    let raw: unknown;
    try {
      raw = JSON.parse(plain);
    } catch {
      raw = undefined;
    }
    const { servers: rawServers, spentRefresh: rawSpent, spentAt: rawSentAt } = Object(raw) as Record<string, unknown>;
    const servers: Record<string, R> = {};
    let lost = rawServers !== undefined && (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers));
    for (const [name, value] of Object.entries(lost ? {} : rawServers ?? {})) {
      const record = parsers.record(value);
      if (record) servers[name] = record;
      else lost = true;
    }
    const spentRefresh = Object.fromEntries(Object.entries(rawSpent && typeof rawSpent === "object" && !Array.isArray(rawSpent) ? rawSpent : {})
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0));
    const spentAt = Object.fromEntries(Object.entries(rawSentAt && typeof rawSentAt === "object" && !Array.isArray(rawSentAt) ? rawSentAt : {})
      .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      plainUnparsed = true;
    } else if (before?.migrated === digest) {
      // Moved in already; one that did not parse whole is set aside, never deleted.
      plainUnparsed = lost;
      removePlain();
    } else {
      const merged = mergeSignIns(before ? parsers.document(before.store) : null, { servers, spentRefresh, spentAt });
      migrated = digest;
      write(merged);
      const after = find();
      if (after.kind !== "open" || after.sealed.migrated !== digest || !isDeepStrictEqual(parsers.document(after.sealed.store), parsers.document(merged))) {
        throw new Error("the sealed sign-ins did not read back");
      }
      plainUnparsed = lost;
      removePlain();
    }
  }

  return { get lock() { return lastLoad === "failed" ? "read" : null; }, load, save: write };
}

export function signInBacking<R extends SignInRecord>(file: string, how: SignInSeal, parsers: SignInParsers<R>): SignInBacking<R> {
  if (how.kind === "plain") return plainBacking(file, parsers);
  // Only sign-ins already sealed in this folder wait for the credential store; a plain file stays in use as before.
  if (how.kind === "locked") return existsSync(sealedFileOf(file)) ? lockedBacking("keys") : plainBacking(file, parsers);
  try {
    return sealedBacking(file, how.key, parsers);
  } catch (error) {
    if (existsSync(sealedFileOf(file)) || !existsSync(file)) {
      // Sealed sign-ins exist (a plain file beside them is older), or there is nothing in plain text: keep nothing this
      // launch rather than run on a stale plain copy or start a new one.
      console.warn(`[mcp sign-in] the sealed sign-ins could not be read this launch: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
      return lockedBacking("read");
    }
    // The plain file is still there and still owner-only: use it this launch, and move it on the next.
    console.warn(`[mcp sign-in] could not seal sign-ins, kept in the owner-only file this launch: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
    return plainBacking(file, parsers);
  }
}
