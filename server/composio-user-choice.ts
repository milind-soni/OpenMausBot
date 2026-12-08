import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { isPersonalKey, projectFingerprint } from "./composio-project.ts";

/** The users this app makes: one per installation, and one per Team Cloud member (team-connections.ts). */
const OWN_USER_PREFIXES = ["openmausbot_", "omb_member_"] as const;

/** A user the person made in their Composio project (or Composio made for them), not one this app made. Security: its
 * accounts are the person's own, so removing one here never deletes or revokes it in Composio. */
export function foreignUser(userId: string | undefined): boolean {
  return Boolean(userId) && !OWN_USER_PREFIXES.some((prefix) => userId!.startsWith(prefix));
}

/** Remove on such a user only hides it here, except under a personal key: Composio For You is the person's own store, the
 * one composio.dev shows, so a removal here is one there too. */
export function onlyHidesHere(apiKey: string, userId: string | undefined): boolean {
  return foreignUser(userId) && !isPersonalKey(apiKey);
}

/** Security: a Team Cloud member's user holds that member's accounts, never offered to anyone else. */
export function memberUser(userId: string): boolean {
  return userId.startsWith("omb_member_");
}

const exclusionSchema = z.object({ accounts: z.array(z.string()), keep: z.array(z.string()) });
const projectSchema = z.object({
  previous: z.string().optional(),
  /** The user the person picked themselves; automatic adoption never leaves it. */
  chosen: z.string().optional(),
  excluded: z.record(z.string(), z.record(z.string(), exclusionSchema)).default({}),
  sessions: z.record(z.string(), z.string()).default({}),
});
const fileSchema = z.object({ version: z.literal(1), projects: z.record(z.string(), projectSchema) });
type ProjectChoice = z.infer<typeof projectSchema>;
type Exclusion = z.infer<typeof exclusionSchema>;

const choiceFile = () => join(DATA_DIR, "composio-users.json");
let projects: Record<string, ProjectChoice> | undefined;

function read(apiKey: string): ProjectChoice {
  if (!projects) {
    try {
      projects = fileSchema.parse(JSON.parse(readFileSync(choiceFile(), "utf8"))).projects;
    } catch {
      projects = {};
    }
  }
  return projects[projectFingerprint(apiKey)] ?? { excluded: {}, sessions: {} };
}

function write(apiKey: string, next: ProjectChoice): void {
  read(apiKey);
  projects = { ...projects, [projectFingerprint(apiKey)]: next };
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  writeFileAtomic(choiceFile(), `${JSON.stringify({ version: 1, projects }, null, 2)}\n`, { mode: 0o600 });
}

/** For tests: the next read is from disk. */
export function forgetUserChoices(): void {
  projects = undefined;
}

export function previousUser(apiKey: string): string | undefined {
  return read(apiKey).previous;
}

export function rememberPreviousUser(apiKey: string, userId: string | undefined): void {
  if (!userId) return;
  write(apiKey, { ...read(apiKey), previous: userId });
}

export function chosenUser(apiKey: string): string | undefined {
  return read(apiKey).chosen;
}

export function rememberChosenUser(apiKey: string, userId: string): void {
  write(apiKey, { ...read(apiKey), chosen: userId });
}

export function excludedAccounts(apiKey: string, userId: string | undefined): ReadonlySet<string> {
  const byToolkit = userId ? read(apiKey).excluded[userId] ?? {} : {};
  return new Set(Object.values(byToolkit).flatMap((exclusion) => exclusion.accounts));
}

/** Takes `ids` of one toolkit out of what this computer uses; `keep` are its other accounts it goes on using. Returns
 * what puts the exclusions back as they were. */
export function excludeAccounts(apiKey: string, userId: string, toolkit: string, ids: readonly string[], keep: readonly string[]): () => void {
  const current = read(apiKey);
  const undo = () => write(apiKey, { ...read(apiKey), excluded: current.excluded });
  const known = current.excluded[userId]?.[toolkit]?.accounts ?? [];
  const accounts = [...new Set([...known, ...ids])].sort();
  const exclusion: Exclusion = { accounts, keep: [...new Set(keep)].filter((id) => !accounts.includes(id)).sort() };
  write(apiKey, { ...current, excluded: { ...current.excluded, [userId]: { ...current.excluded[userId], [toolkit]: exclusion } } });
  return undo;
}

/** Connecting a toolkit again here brings its accounts back. */
export function includeToolkit(apiKey: string, userId: string, toolkit: string): void {
  const current = read(apiKey);
  if (!current.excluded[userId]?.[toolkit]) return;
  const { [toolkit]: _dropped, ...rest } = current.excluded[userId]!;
  write(apiKey, { ...current, excluded: { ...current.excluded, [userId]: rest } });
}

export interface SessionLimits {
  /** Composio Tool Router Session config (API v3.1, Nov 2026): `toolkits.disable` hides a toolkit from the Session,
   * `connected_accounts` pins the accounts it may use per toolkit and never falls back to another one.
   * https://docs.composio.dev/docs/sessions/tool-access https://docs.composio.dev/docs/sessions/connections */
  toolkits?: { disable: string[] };
  connected_accounts?: Record<string, string[]>;
  signature: string;
}

export function sessionLimits(apiKey: string, userId: string): SessionLimits {
  const byToolkit = read(apiKey).excluded[userId] ?? {};
  const slugs = Object.keys(byToolkit).sort();
  const disable = slugs.filter((slug) => byToolkit[slug]!.keep.length === 0);
  const pinned = slugs.filter((slug) => byToolkit[slug]!.keep.length > 0);
  if (!slugs.length) return { signature: "" };
  const connected = Object.fromEntries(pinned.map((slug) => [slug, byToolkit[slug]!.keep]));
  return {
    ...(disable.length ? { toolkits: { disable } } : {}),
    ...(pinned.length ? { connected_accounts: connected } : {}),
    signature: JSON.stringify({ disable, connected }),
  };
}

/** Whether `sessionId` was made with the limits `userId` has now; a Session made before any had none. */
export function sessionLimitsCurrent(apiKey: string, sessionId: string, userId: string): boolean {
  return (read(apiKey).sessions[sessionId] ?? "") === sessionLimits(apiKey, userId).signature;
}

const KEPT_SESSIONS = 32;

export function rememberSessionLimits(apiKey: string, sessionId: string, signature: string): void {
  const current = read(apiKey);
  if ((current.sessions[sessionId] ?? "") === signature) return;
  const sessions = Object.fromEntries(Object.entries(current.sessions).filter(([id]) => id !== sessionId).slice(-(KEPT_SESSIONS - 1)));
  if (signature) sessions[sessionId] = signature;
  write(apiKey, { ...current, sessions });
}
