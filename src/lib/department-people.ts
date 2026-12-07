import type { DepartmentPerson } from "../../shared/departments";

export interface OrganizationMember {
  email: string;
  name?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const addressOf = (email: string | undefined): string => email?.trim().toLowerCase() ?? "";

/** Turn an email local part (`alice.smith@acme.com`) into a readable display name (`Alice Smith`). */
export function nameFromEmail(email: string): string {
  const local = addressOf(email).split("@")[0] ?? "";
  const words = local.split(/[._-]+/).filter(Boolean);
  if (words.length === 0) return addressOf(email);
  return words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ");
}

/** What a saved person's row goes by: their address, else the id they were saved with. */
export const personKey = (person: Pick<DepartmentPerson, "id" | "email">): string => addressOf(person.email) || person.id;

/** The Organization's members not yet in the department whose name or address contains what was typed. */
export function suggestPeople(members: readonly OrganizationMember[], people: readonly DepartmentPerson[], query: string, limit = 5): OrganizationMember[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const taken = new Set(people.map(personKey));
  const seen = new Set<string>();
  const out: OrganizationMember[] = [];
  for (const member of members) {
    const email = addressOf(member.email);
    if (!email || taken.has(email) || seen.has(email)) continue;
    seen.add(email);
    if (email.includes(needle) || member.name?.toLowerCase().includes(needle)) out.push({ email, ...(member.name?.trim() ? { name: member.name.trim() } : {}) });
    if (out.length >= limit) break;
  }
  return out;
}

/** A person to add for a typed address: the Organization's member with it, else someone invited by it. */
export function personForEmail(members: readonly OrganizationMember[], typed: string): DepartmentPerson | null {
  const email = addressOf(typed);
  if (!EMAIL_RE.test(email)) return null;
  const member = members.find((one) => addressOf(one.email) === email);
  return { id: email, name: member?.name?.trim() || nameFromEmail(email), email };
}

/** The list with this person at its end, unless they are on it already. */
export const withPerson = (people: readonly DepartmentPerson[], person: DepartmentPerson): DepartmentPerson[] =>
  people.some((one) => personKey(one) === personKey(person)) ? [...people] : [...people, person];

export const withoutPerson = (people: readonly DepartmentPerson[], key: string): DepartmentPerson[] =>
  people.filter((one) => personKey(one) !== key);

/** The list with one person changed. A Lead mark is only ever `true`, and an empty title is no title. */
export function withChange(people: readonly DepartmentPerson[], key: string, change: { lead?: boolean; role?: string }): DepartmentPerson[] {
  return people.map((one) => {
    if (personKey(one) !== key) return one;
    const { lead: _lead, role: _role, ...rest } = one;
    const lead = change.lead ?? one.lead === true;
    const role = (change.role ?? one.role ?? "").trim();
    return { ...rest, ...(role ? { role } : {}), ...(lead ? { lead: true } : {}) };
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
