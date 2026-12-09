import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { sharedDepartmentName, TeamPrivateFirstLine, TeamPrivateHeader, TeamSharedHeader, teamPrivateChatsLineDue } from "./TeamPrivateChatsLine";

const memory = () => {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
};

describe("who can see a team's private chat", () => {
  it("says it in the header of every private chat", () => {
    expect(renderToStaticMarkup(createElement(TeamPrivateHeader))).toContain("Private · only you");
    expect(renderToStaticMarkup(createElement(TeamPrivateHeader))).not.toContain("admins");
  });

  it("says, once, that nobody else sees it: no other member and no admin", () => {
    const html = renderToStaticMarkup(createElement(TeamPrivateFirstLine, { team: { id: "acme-first-line", name: "Acme" } }));
    expect(html).toContain("Your chats in Acme are private. Only you can see them: not other members, not Acme&#x27;s admins.");
  });

  it("says, in a team bot's shared chats, that everyone in the team can see them", () => {
    expect(renderToStaticMarkup(createElement(TeamSharedHeader, { team: { name: "Acme" } }))).toContain("Shared · everyone in Acme can see");
  });

  it("says only the people added can see them when the bot is shared that way, never everyone", () => {
    const html = renderToStaticMarkup(createElement(TeamSharedHeader, { team: { name: "Acme" }, onlyPeopleAdded: true }));
    expect(html).toContain("Shared · only people added and admins can see");
    expect(html).not.toContain("everyone");
  });

  it("names the department when a restricted bot is shared through its department, and notes extra added people when present", () => {
    const html = renderToStaticMarkup(createElement(TeamSharedHeader, { team: { name: "Acme" }, onlyPeopleAdded: true, department: "Sales" }));
    expect(html).toContain("Shared · Sales and admins can see");
    expect(html).not.toContain("only people added");
    const withExtra = renderToStaticMarkup(createElement(TeamSharedHeader, { team: { name: "Acme" }, onlyPeopleAdded: true, department: "Sales", plusPeople: true }));
    expect(withExtra).toContain("Shared · Sales, people added, and admins can see");
    expect(sharedDepartmentName({ departmentShared: true, section: "Sales" })).toBe("Sales");
    expect(sharedDepartmentName({ departmentShared: false, section: "Sales" })).toBeUndefined();
    expect(sharedDepartmentName({ departmentShared: true, section: "   " })).toBeUndefined();
  });

  it("keeps the bot's name in view on a narrow header: the label gives way to its icon, never the name", () => {
    for (const html of [renderToStaticMarkup(createElement(TeamSharedHeader, { team: { name: "Acme" } })), renderToStaticMarkup(createElement(TeamPrivateHeader))]) {
      expect(html).not.toMatch(/^<span[^>]*\bshrink-0\b/);
      expect(html).toMatch(/^<span[^>]*title="[^"]+"[^>]*class="[^"]*\bmin-w-0\b/);
      expect(html).toMatch(/<span class="[^"]*@max-\[30rem\]\/chathead:sr-only[^"]*">/);
    }
  });

  it("says the sentence in one private chat per team, then never again on this device", () => {
    const storage = memory();
    expect(teamPrivateChatsLineDue("acme", storage)).toBe(true);
    expect(teamPrivateChatsLineDue("acme", storage)).toBe(false);
    expect(teamPrivateChatsLineDue("beta", storage)).toBe(true);
    // Storage that cannot be read: say it rather than never.
    expect(teamPrivateChatsLineDue("acme", null)).toBe(true);
    expect(teamPrivateChatsLineDue("acme", { getItem: () => { throw new Error("blocked"); }, setItem: () => {} })).toBe(true);
  });
});
