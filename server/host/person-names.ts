// What each person signed in to a self-hosted server chose to be called, in <data>/person-names.json by their person key:
// their sign-in address, or the device's own session when it has none. The server's profile stays the owner's name.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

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
  let names = new Map<string, string>();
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
      const person = personKey(session);
      const next = new Map(names);
      if (name === null) next.delete(person);
      else next.set(person, name);
      writeFileAtomic(file, `${JSON.stringify({ v: 1, names: Object.fromEntries(next) }, null, 2)}\n`, { mode: 0o600 });
      names = next;
    },
    lineNames: (fallback) => (names.size ? (line) => byKey(line.sender?.id) ?? fallback : fallback),
  };
}

type OwnDeviceSession = Pick<SessionRecord, "id" | "email" | "audience" | "scopes">;

/** A session of the server's own person: no address, never a guest link, and either an admin or a link made for a
 * device of their own. A pairing code limited to chat says nothing about whose device redeems it, so an unmarked one
 * is read as somebody else's: a code made for another person has that shape, and the cost is that a chat-only code
 * the person made for a device of their own, and did not mark as their own, is read the same way. */
export function isOwnerDeviceSession(session: Pick<SessionRecord, "email" | "audience" | "scopes">): boolean {
  return !session.email && session.audience !== "guest" && (session.scopes.includes("admin") || session.audience === "own");
}

/** The server's own devices, by person key: a session of the server's own person is the owner's, and a conversation one
 * of them started is the owner's for as long as it exists. A session can be revoked, so the key is kept in
 * <data>/people/owner-devices.json the first time such a session is seen with it; nothing ever removes one. Someone
 * else sharing this computer is never recorded and never answered for: their own profile is theirs. */
export interface OwnerDevices {
  /** Whether this key is one of the server's own devices. A key seen live is recorded here before the answer. */
  ownDevice(person: string, sessions: ReadonlyArray<OwnDeviceSession>): boolean;
}

export function createOwnerDevices(dataDir: string): OwnerDevices {
  const file = join(dataDir, "people", "owner-devices.json");
  const keys = new Set<string>();
  let unsaved = false;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { keys?: unknown };
    if (Array.isArray(raw.keys)) for (const key of raw.keys) if (typeof key === "string") keys.add(key);
  } catch { /* no device of the server's own has started a conversation yet */ }
  const record = () => {
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileAtomic(file, `${JSON.stringify({ keys: [...keys].sort() }, null, 2)}\n`, { mode: 0o600 });
      unsaved = false;
    } catch (error) {
      unsaved = true;
      console.warn("could not record a device of the server's own", error);
    }
  };
  return {
    ownDevice(person, sessions) {
      if (keys.has(person)) {
        if (unsaved) record();
        return true;
      }
      if (!sessions.some((session) => isOwnerDeviceSession(session) && personKey(session) === person)) return false;
      keys.add(person);
      record();
      return true;
    },
  };
}

/** Who the one profile in Settings belongs to on a self-hosted server (never a Cloud team, which keeps one per person
 * already): the owner's. A request is the owner's when it carries no address (the desktop owner, or a device paired with
 * a pairing code and not signed in by email, so a paired phone still changes the owner's photo), or when its address is
 * the one the server's profile names. Every other signed-in person is a member and keeps a profile of their own,
 * whatever their role: an invited admin too, and their admin rights over settings, keys, providers and the Vault are
 * untouched. With no address in the server's profile nobody is a member and the one profile stays everyone's.
 * `soleAdmin`: the sign-in list's one admin address on a server nobody else signs in to (own-home.ts oneOwner), which is
 * the server's own person whatever address the profile names, so an owner who signs in with another address than the
 * one typed into their profile keeps the server's one profile. */
export function selfHostedMember(session: Pick<SessionRecord, "email"> | null | undefined, profileEmail: string | undefined, soleAdmin?: string): boolean {
  const email = session?.email?.trim().toLowerCase();
  if (!email) return false;
  const owner = profileEmail?.trim().toLowerCase();
  return Boolean(owner) && email !== owner && email !== soleAdmin?.trim().toLowerCase();
}
