// The rows of a department's people dialog (components/DepartmentPeopleDialog.tsx), and what a save sends.
import type { DepartmentPerson } from "../../shared/departments";

export interface OrganizationMember {
  email: string;
  name?: string;
}

export interface PersonRow {
  id: string;
  name: string;
  email?: string;
  /** Saved here earlier (or pre-assigned by email) and not yet a member of the Organization. */
  outside: boolean;
}

export interface PersonChoice { role: string; lead: boolean }

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const addressOf = (email: string | undefined): string => email?.trim().toLowerCase() ?? "";

/** Turn an email local part (`alice.smith@acme.com`) into a readable display name (`Alice Smith`). */
export function nameFromEmail(email: string): string {
  const local = addressOf(email).split("@")[0] ?? "";
  const words = local.split(/[._-]+/).filter(Boolean);
  if (words.length === 0) return addressOf(email);
  return words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ");
}

/** Validate and build a pre-assigned department person row from an email address (and optional display name). */
export function preassignDepartmentPerson(
  input: { email: string; name?: string },
  existing: readonly PersonRow[],
): { ok: true; row: PersonRow; existingId?: string } | { ok: false; reason: "invalidEmail" } {
  const email = addressOf(input.email);
  if (!EMAIL_RE.test(email)) return { ok: false, reason: "invalidEmail" };
  const found = existing.find((row) => addressOf(row.email) === email || row.id === email);
  if (found) return { ok: true, row: found, existingId: found.id };
  const name = input.name?.trim() || nameFromEmail(email);
  return { ok: true, row: { id: email, name, email, outside: true } };
}

/** What a saved person's row goes by: their address, else the id they were saved with. */
export const personKey = (person: Pick<DepartmentPerson, "id" | "email">): string => addressOf(person.email) || person.id;

/** The people already in the department first, then the Organization's other members as the server lists them, then
 * the people saved here who are not members. The order holds while the dialog is open, so a tick never moves a row. */
export function departmentPeopleRows(members: readonly OrganizationMember[], saved: readonly DepartmentPerson[]): PersonRow[] {
  const inside: PersonRow[] = [], others: PersonRow[] = [], outside: PersonRow[] = [];
  const taken = new Set<string>();
  for (const member of members) {
    const email = addressOf(member.email);
    if (!email || taken.has(email)) continue;
    taken.add(email);
    const before = saved.find((person) => addressOf(person.email) === email);
    (before ? inside : others).push({ id: email, name: member.name?.trim() || before?.name || email, email, outside: false });
  }
  for (const person of saved) {
    const id = personKey(person);
    if (taken.has(id)) continue;
    taken.add(id);
    const email = addressOf(person.email);
    outside.push({ id, name: person.name, ...(email ? { email } : {}), outside: true });
  }
  return [...inside, ...others, ...outside];
}

/** What is saved: every ticked row, a person saved before keeping the id (and, outside the Organization, the name) they had. */
export function departmentPeopleToSave(rows: readonly PersonRow[], picked: ReadonlyMap<string, PersonChoice>, saved: readonly DepartmentPerson[]): DepartmentPerson[] {
  return rows.flatMap((row) => {
    const choice = picked.get(row.id);
    if (!choice) return [];
    const before = saved.find((person) => personKey(person) === row.id);
    const role = choice.role.trim();
    return [{ id: before?.id ?? row.id, name: row.name, ...(row.email ? { email: row.email } : {}), ...(role ? { role } : {}), ...(choice.lead ? { lead: true } : {}) }];
  });
}

/** Whether this address is a Lead on a department's people list: a Lead manages those people and the brief. */
export function leadsDepartment(people: readonly DepartmentPerson[] | undefined, email: string | null | undefined): boolean {
  const address = addressOf(email ?? undefined);
  return Boolean(address && people?.some((person) => person.lead === true && addressOf(person.email) === address));
}

/** Named departments whose member roster includes this email address. */
export function departmentsForEmail(
  meta: { members?: Record<string, readonly DepartmentPerson[]> } | null | undefined,
  email: string | null | undefined,
): string[] {
  const address = addressOf(email ?? undefined);
  if (!address || !meta?.members) return [];
  const out: string[] = [];
  for (const [section, people] of Object.entries(meta.members)) {
    if (!section.trim()) continue;
    if (people.some((person) => addressOf(person.email) === address)) out.push(section);
  }
  return out;
}
