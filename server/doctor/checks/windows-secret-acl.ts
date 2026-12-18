// On Windows the owner-only boundary is the file's ACL, not its mode bits: Node writes 0600 and Windows ignores it,
// so a secret file carries whatever ACL it was given. A file the app wrote itself inherits the data folder's, and
// that folder lives under the account's own home, whose ACL already names the owner alone. A file copied in from
// elsewhere — a backup restored by hand, a folder moved in — keeps the source's ACL, and can then be read by
// anyone the source folder allowed.
//
// So the check asks the file who may read it, and the repair takes that away from everyone but the owner, SYSTEM
// and the administrators. The ACL is read and set with `icacls`, which ships with Windows; nothing else is needed
// and no other platform's rule changes.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

import type { DoctorCheck } from "../types.ts";

/** One entry of a file's access control list. */
export interface AclEntry {
  /** The account the entry names: a user, a group, `Everyone`, `SYSTEM`, `Administrators`. */
  identity: string;
  /** What the entry allows, in the words `icacls` prints: `F` (full), `R` (read), `RX` (read and execute), … */
  rights: string;
  /** Whether the entry comes from the folder above the file. */
  inherited: boolean;
}

/** The accounts whose access to a secret file is expected: the owner, and the two that administer the machine. */
const ADMIN = ["SYSTEM", "Administrators"];

/** Rights that let another account read a file's contents. */
const READS = ["R", "RX", "M", "F", "W", "WD", "S"];

/** Whether an account is one of the two that administer the machine, in any language. */
export function isAdmin(identity: string): boolean {
  const name = identity.trim().toUpperCase();
  return ADMIN.some((admin) => name === admin.toUpperCase() || name.endsWith(`\\${admin.toUpperCase()}`));
}

/** Whether an account's entry lets it read the file's contents. */
export function reads(entry: AclEntry): boolean {
  return READS.some((right) => entry.rights.toUpperCase().includes(right));
}

/**
 * The ACL of a file, as `icacls` prints it: the path on the first line, then one entry per line.
 * `icacls` writes `ACCOUNT:(I)(F)`, where `(I)` marks an inherited entry.
 *
 * `icacls` does not name the owner, so the owner is asked for separately (`icacls` alone cannot say who owns the
 * file). The path is stripped by the caller, which knows it: an account name may itself contain spaces
 * (`NT AUTHORITY\SYSTEM`), so the line cannot be split on the first space.
 */
export function parseAcl(output: string, path?: string): AclEntry[] {
  const entries: AclEntry[] = [];
  for (const raw of output.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || /^Successfully processed/i.test(line) || /^Failed processing/i.test(line)) continue;
    // The first line starts with the path `icacls` was given; the account follows it.
    if (path) {
      const at = line.indexOf(path);
      if (at === 0) line = line.slice(path.length).trim();
    }
    const match = /^(?<identity>.+?):\((?<flags>[^)]*)\)(?:\((?<rights>[^)]*)\))?/u.exec(line);
    if (!match?.groups) continue;
    const flags = match.groups.flags ?? "";
    const rights = match.groups.rights ?? flags;
    entries.push({ identity: match.groups.identity!.trim(), rights, inherited: flags.includes("I") });
  }
  return entries;
}

/** The owner of a file, as Windows names it; null when it cannot be read. */
export function readOwner(path: string): string | null {
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-Acl -LiteralPath '${path.replace(/'/gu, "''")}').Owner`],
      { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const owner = out.trim();
    return owner || null;
  } catch {
    return null;
  }
}

