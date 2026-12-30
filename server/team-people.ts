// The members a Team Cloud has seen: each one the Admin paired, with their role, kept in team-people.json, and the ones
// the Admin said left. The Admin holds the real roster and this machine never reads it; this list only offers who a bot
// can report to.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { ownerEmail } from "../shared/bot-owner.ts";
import { writeFileAtomic } from "./atomic.ts";
import type { TeamRole } from "./cloud-team.ts";
import { personKey } from "./person-key.ts";

export const TEAM_PEOPLE_FILE = "team-people.json";
const MAX_PEOPLE = 500;

const personSchema = z.object({
  email: z.string().min(3).max(254),
  role: z.enum(["owner", "admin", "member"]),
  /** When they joined, the last time they did. */
  firstSeenAt: z.number().finite().nonnegative(),
  lastSeenAt: z.number().finite().nonnegative(),
  leftAt: z.number().finite().nonnegative().optional(),
});
const fileSchema = z.object({ version: z.literal(1), people: z.array(personSchema).max(MAX_PEOPLE), pendingErasure: z.array(personSchema.shape.email).optional() });

export type TeamPerson = z.infer<typeof personSchema>;
/** What changed about the team's people: someone new, someone's role, someone gone. */
export type TeamPeopleChange = "joined" | "role" | "left";

export function createTeamPeople(dataDir: string, now: () => number = Date.now) {
  const file = join(dataDir, TEAM_PEOPLE_FILE);
  let people: TeamPerson[] = [];
  let unreadable = false;
  const pendingErasure = new Set<string>();
  try {
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) {
      people = parsed.data.people;
      for (const email of parsed.data.pendingErasure ?? []) pendingErasure.add(email);
    } else {
      unreadable = true;
      console.warn(`team people: ${file} is not a people file; starting fresh`);
    }
  } catch (error) {
    unreadable = (error as NodeJS.ErrnoException).code !== "ENOENT";
    if (unreadable) console.warn(`team people: ${file} is unreadable; starting fresh`);
  }
  const cleanup = new Set<(email: string) => void>();
  const listeners = new Set<(email: string, change: TeamPeopleChange) => void>();
  const changed = (email: string, change: TeamPeopleChange) => {
    for (const listener of listeners) {
      try { listener(email, change); } catch (error) { console.warn(`team people: ${error instanceof Error ? error.message : String(error)}`); }
    }
  };
  let byKey: Map<string, TeamPerson> | null = null;
  const save = (next: TeamPerson[], required = false, rejoining?: string) => {
    byKey = null;
    try {
      const pending = [...pendingErasure].filter(email => email !== rejoining);
      writeFileAtomic(file, `${JSON.stringify({ version: 1, people: next, pendingErasure: pending })}\n`, { mode: 0o600 });
    } catch (error) {
      if (required) throw error;
      console.warn(`team people: could not save ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (rejoining) pendingErasure.delete(rejoining);
    people = next;
  };
  return {
    unreadable,
    /** The Admin vouched for this member just now. */
    seen(email: string, role: TeamRole): void {
      const address = ownerEmail(email);
      const at = now();
      const known = people.find((person) => person.email === address);
      const returning = known?.leftAt !== undefined || pendingErasure.has(address);
      if (returning) for (const remove of cleanup) remove(address);
      if (known && known.role === role && known.leftAt === undefined && at - known.lastSeenAt < 60_000) return;
      save([
        { email: address, role, firstSeenAt: known && known.leftAt === undefined ? known.firstSeenAt : at, lastSeenAt: at },
        ...people.filter((person) => person.email !== address),
      ].slice(0, MAX_PEOPLE), returning, returning ? address : undefined);
      if (!known || known.leftAt !== undefined) changed(address, "joined");
      else if (known.role !== role) changed(address, "role");
    },
    /** The Admin said this member left: no bot reports to them any more, and the picker stops offering them. */
    left(email: string): void {
      const address = ownerEmail(email);
      const at = now();
      const known = people.find((person) => person.email === address);
      pendingErasure.add(address);
      people = [{ email: address, role: known?.role ?? "member", firstSeenAt: known?.firstSeenAt ?? at, lastSeenAt: known?.lastSeenAt ?? at, leftAt: at },
        ...people.filter((person) => person.email !== address)].slice(0, MAX_PEOPLE);
      try {
        save(people, true);
      } finally {
        if (known?.leftAt === undefined) changed(address, "left");
        for (const remove of cleanup) remove(address);
        pendingErasure.delete(address);
      }
    },
    /** Required, idempotent erasure. A failed removal must finish before the member can rejoin. */
    onRemoval(remove: (email: string) => void): () => void {
      cleanup.add(remove);
      return () => cleanup.delete(remove);
    },
    onChange(listener: (email: string, change: TeamPeopleChange) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    gone(email: string): boolean {
      const address = ownerEmail(email);
      return pendingErasure.has(address) || people.some((person) => person.email === address && person.leftAt !== undefined);
    },
    has(email: string): boolean {
      const address = ownerEmail(email);
      return people.some((person) => person.email === address && person.leftAt === undefined);
    },
    /** The member with this person key; undefined for anyone who is not on the team now. */
    member(person: string | null | undefined): TeamPerson | undefined {
      byKey ??= new Map(people.filter((one) => one.leftAt === undefined).map((one) => [personKey({ id: "", email: one.email }), one]));
      return person ? byKey.get(person) : undefined;
    },
    list(): TeamPerson[] {
      return people.filter((person) => person.leftAt === undefined).sort((a, b) => a.email.localeCompare(b.email));
    },
    /** Everyone the Admin has paired here, the ones who left included. */
    everyone(): TeamPerson[] {
      return [...people];
    },
  };
}

export type TeamPeople = ReturnType<typeof createTeamPeople>;

