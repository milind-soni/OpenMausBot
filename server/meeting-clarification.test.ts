import { expect, it } from "vitest";
import { answerOwners, askOwners } from "./meeting-clarification.ts";

const team = [{ id: "one", name: "Theo" }, { id: "two", name: "Code Reviewer" }];
const tasks = ["finding some tips how I can start a channel and build a following", "research how we can reach readers"];
const question = askOwners(tasks, team, team);

it("reads short topics but routes the complete original requests after a clear confirmation", () => {
  expect(question.question).toBe("Did you mean Theo for “start a channel”, Code Reviewer for “reach readers”?");
  expect(answerOwners(question, "Yes, please.", team)?.parts).toEqual(new Map([["one", [tasks[0]]], ["two", [tasks[1]]]]));
  expect(answerOwners(question, "Yes", team.slice(0, 1))).toBeNull();
  expect(answerOwners(question, "Yes but only the second one", team)).toBeNull();
  expect(answerOwners(question, "No", team)).toBeNull();
});

it.each(["swap them", "Code Reviewer then Theo", "No, Code Reviewer and Theo"])("accepts a correction by voice with %s", text => {
  const resolved = answerOwners(question, text, team);
  expect(resolved?.responders).toEqual([...team].reverse());
  expect(resolved?.parts.get("one")).toEqual([tasks[1]]);
});

it("asks for names when there is no unique proposal", () => {
  const extra = [...team, { id: "three", name: "Maya" }];
  const open = askOwners(tasks, extra, extra);
  expect(open.proposed).toEqual([]);
  expect(answerOwners(open, "yes", extra)).toBeNull();
  expect(answerOwners(open, "Theo", extra)).toBeNull();
  expect(answerOwners(open, "Theo and Maya", extra)?.parts.get("three")).toEqual([tasks[1]]);
  const duplicate = [...team, { id: "third", name: "Theo" }];
  expect(askOwners(tasks, team, duplicate).proposed).toEqual([]);
  expect(answerOwners(open, "Theo and Code Reviewer", duplicate)).toBeNull();
});
