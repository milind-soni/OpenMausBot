import { expect, it } from "vitest";

import { changedPeople } from "./department-people.ts";
import type { DepartmentPerson } from "./departments.ts";

const SAVED: DepartmentPerson[] = [
  { id: "maya@example.com", name: "Maya", email: "maya@example.com", role: "Head of Sales", lead: true },
  { id: "person:priya-agency", name: "Priya (agency)", role: "Designer" },
  { id: "sam@elsewhere.example", name: "Sam Rivera", email: "sam@elsewhere.example" },
];

it("changes one person at a time and keeps everyone else's title and Lead as saved", () => {
  const leo = { id: "leo@example.com", name: "Leo Okafor", email: "leo@example.com" };
  expect(changedPeople(SAVED, { add: leo })).toEqual([...SAVED, leo]);
  expect(changedPeople(SAVED, { remove: "person:priya-agency" }).map((person) => person.name)).toEqual(["Maya", "Sam Rivera"]);
  expect(changedPeople(SAVED, { change: "maya@example.com", lead: false })[0]).toEqual({ id: "maya@example.com", name: "Maya", email: "maya@example.com", role: "Head of Sales" });
  expect(changedPeople(SAVED, { change: "sam@elsewhere.example", lead: true, role: " Closer " })).toEqual([SAVED[0], SAVED[1], { ...SAVED[2], lead: true, role: "Closer" }]);
  expect(changedPeople(SAVED, { change: "person:priya-agency", role: "" })[1]).toEqual({ id: "person:priya-agency", name: "Priya (agency)" });
});

it("leaves someone already on the list as they are when added, and brings nobody back to change or remove them", () => {
  expect(changedPeople(SAVED, { add: { id: "SAM", name: "Someone else", email: " Sam@Elsewhere.example " } })).toEqual(SAVED);
  expect(changedPeople(SAVED, { change: "leo@example.com", lead: true, role: "Closer" })).toEqual(SAVED);
  expect(changedPeople(SAVED, { remove: "leo@example.com" })).toEqual(SAVED);
});