/** The ACL of a file, or null when it cannot be read. */
export function readAcl(path: string): { owner: string; entries: AclEntry[] } | null {
  let out: string;
  try {
    out = execFileSync("icacls", [path], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
  const entries = parseAcl(out, path);
  if (!entries.length) return null;
  const owner = readOwner(path);
  if (!owner) return null;
  return { owner, entries };
}

/** The accounts other than the owner, SYSTEM and the administrators that may read the file. */
export function readersOf(acl: { owner: string; entries: readonly AclEntry[] }): string[] {
  const readers = new Set<string>();
  for (const entry of acl.entries) {
    if (!reads(entry)) continue;
    if (isAdmin(entry.identity)) continue;
    if (entry.identity.trim() && entry.identity.trim() === acl.owner.trim()) continue;
    readers.add(entry.identity.trim());
  }
  return [...readers];
}

/**
 * Makes a file readable only by its owner, SYSTEM and the administrators.
 *
 * `/grant:r` only replaces the grants of the accounts it names, so every other account has to be removed
 * one by one. The accounts are taken from the ACL that was just read, so nothing is removed by guesswork.
 * The owner is never removed and is granted back by name: without that entry the owner could not read its own
 * file any more.
 */
export function applyOwnerOnly(path: string, acl?: { owner?: string; entries: readonly AclEntry[] } | null): boolean {
  try {
    // The inherited entries go first: they are where "Everyone" and "Users" usually come from.
    execFileSync("icacls", [path, "/inheritance:r"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const owner = acl?.owner ?? readOwner(path);
    const entries = acl?.entries ?? [];
    for (const entry of entries) {
      if (isAdmin(entry.identity)) continue;
      if (owner && entry.identity.trim() === owner.trim()) continue;
      try {
        execFileSync("icacls", [path, "/remove", entry.identity], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      } catch {
        // An account that cannot be removed (the owner, or one already gone) is left as it is.
      }
    }
    // The owner keeps full control; SYSTEM and the administrators are put back, so a backup or an administrator
    // can still read the file.
    const grants = ["*S-1-5-18:(F)", "*S-1-5-32-544:(F)"];
    if (owner) grants.push(`${owner}:(F)`);
    execFileSync("icacls", [path, "/grant:r", ...grants], {
      encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export interface WindowsAclDeps {
  /** The access control list of a file, or null when it cannot be read. */
  read(path: string): { owner: string; entries: AclEntry[] } | null;
  /** Makes a file owner-only, given the access control list that was read. False when it could not. */
  apply(path: string, acl?: { owner?: string; entries: readonly AclEntry[] } | null): boolean;
}

/** The real dependencies, on Windows. */
export function windowsAclDeps(): WindowsAclDeps {
  return { read: readAcl, apply: applyOwnerOnly };
}

export interface WindowsAclCheckOptions extends WindowsAclDeps {
  /** The files to look at; the same list the POSIX check uses. */
  files?: readonly string[];
}

/** The Windows ACL check: a secret file others may read is a problem, and the repair takes that away. */
export function windowsAclCheck(deps: Partial<WindowsAclCheckOptions> = {}): DoctorCheck {
  const read = deps.read ?? windowsAclDeps().read;
  const apply = deps.apply ?? windowsAclDeps().apply;
  const files = deps.files ?? [];
  const name = (path: string) => path.split(/[\\/]/u).pop() ?? path;
  return {
    id: "secret-modes",
    title: "Private files",
    looksAt: files.join(", "),
    check(ctx) {
      const loose: Array<{ path: string; readers: string[]; owner: string; entries: AclEntry[] }> = [];
      for (const file of files) {
        const path = `${ctx.dataDir}\\${file}`;
        if (!existsSync(path)) continue;
        const acl = read(path);
        if (!acl) continue;
        const readers = readersOf(acl);
        if (readers.length) loose.push({ path, readers, owner: acl.owner, entries: acl.entries });
      }
      if (!loose.length) return { status: "ok", summary: "Only the server's user can read them." };
      return {
        status: "problem", fixable: true, detail: loose,
        summary: `Others can read ${loose.map((file) => name(file.path)).join(", ")}.`,
      };
    },
    fix(_ctx, finding, backup) {
      const loose = finding.detail as Array<{ path: string; readers: string[]; owner: string; entries: AclEntry[] }>;
      const done: string[] = [];
      for (const file of loose) {
        backup.note("secret-modes", `made owner-only; these could read it: ${file.readers.join(", ")}`, file.path);
        if (apply(file.path, { owner: file.owner, entries: file.entries })) done.push(name(file.path));
      }
      if (!done.length) return "Could not make any of them owner-only.";
      return `Made ${done.join(", ")} owner-only.`;
    },
  };
}
