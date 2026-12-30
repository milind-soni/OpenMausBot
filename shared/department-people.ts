// One change to a department's people: the dialog shows it at once and the server saves it alone, so two people changing
// the list at the same time both keep what they did.
import type { DepartmentPerson } from "./departments.ts";

/** What a saved person's row goes by: their address, else the id they were saved with. */
export const personKey = (person: Pick<DepartmentPerson, "id" | "email">): string => person.email?.trim().toLowerCase() || person.id;

/** `change` and `remove` name a person by `personKey`. An empty title is no title. */
export type DepartmentPeopleChange =
  | { add: DepartmentPerson }
  | { change: string; role?: string; lead?: boolean }
  | { remove: string };

/** The list after it. Someone added who is on it already stays as they are, and changing or removing someone who is not
 * on it does nothing. */
export function changedPeople(people: readonly DepartmentPerson[], edit: DepartmentPeopleChange): DepartmentPerson[] {
  if ("add" in edit) return people.some((one) => personKey(one) === personKey(edit.add)) ? [...people] : [...people, edit.add];
  if ("remove" in edit) return people.filter((one) => personKey(one) !== edit.remove);
  return people.map((one) => {
    if (personKey(one) !== edit.change) return one;
    const { lead: _lead, role: _role, ...rest } = one;
    const lead = edit.lead ?? one.lead === true;
    const role = (edit.role ?? one.role ?? "").trim();
    return { ...rest, ...(role ? { role } : {}), ...(lead ? { lead: true } : {}) };
  });
}
