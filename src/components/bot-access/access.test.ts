import { expect, it } from "vitest";

import type { BotAccess } from "../../../shared/bot-access";
import { addableDepartments, bestMatches, departmentSize, listedEntries, matchRank } from "./access";

const people = ["Ada", "Bob", "Cara"].map((name) => ({ email: `${name.toLowerCase()}@acme.test`, name, role: "member" }));
const [ada, bob, cara] = people.map((person) => person.email) as [string, string, string];

it("finds a person by any of their names or the start of their address, not by the team's own domain", () => {
  expect(matchRank("Bob Chen", "bob@acme.test", "bo")).toBe(0);
  expect(matchRank("Bob Chen", "bob@acme.test", "che")).toBe(1);
  expect(matchRank("Robert Chen", "bob@acme.test", "bob")).toBe(2);
  expect(matchRank("Robert Chen", "bob@acme.test", "bert")).toBe(3);
  expect(matchRank("Bob Chen", "bob@acme.test", "acme")).toBeNull();
  expect(matchRank("Bob Chen", "bob@acme.test", "b@acme.test")).toBe(2);
  expect(matchRank("Mary-Jane", null, "jane")).toBe(1);
  expect(bestMatches(["Cara Bond", "Bob"], "bo", (name) => ({ name, email: null }))).toEqual(["Bob", "Cara Bond"]);
  expect(bestMatches(["B", "A"], " ", (name) => ({ name, email: null })), "nothing typed offers everyone as they come").toEqual(["B", "A"]);
});

it("lists whoever has more than everyone gets, the last one added first, never the owner", () => {
  const access: BotAccess = { everyone: "chat", people: { [cara]: "edit", [ada]: "edit", [bob]: "chat" } };
  expect(listedEntries(access, null, { people }, [], [])).toEqual([ada, cara]);
  expect(listedEntries(access, ada, { people }, [], [bob])).toEqual([bob, cara]);
  expect(listedEntries({ ...access, everyone: "none" }, null, { people }, [bob, cara], [])).toEqual([cara, bob, ada]);
});

it("offers a department to an admin or its Lead, counting only the people on the team", () => {
  const members = { Support: [{ id: "1", name: "Bob", email: "BOB@acme.test", lead: true }, { id: "2", name: "Ann" }], Sales: [{ id: "3", name: "Cara", email: cara }], Empty: [], "": [{ id: "4", name: "Ada", email: ada }] };
  expect(departmentSize(members, "Support", { people })).toBe(1);
  const as = (email: string, admin: boolean) => addableDepartments(members, { people, admin, me: people.find((person) => person.email === email)! }).map((one) => one.name);
  expect(as(ada, true)).toEqual(["Sales", "Support"]);
  expect(as(bob, false)).toEqual(["Support"]);
  expect(as(cara, false)).toEqual([]);
});
