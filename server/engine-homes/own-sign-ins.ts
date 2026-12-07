// A personal plan's engine sign-in on a Team Cloud (layout.ts EngineFolder.personal: a Claude subscription, Free to
// Enterprise). Its provider allows it for the purchaser's own use only, so on a team it is each person's own: it lives in
// their own engine home, only their own conversations (their private chats and the routines there) run on it, and no
// other home, box or the team's place ever holds a copy. An API key, an endpoint or Bedrock is billed to its owner and
// stays the team's. A Team Cloud that kept one as the team's moves it, once, to the admin who signed it in.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";

import { memberAudience } from "../audience.ts";
import { personKey } from "../person-key.ts";
import { audienceHome, audienceHomes, engineHomesRoot, homedSpawn, type SharedFile } from "./layout.ts";

const MARKER = ".own-sign-ins.json";
/** Beside the team's file, under a name no engine reads: a sign-in nobody could be shown to own is kept, never served. */
export const HELD_SUFFIX = ".held";

const fileStats = (path: string): Stats | null => {
  try { const stats = statSync(path); return stats.isFile() ? stats : null; } catch { return null; }
};

/** Every personal sign-in file is there (a person's own sign-in in their home). */
export function ownSignInIn(files: readonly SharedFile[]): boolean {
  return files.length > 0 && files.every((file) => fileStats(file.target) !== null);
}

/** In a home that is no one person's own (the team's, a group chat's, a conversation shared with someone), no personal
 * sign-in is kept: a copy found there is removed. */
export function settleOwnSignIns(files: readonly SharedFile[], own: boolean): void {
  if (own) return;
  for (const file of files) {
    try { rmSync(file.target, { force: true }); } catch {}
  }
}

/** Who signed this engine account in, by the admin activity log: the address of the newest admin session that finished a
 * sign-in to it (`engine.auth-complete`). Null when the log names none. */
export function signedInBy(dataDir: string, instanceId: string): string | null {
  return newestActor(dataDir, (row) => row.action === "engine.auth-complete" && row.target?.id === instanceId);
}

/** Whether this address made any change an admin makes, by the same log: only an admin's session writes there. */
export function adminByActivity(dataDir: string, email: string): boolean {
  const address = email.trim().toLowerCase();
  return newestActor(dataDir, (_row, actor) => actor === address) !== null;
}

type ActivityRow = { action?: unknown; target?: { id?: unknown }; actor?: { kind?: unknown; email?: unknown } };

function newestActor(dataDir: string, match: (row: ActivityRow, actor: string) => boolean): string | null {
  const folder = join(dataDir, "admin-activity");
  let months: string[] = [];
  try { months = readdirSync(folder).filter((name) => /^\d{4}-\d{2}\.ndjson$/.test(name)).sort().reverse(); } catch { return null; }
  for (const month of months) {
    let lines: string[] = [];
    try { lines = readFileSync(join(folder, month), "utf8").split("\n").reverse(); } catch { continue; }
    for (const line of lines) {
      if (!line.trim()) continue;
      let row: ActivityRow;
      try { row = JSON.parse(line) as ActivityRow; } catch { continue; }
      const email = row.actor?.kind === "session" && typeof row.actor.email === "string" ? row.actor.email.trim().toLowerCase() : "";
      if (email && match(row, email)) return email;
    }
  }
  return null;
}

type MarkerFile = { done: string[] };

function readMarker(path: string): MarkerFile {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as { done?: unknown };
    return { done: Array.isArray(value.done) ? value.done.filter((entry): entry is string => typeof entry === "string") : [] };
  } catch {
    return { done: [] };
  }
}

function writeMarker(path: string, marker: MarkerFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(marker), { mode: 0o600 });
  renameSync(temporary, path);
}

const whole = (bytes: Buffer): boolean => {
  try { JSON.parse(bytes.toString("utf8")); return bytes.length > 0; } catch { return false; }
};

