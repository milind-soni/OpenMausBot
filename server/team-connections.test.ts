import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { mcpAuthFile, readMcpAuthorization } from "./mcp-auth-files.ts";
import { ConnectionScopes, PEOPLE_CONNECTIONS_DIR, PeopleConnections } from "./team-connections.ts";

const dirs: string[] = [];
const people = (): { data: string; people: PeopleConnections } => {
  const data = mkdtempSync(join(tmpdir(), "omb-people-"));
  dirs.push(data);
  return { data, people: new PeopleConnections({ dataDir: data, brokerUrl: () => null, clients: () => undefined, isOwnerLive: () => true }) };
};
const write = (file: string, value: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
};
const scopesFile = () => join(mkdtempSync(join(tmpdir(), "omb-connection-scopes-")), "team-connection-scopes.json");
const saved = (file: string) => JSON.parse(readFileSync(file, "utf8"));

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

describe("a member's key and a removed server's files", () => {
  const url = "https://docs.example.test/mcp";
  const key = { url, header: "Authorization", value: "Bearer key" };

  it("deletes the deleted key's bearer and leaves another member's and another server's alone", () => {
    const { data, people: connections } = people();
    connections.putKey("p_aaaaaaaaaaaaaaaaaaaaaa", "ada@example.test", "docs", key);
    connections.putKey("p_bbbbbbbbbbbbbbbbbbbbbb", "ben@example.test", "docs", { ...key, value: "Bearer ben" });
    connections.putKey("p_aaaaaaaaaaaaaaaaaaaaaa", "ada@example.test", "notes", { ...key, url: "https://notes.example.test/mcp" });
    const ada = mcpAuthFile(data, "bot-a", "thread-a", "docs", "p_aaaaaaaaaaaaaaaaaaaaaa");
    const ben = mcpAuthFile(data, "bot-a", "thread-a", "docs", "p_bbbbbbbbbbbbbbbbbbbbbb");
    const notes = mcpAuthFile(data, "bot-a", "thread-a", "notes", "p_aaaaaaaaaaaaaaaaaaaaaa");
    write(ada, "Bearer key");
    write(ben, "Bearer ben");
    write(notes, "Bearer other");
    connections.deleteKey("p_aaaaaaaaaaaaaaaaaaaaaa", "docs");
    expect(existsSync(ada)).toBe(false);
    expect(readMcpAuthorization(ada)).toBeNull();
    expect(existsSync(ben)).toBe(true);
    expect(existsSync(notes)).toBe(true);
    expect(connections.key("p_aaaaaaaaaaaaaaaaaaaaaa", "docs", url)).toBeNull();
  });

  it("keeps a member's OAuth bearer and sign-in when their own key goes", () => {
    const { data, people: connections } = people();
    connections.putKey("p_aaaaaaaaaaaaaaaaaaaaaa", "ada@example.test", "docs", key);
    connections.oauth("p_aaaaaaaaaaaaaaaaaaaaaa").adopt("docs", url, { url, state: "signed-in", tokens: { access: "Bearer oauth" } });
    const file = mcpAuthFile(data, "bot-a", "thread-a", "docs", "p_aaaaaaaaaaaaaaaaaaaaaa");
    write(file, "Bearer oauth");
    connections.deleteKey("p_aaaaaaaaaaaaaaaaaaaaaa", "docs");
    expect(existsSync(file)).toBe(true);
    expect(connections.oauth("p_aaaaaaaaaaaaaaaaaaaaaa").authState("docs", url)).toBe("signed-in");
    expect(connections.key("p_aaaaaaaaaaaaaaaaaaaaaa", "docs", url)).toBeNull();
  });

  it("keeps the key record when the bearer cleanup fails, so the deletion can be retried", () => {
    const { data, people: connections } = people();
    connections.putKey("p_aaaaaaaaaaaaaaaaaaaaaa", "ada@example.test", "docs", key);
    mkdirSync(mcpAuthFile(data, "bot-a", "thread-a", "docs", "p_aaaaaaaaaaaaaaaaaaaaaa"), { recursive: true });
    expect(() => connections.deleteKey("p_aaaaaaaaaaaaaaaaaaaaaa", "docs")).toThrow();
    expect(connections.key("p_aaaaaaaaaaaaaaaaaaaaaa", "docs", url)).toEqual(key);
  });

  it("removes a deleted server's bearers even for members with only a key and no OAuth folder", () => {
    const { data, people: connections } = people();
    connections.putKey("p_aaaaaaaaaaaaaaaaaaaaaa", "ada@example.test", "docs", key);
    connections.putKey("p_bbbbbbbbbbbbbbbbbbbbbb", "ben@example.test", "docs", { ...key, value: "Bearer ben" });
    rmSync(join(data, PEOPLE_CONNECTIONS_DIR, "mcp-oauth"), { recursive: true, force: true });
    const ada = mcpAuthFile(data, "bot-a", "thread-a", "docs", "p_aaaaaaaaaaaaaaaaaaaaaa");
    const ben = mcpAuthFile(data, "bot-b", "thread-b", "docs", "p_bbbbbbbbbbbbbbbbbbbbbb");
    const notes = mcpAuthFile(data, "bot-a", "thread-a", "notes", "p_aaaaaaaaaaaaaaaaaaaaaa");
    write(ada, "Bearer key");
    write(ben, "Bearer ben");
    write(notes, "Bearer other");
    connections.forgetServer("docs");
    expect(existsSync(ada)).toBe(false);
    expect(existsSync(ben)).toBe(false);
    expect(readMcpAuthorization(ada)).toBeNull();
    expect(readMcpAuthorization(ben)).toBeNull();
    expect(existsSync(notes)).toBe(true);
    expect(connections.key("p_aaaaaaaaaaaaaaaaaaaaaa", "docs", url)).toBeNull();
    expect(connections.key("p_bbbbbbbbbbbbbbbbbbbbbb", "docs", url)).toBeNull();
  });

  it("removes a deleted server's sign-in along with its bearer", () => {
    const { data, people: connections } = people();
    connections.putKey("p_aaaaaaaaaaaaaaaaaaaaaa", "ada@example.test", "docs", key);
    connections.oauth("p_aaaaaaaaaaaaaaaaaaaaaa").adopt("docs", url, { url, state: "signed-in", tokens: { access: "Bearer oauth" } });
    const file = mcpAuthFile(data, "bot-a", "thread-a", "docs", "p_aaaaaaaaaaaaaaaaaaaaaa");
    write(file, "Bearer oauth");
    connections.forgetServer("docs");
    expect(existsSync(file)).toBe(false);
    expect(connections.oauth("p_aaaaaaaaaaaaaaaaaaaaaa").authState("docs", url)).not.toBe("signed-in");
    expect(connections.key("p_aaaaaaaaaaaaaaaaaaaaaa", "docs", url)).toBeNull();
  });

  it("keeps the key records when the server's bearer cleanup fails, so the removal can be retried", () => {
    const { data, people: connections } = people();
    connections.putKey("p_aaaaaaaaaaaaaaaaaaaaaa", "ada@example.test", "docs", key);
    mkdirSync(mcpAuthFile(data, "bot-a", "thread-a", "docs", "p_aaaaaaaaaaaaaaaaaaaaaa"), { recursive: true });
    expect(() => connections.forgetServer("docs")).toThrow();
    expect(connections.key("p_aaaaaaaaaaaaaaaaaaaaaa", "docs", url)).toEqual(key);
  });
});
