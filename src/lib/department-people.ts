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
  /** Saved here earlier and not a member of the Organization: shown so it can be kept or taken off. */
  outside: boolean;
}

export interface PersonChoice { role: string; lead: boolean }

const addressOf = (email: string | undefined): string => email?.trim().toLowerCase() ?? "";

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

/** Whether this address is on a department's people list, a Lead or not. */
export function onDepartmentList(people: readonly DepartmentPerson[] | undefined, email: string | null | undefined): boolean {
  const address = addressOf(email ?? undefined);
  return Boolean(address && people?.some((person) => addressOf(person.email) === address));
}

/** Whether this address is a Lead on a department's people list: a Lead manages those people and the brief. */
export function leadsDepartment(people: readonly DepartmentPerson[] | undefined, email: string | null | undefined): boolean {
  const address = addressOf(email ?? undefined);
  return Boolean(address && people?.some((person) => person.lead === true && addressOf(person.email) === address));
}
