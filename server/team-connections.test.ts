import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { appLabel, ConnectionScopes } from "./team-connections.ts";

const scopesFile = () => join(mkdtempSync(join(tmpdir(), "omb-connection-scopes-")), "team-connection-scopes.json");
const saved = (file: string) => JSON.parse(readFileSync(file, "utf8"));

it("names an app as people write it, and never by a name its slug doesn't say", () => {
  expect(["googlecalendar", "github", "google_search_console", "twitter", "somethingnew"].map(appLabel)).toEqual(["Google Calendar", "GitHub", "Google Search Console", "Twitter", "Somethingnew"]);
});

describe("ConnectionScopes", () => {
  it("reads a file that lists only what is each person's", () => {
    const file = scopesFile();
    writeFileSync(file, JSON.stringify({ v: 1, apps: { gmail: "person" }, mcp: { mail: "person" } }));
    const scopes = new ConnectionScopes(file);
    expect(scopes.person("app")).toEqual(["gmail"]);
    expect(scopes.person("mcp")).toEqual(["mail"]);
    expect(scopes.scope("app", "gmail")).toBe("person");
    expect(scopes.scope("app", "slack"), "what the file doesn't name is the team's").toBe("team");
    expect(scopes.recorded("app", "slack")).toBe(false);
  });

  it("makes something new each person's once, and never over an admin's choice", () => {
    const file = scopesFile();
    const scopes = new ConnectionScopes(file);
    expect(scopes.claimNew("app", "slack")).toBe(true);
    expect(scopes.scope("app", "slack")).toBe("person");
    scopes.set("app", "slack", "team");
    expect(scopes.claimNew("app", "slack"), "an admin chose the team").toBe(false);
    expect(scopes.scope("app", "slack")).toBe("team");
    scopes.set("app", "figma", "team");
    expect(scopes.claimNew("app", "figma"), "chosen before anyone asked for it").toBe(false);
    expect(saved(file)).toEqual({ v: 1, apps: {}, mcp: {}, team: { apps: { slack: "team", figma: "team" }, mcp: {} } });
    const again = new ConnectionScopes(file);
    expect(again.claimNew("app", "slack"), "after a restart too").toBe(false);
    again.set("app", "slack", "person");
    expect(saved(file).apps).toEqual({ slack: "person" });
    expect(saved(file).team.apps).toEqual({ figma: "team" });
  });

  it("forgets what is gone, so it is new when it comes back", () => {
    const scopes = new ConnectionScopes(scopesFile());
    scopes.set("mcp", "notes", "team");
    scopes.forget("mcp", "notes");
    expect(scopes.recorded("mcp", "notes")).toBe(false);
    expect(scopes.claimNew("mcp", "notes")).toBe(true);
    scopes.forget("mcp", "notes");
    expect(scopes.scope("mcp", "notes")).toBe("team");
  });

  it("keeps the servers already there the team's, once, where the file lists no team choices", () => {
    const file = scopesFile();
    writeFileSync(file, JSON.stringify({ v: 1, apps: {}, mcp: { mail: "person" } }));
    const scopes = new ConnectionScopes(file);
    scopes.keepExistingServers(["mail", "notes", "Not A Name"]);
    expect(saved(file)).toEqual({ v: 1, apps: {}, mcp: { mail: "person" }, team: { apps: {}, mcp: { notes: "team" } } });
    expect(scopes.claimNew("mcp", "notes")).toBe(false);
    const later = new ConnectionScopes(file);
    later.keepExistingServers(["mail", "notes", "added_since"]);
    expect(later.claimNew("mcp", "added_since"), "a server added since is new").toBe(true);
  });

  it("starts empty from a file it can't read", () => {
    const file = scopesFile();
    writeFileSync(file, "{ not json");
    const scopes = new ConnectionScopes(file);
    expect(scopes.person("app")).toEqual([]);
    expect(scopes.scope("mcp", "mail")).toBe("team");
  });
});
