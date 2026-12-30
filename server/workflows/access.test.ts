import { it, expect } from "vitest";
import { workflowAccess } from "./access.ts";
const scope = { actor: "alice", tenant: "place", team: true, admin: true, privateOwner: "bob", visible: true, editable: true };
it("does not grant private routine access to a team admin", () => {
  expect(workflowAccess(scope)).toBeUndefined();
  expect(workflowAccess({ ...scope, actor: "bob" })?.scope.audience).toEqual({kind:"private",personKey:"bob"});
});
it("separates a room read from authority to rate an automation", () => {
  const room = { ...scope, privateOwner: null, groupId: "room", editable: false };
  expect(workflowAccess(room)?.canEdit).toBe(false);
  expect(workflowAccess({...room, visible:false})).toBeUndefined();
});
it("keeps personal records and private reviews on shared bots scoped to the actor", () => {
  expect(workflowAccess({...scope,privateOwner:null})?.scope.audience).toEqual({kind:"private",personKey:"alice"});
  expect(workflowAccess({...scope, privateOwner:null, actor:""})).toBeUndefined();
});