function placeCopy(target: string, bytes: Buffer, from: Stats): void {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.omb`;
  writeFileSync(temporary, bytes, { mode: 0o600 });
  utimesSync(temporary, from.atime, from.mtime);
  renameSync(temporary, target);
}

export interface TeamSignInMove {
  dataDir: string;
  serverHome: string;
  /** The account's environment as its engine starts (HOME, and CLAUDE_CONFIG_DIR for a named account). */
  env: Record<string, string | undefined>;
  /** The address of the admin it becomes the own sign-in of; null when nothing shows who signed it in. */
  claimant: string | null;
  /** The account's name, for the log line. */
  name: string;
  log(line: string): void;
}

export type TeamSignInMoved = "done" | "none" | "moved" | "held";

/** Whether a sign-in from before is still to be moved: its team's file or a copy of it in some audience's home is there. */
export function teamSignInPending(input: Pick<TeamSignInMove, "dataDir" | "serverHome" | "env">): boolean {
  const done = readMarker(join(engineHomesRoot(input.dataDir), MARKER)).done;
  const team = join(engineHomesRoot(input.dataDir), "team");
  return [team, ...audienceHomes(input.dataDir)].some((home) => homedSpawn(input.env, { dataDir: input.dataDir, serverHome: input.serverHome, home }).personal
    .some((file) => !done.includes(file.source) && (fileStats(file.source) !== null || fileStats(file.target) !== null)));
}

/** Once per sign-in file: the team's sign-in of a personal plan, from before it was each person's own, becomes the
 * claimant's own. The newest whole copy wins (an engine outside a box refreshed its copy, not the team's file); it is
 * written into the claimant's home and every other copy, the team's file too, is removed. With no claimant the newest
 * copy is kept beside the team's file under a name no engine reads, and every copy is removed: nobody runs on it. */
export function moveTeamSignIn(input: TeamSignInMove): TeamSignInMoved {
  const marker = join(engineHomesRoot(input.dataDir), MARKER);
  const done = readMarker(marker);
  const homes = new Set(audienceHomes(input.dataDir));
  const claimantHome = input.claimant ? audienceHome(input.dataDir, memberAudience(personKey({ id: "", email: input.claimant }))) : null;
  if (claimantHome) homes.add(claimantHome);
  const named = (home: string) => homedSpawn(input.env, { dataDir: input.dataDir, serverHome: input.serverHome, home }).personal;
  const files = named(claimantHome ?? join(engineHomesRoot(input.dataDir), "team"));
  let result: TeamSignInMoved = "done";
  for (const [index, file] of files.entries()) {
    if (done.done.includes(file.source)) continue;
    const copies = [...homes].map((home) => named(home)[index]!.target);
    const found = [file.source, ...copies].flatMap((path) => {
      const stats = fileStats(path);
      if (!stats) return [];
      const bytes = readFileSync(path);
      return whole(bytes) ? [{ path, stats, bytes }] : [];
    }).sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs);
    const newest = found[0];
    const keep = newest ? (claimantHome ? named(claimantHome)[index]!.target : `${file.source}${HELD_SUFFIX}`) : null;
    if (newest && keep && newest.path !== keep) placeCopy(keep, newest.bytes, newest.stats);
    for (const path of [file.source, ...copies]) {
      if (path !== keep && existsSync(path)) rmSync(path, { force: true });
    }
    done.done.push(file.source);
    writeMarker(marker, done);
    if (!newest) { if (result === "done") result = "none"; continue; }
    result = claimantHome ? "moved" : "held";
    input.log(claimantHome
      ? `own sign-ins: ${input.name}'s subscription sign-in was the team's; it is now the own sign-in of the admin who signed it in, and other members' chats on it ask them to sign in with their own account or use an API key`
      : `own sign-ins: ${input.name}'s subscription sign-in was the team's and nothing shows who signed it in; it now serves nobody (kept at ${file.source}${HELD_SUFFIX}), and each person signs in with their own account`);
  }
  return result;
}
