// What each person signed in to a self-hosted server chose to be called, in <data>/person-names.json by their person key:
// their sign-in address, or the device's own session when it has none. The server's profile stays the owner's name.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { personKey } from "../person-key.ts";
import type { PersonName } from "../replies.ts";
import type { SessionRecord } from "../sessions.ts";

export const DISPLAY_NAME_MAX = 60;

type Person = Pick<SessionRecord, "id" | "email">;

/** The name as kept, or null when it is empty, longer than DISPLAY_NAME_MAX characters, or holds a control character. */
export function cleanDisplayName(raw: string): string | null {
  const name = raw.trim();
  const length = [...name].length;
  return length >= 1 && length <= DISPLAY_NAME_MAX && !/\p{Cc}/u.test(name) ? name : null;
}

export interface PersonNames {
  of(session: Person): string | null;
  /** By the key on a message's sender. */
  byKey(person: string | undefined): string | null;
  /** null clears the name. */
  save(session: Person, name: string | null): void;
  /** What people's lines are called in a turn: each chosen name by its line's sender, otherwise `fallback`. */
  lineNames(fallback: string): PersonName;
}

/** Seed the name a pairing's maker gave it when a device redeems it. The session's label stays the device's (an app sends
 * "iPhone"), so the person is called by the label the admin chose. Never for an address (the person's own name), never for
 * an admin (the profile names them), and never over a name already chosen. */
export function seedFromPairing(names: PersonNames, session: Pick<SessionRecord, "id" | "email" | "scopes">, label: string): void {
  if (session.email || session.scopes.includes("admin") || names.of(session)) return;
  const name = cleanDisplayName(label);
  if (!name) return;
  try {
    names.save(session, name);
  } catch (error) {
    console.warn("could not save the pairing label as the person's name", error);
  }
}

export function createPersonNames(dataDir: string): PersonNames {
  const file = join(dataDir, "person-names.json");
  const names = new Map<string, string>();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { names?: Record<string, unknown> };
    for (const [person, name] of Object.entries(raw.names ?? {})) {
      const clean = typeof name === "string" ? cleanDisplayName(name) : null;
      if (clean) names.set(person, clean);
    }
  } catch { /* none chosen yet */ }

  const byKey = (person: string | undefined) => (person ? names.get(person) ?? null : null);
  return {
    of: (session) => byKey(personKey(session)),
    byKey,
    save(session, name) {
      if (name === null) names.delete(personKey(session));
      else names.set(personKey(session), name);
      writeFileAtomic(file, `${JSON.stringify({ v: 1, names: Object.fromEntries(names) }, null, 2)}\n`, { mode: 0o600 });
    },
    lineNames: (fallback) => (names.size ? (line) => byKey(line.sender?.id) ?? fallback : fallback),
  };
}

/** Who the one profile in Settings belongs to on a self-hosted server (never a Cloud team, which keeps one per person
 * already): the owner's. A request is the owner's when it carries no address (the desktop owner, or a device paired with
 * a pairing code and not signed in by email, so a paired phone still changes the owner's photo), or when its address is
 * the one the server's profile names. Every other signed-in person is a member and keeps a profile of their own,
 * whatever their role: an invited admin too, and their admin rights over settings, keys, providers and the Vault are
 * untouched. With no address in the server's profile the server has not said who its owner is, so nobody is a member
 * and the one profile stays everyone's, exactly as it was before members had their own: otherwise an admin's save of
 * the server's profile would go to a profile of their own, the address that names the owner could never be saved from
 * Settings at all, and that admin's change would leave no entry in the admin activity log. */
export function selfHostedMember(session: Pick<SessionRecord, "email"> | null | undefined, profileEmail: string | undefined): boolean {
  const email = session?.email?.trim().toLowerCase();
  if (!email) return false;
  const owner = profileEmail?.trim().toLowerCase();
  return Boolean(owner) && email !== owner;
}
