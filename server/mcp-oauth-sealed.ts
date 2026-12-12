// Where MCP sign-ins are kept:
//  - Packaged desktop app, when the system has real encryption: mcp-oauth.sealed beside mcp-oauth.json, sealed under a
//    key the app keeps in the operating system's encrypted credential document. The key arrives in OMB_MCP_SIGN_IN_KEY
//    at start and is dropped from the environment at once. It never changes, so the server still writes every change
//    itself, synchronously, and a spent refresh token is marked on disk before it is sent.
//  - Anywhere else (from source, a server install, a Cloud, or a Linux desktop without a keyring): mcp-oauth.json,
//    owner-only (0600), in plain text.
//  - A packaged app that could not read its credential document this launch (empty OMB_MCP_SIGN_IN_KEY), in a folder
//    whose sign-ins are already sealed: nothing is read or written on disk. Sign-ins show signed out and a new one is
//    refused, never kept in plain text. A folder never sealed keeps using its plain file.
// Neither file is in a backup, and the key never leaves the credential document.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { writeFileAtomic } from "./atomic.ts";

export const MCP_SIGN_IN_KEY_ENV = "OMB_MCP_SIGN_IN_KEY";
export const MCP_SIGN_INS_LOCKED = "The operating system's credential store could not be read this launch, so this sign-in cannot be saved. Restart the app and try again.";

export type SignInSeal = { kind: "plain" } | { kind: "sealed"; key: Buffer } | { kind: "locked" };

export interface SignInDocument {
  servers: Record<string, { tokens?: unknown; clientSecret?: string }>;
  spentRefresh: Record<string, string>;
}

export interface SignInBacking<T extends SignInDocument> {
  /** The kept document, or null when there is none or it cannot be read. */
  load(): T | null;
  save(document: T): void;
}

export function takeSignInSeal(env: NodeJS.ProcessEnv = process.env): SignInSeal {
  const value = env[MCP_SIGN_IN_KEY_ENV];
  delete env[MCP_SIGN_IN_KEY_ENV];
  if (value === undefined) return { kind: "plain" };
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

function plainBacking<T extends SignInDocument>(file: string, parse: (raw: unknown) => T | null): SignInBacking<T> {
  return {
    load: () => parse(readJson(file)),
    save(document) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileAtomic(file, JSON.stringify(document, null, 2), { mode: 0o600 });
    },
  };
}

function lockedBacking<T extends SignInDocument>(): SignInBacking<T> {
  let held: T | null = null;
  return {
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

function seal(key: Buffer, content: Sealed): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(content), "utf8"), cipher.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") });
}

function unseal(key: Buffer, text: string): Sealed {
  const { v, iv, tag, data } = JSON.parse(text) as Record<string, unknown>;
  if (v !== 1 || typeof iv !== "string" || typeof tag !== "string" || typeof data !== "string") throw new Error("not a sealed sign-in file");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  const opened = JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8")) as Sealed;
  if (!opened || typeof opened !== "object" || !("store" in opened)) throw new Error("not a sealed sign-in file");
  return opened;
}

function sealedBacking<T extends SignInDocument>(file: string, key: Buffer, parse: (raw: unknown) => T | null): SignInBacking<T> {
  const sealedFile = sealedFileOf(file);
  // The digest of the plain file last moved in: a plain file that could not be removed is never merged a second time,
  // where its refresh tokens would replace ones rotated since.
  let migrated: string | undefined;
  // A sealed file this key cannot open (another key, damage) is set aside before the first write, never overwritten.
  let unreadable = false;

  const open = (): Sealed | null => {
    let text: string;
    try {
      text = readFileSync(sealedFile, "utf8");
    } catch (error) {
      unreadable = (error as NodeJS.ErrnoException).code !== "ENOENT";
      return null;
    }
    try {
      const opened = unseal(key, text);
      unreadable = false;
      return opened;
    } catch {
      unreadable = true;
      return null;
    }
  };

  const write = (store: T): void => {
    mkdirSync(dirname(sealedFile), { recursive: true });
    if (unreadable) {
      try { renameSync(sealedFile, `${sealedFile}.unreadable-${Date.now()}`); } catch {}
      unreadable = false;
    }
    writeFileAtomic(sealedFile, seal(key, { store, ...(migrated ? { migrated } : {}) }), { mode: 0o600 });
  };

  // Seal what the plain file holds, read it back, and only then remove the plain file: a crash at any step leaves a
  // sign-in in one place or both. When both hold one for a server, the plain one wins if it carries tokens (only an
  // older or a from-source run can have written it after a move); one without tokens never replaces a sealed sign-in.
  const plain = (() => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  })();
  if (plain !== null) {
    const digest = createHash("sha256").update(plain).digest("hex");
    const before = open();
    if (before?.migrated !== digest) {
      const sealedDoc = before ? parse(before.store) : null;
      const plainDoc = parse(readJson(file));
      const merged = {
        ...(sealedDoc ?? plainDoc ?? { servers: {}, spentRefresh: {} }),
        servers: { ...sealedDoc?.servers, ...Object.fromEntries(Object.entries(plainDoc?.servers ?? {})
          .filter(([name, record]) => record.tokens !== undefined || sealedDoc?.servers[name]?.tokens === undefined)) },
        spentRefresh: { ...sealedDoc?.spentRefresh, ...plainDoc?.spentRefresh },
      } as T;
      migrated = digest;
      write(merged);
      const after = open();
      if (after?.migrated !== digest || !isDeepStrictEqual(parse(after.store), parse(merged))) throw new Error("the sealed sign-ins did not read back");
    }
    try {
      rmSync(file, { force: true });
    } catch (error) {
      console.warn(`[mcp sign-in] sealed the sign-ins but could not remove the plain file: ${(error as Error).message}`);
    }
  }

  return {
    load() {
      const opened = open();
      migrated = opened?.migrated;
      return opened ? parse(opened.store) : null;
    },
    save: write,
  };
}

export function signInBacking<T extends SignInDocument>(file: string, how: SignInSeal, parse: (raw: unknown) => T | null): SignInBacking<T> {
  if (how.kind === "plain") return plainBacking(file, parse);
  // Only sign-ins already sealed in this folder wait for the credential store; a plain file stays in use as before.
  if (how.kind === "locked") return existsSync(sealedFileOf(file)) ? lockedBacking() : plainBacking(file, parse);
  try {
    return sealedBacking(file, how.key, parse);
  } catch (error) {
    // The plain file is still there and still owner-only: use it this launch, and move it on the next.
    console.warn(`[mcp sign-in] could not seal sign-ins, kept in the owner-only file this launch: ${(error as Error).message}`);
    return plainBacking(file, parse);
  }
}
