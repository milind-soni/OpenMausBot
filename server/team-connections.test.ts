import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { mcpAuthFile, readMcpAuthorization } from "./mcp-auth-files.ts";
import { PEOPLE_CONNECTIONS_DIR, PeopleConnections } from "./team-connections.ts";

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

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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
