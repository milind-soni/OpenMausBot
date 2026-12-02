import { describe, expect, it } from "vitest";

import type { DepartmentPerson } from "../../shared/departments";
import { departmentPeopleRows, departmentPeopleToSave, departmentsForEmail, leadsDepartment, nameFromEmail, personKey, preassignDepartmentPerson } from "./department-people";

const MEMBERS = [{ email: "Maya@Example.com", name: "Maya Chen" }, { email: "leo@example.com", name: "Leo Okafor" }];
const SAVED: DepartmentPerson[] = [
  { id: "maya@example.com", name: "Maya", email: "maya@example.com", role: "Head of Sales", lead: true },
  { id: "person:priya-agency", name: "Priya (agency)", role: "Designer" },
  { id: "sam@elsewhere.example", name: "Sam Rivera", email: "sam@elsewhere.example" },
];
const ticked = (people: readonly DepartmentPerson[]) => new Map(people.map((person) => [personKey(person), { role: person.role ?? "", lead: person.lead === true }]));

describe("a department's people dialog", () => {
  it("lists who is in the department, then the Organization's other members by their full names, then the saved people who are not members", () => {
    expect(departmentPeopleRows([{ email: "ada@example.com", name: "Ada Obi" }, ...MEMBERS], SAVED)).toEqual([
      { id: "maya@example.com", name: "Maya Chen", email: "maya@example.com", outside: false },
      { id: "ada@example.com", name: "Ada Obi", email: "ada@example.com", outside: false },
      { id: "leo@example.com", name: "Leo Okafor", email: "leo@example.com", outside: false },
      { id: "person:priya-agency", name: "Priya (agency)", outside: true },
      { id: "sam@elsewhere.example", name: "Sam Rivera", email: "sam@elsewhere.example", outside: true },
    ]);
  });

  it("still lists saved people where there are no Organization members to tick", () => {
    expect(departmentPeopleRows([], SAVED).map((row) => [row.name, row.outside])).toEqual([["Maya", true], ["Priya (agency)", true], ["Sam Rivera", true]]);
  });

  it("saves the people saved before as they were, with whoever was ticked since", () => {
    const rows = departmentPeopleRows(MEMBERS, SAVED);
    const picked = ticked(SAVED).set("leo@example.com", { role: " Account exec ", lead: false });
    expect(departmentPeopleToSave(rows, picked, SAVED)).toEqual([
      { id: "maya@example.com", name: "Maya Chen", email: "maya@example.com", role: "Head of Sales", lead: true },
      { id: "leo@example.com", name: "Leo Okafor", email: "leo@example.com", role: "Account exec" },
      { id: "person:priya-agency", name: "Priya (agency)", role: "Designer" },
      { id: "sam@elsewhere.example", name: "Sam Rivera", email: "sam@elsewhere.example" },
    ]);
  });

  it("takes a person off only when they are unticked", () => {
    const rows = departmentPeopleRows(MEMBERS, SAVED);
    const picked = ticked(SAVED);
    picked.delete("person:priya-agency");
    expect(departmentPeopleToSave(rows, picked, SAVED).map((person) => person.name)).toEqual(["Maya Chen", "Sam Rivera"]);
  });

  it("knows a Lead by their address", () => {
    expect(leadsDepartment(SAVED, " MAYA@example.com ")).toBe(true);
    expect(leadsDepartment(SAVED, "sam@elsewhere.example")).toBe(false);
    expect(leadsDepartment(SAVED, null)).toBe(false);
    expect(leadsDepartment(undefined, "maya@example.com")).toBe(false);
  });

  it("pre-assigns a teammate by email and formats a readable fallback name", () => {
    expect(nameFromEmail("alex.rivera@example.com")).toBe("Alex Rivera");
    expect(preassignDepartmentPerson({ email: "not-an-email" }, [])).toEqual({ ok: false, reason: "invalidEmail" });
    const added = preassignDepartmentPerson({ email: "  Alex.Rivera@Example.com " }, []);
    expect(added).toEqual({
      ok: true,
      row: {
        id: "alex.rivera@example.com",
        name: "Alex Rivera",
        email: "alex.rivera@example.com",
        outside: true,
      },
    });
    expect(preassignDepartmentPerson({ email: "MAYA@example.com" }, departmentPeopleRows(MEMBERS, SAVED))).toEqual({
      ok: true,
      existingId: "maya@example.com",
      row: {
        id: "maya@example.com",
        name: "Maya Chen",
        email: "maya@example.com",
        outside: false,
      },
    });
  });

  it("lists every department an email is assigned to", () => {
    expect(departmentsForEmail({
      members: {
        Sales: [{ id: "maya@example.com", name: "Maya", email: "maya@example.com" }],
        Support: [{ id: "leo@example.com", name: "Leo", email: "leo@example.com" }],
        Design: [{ id: "maya@example.com", name: "Maya", email: "MAYA@Example.com" }],
      },
    }, "maya@example.com")).toEqual(["Sales", "Design"]);
    expect(departmentsForEmail(undefined, "maya@example.com")).toEqual([]);
  });
});
