import { expect, it } from "vitest";

import { autoRoomDefault, lastAddressedBot, roomTurnMembers, roomWidgetAuthor } from "./room-routing-members.ts";

const ids = (members: ReadonlyArray<{ id: string }>) => members.map((member) => member.id);

it("a member from another place answers in the room but leads no team run; one that cannot be reached is picked by nobody but the person naming it", () => {
  const members = [
    { id: "writer" },
    { id: "archived", hidden: true },
    { id: "held" },
    { id: "paused" },
    { id: "link-0000abcd-atlas", home: {} },
    { id: "link-0000abcd-nova", home: { gone: "off" } },
    { id: "link-0000abcd-scout", home: { gone: "missing" } },
  ];
  const { availableMembers, goalMembers, routableMembers } = roomTurnMembers(members, (member) => member.id === "held", (member) => member.id === "paused");
  // Named by the person, each is still found: the room then says why one that is out of reach does not answer.
  expect(ids(availableMembers)).toEqual(["writer", "held", "paused", "link-0000abcd-atlas", "link-0000abcd-nova", "link-0000abcd-scout"]);
  expect(ids(goalMembers)).toEqual(["writer", "paused"]);
  expect(ids(routableMembers)).toEqual(["writer", "link-0000abcd-atlas"]);
  // The room's own choice of who answers never falls on one that is out of reach.
  expect(autoRoomDefault({ kind: "auto", fallbackBotId: "link-0000abcd-nova" } as never, routableMembers)).toEqual({ kind: "member", botId: "writer" });
});

it("in a room thread on Auto, the bot the person last named alone keeps the thread until the person names another", () => {
  const members = [{ id: "project1" }, { id: "project2" }];
  const named = (text: string) => members.filter((member) => text.includes(`@${member.id}`));
  const user = (text: string) => ({ role: "user", kind: "text", text });
  const bot = (text: string) => ({ role: "bot", kind: "text", text });
  // project1 handed work to project2, which spoke last: a follow-up naming no one still goes to project1.
  expect(lastAddressedBot([user("@project1 plan the release"), bot("asking @project2"), bot("done")], members, named)?.id).toBe("project1");
  expect(lastAddressedBot([user("@project1 plan"), bot("…"), user("and the map?")], members, named)?.id).toBe("project1");
  // Naming another moves the thread; naming both, or no one ever, leaves it to Auto.
  expect(lastAddressedBot([user("@project1 plan"), user("@project2 take the map")], members, named)?.id).toBe("project2");
  expect(lastAddressedBot([user("@project1 plan"), user("@project1 @project2 both look")], members, named)).toBeUndefined();
  expect(lastAddressedBot([user("plan the release"), bot("…")], members, named)).toBeUndefined();
  // A widget answer's form value is not a typed mention.
  const answer = { ...user("@project2"), widgetPress: { label: "Send", action: { type: "submit" } } };
  expect(lastAddressedBot([user("@project1 plan"), answer, user("and the map?")], members, named)?.id).toBe("project1");
  // A bot no one can route to now is not picked.
  expect(lastAddressedBot([user("@project1 plan")], [{ id: "project2" }], named)).toBeUndefined();
});

it("never falls back to another member when a queued widget loses its author", () => {
  const members = [{ id: "other" }, { id: "author" }];
  expect(roomWidgetAuthor(members, "author", "author")).toBe(members[1]);
  expect(roomWidgetAuthor(members, undefined, "author")).toBeUndefined();
  expect(() => roomWidgetAuthor(members, "author", "other")).toThrow();
  expect(() => roomWidgetAuthor([], "author", "author")).toThrow();
});
