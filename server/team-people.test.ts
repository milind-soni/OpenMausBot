import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as atomic from "./atomic.ts";
import { personKey } from "./person-key.ts";
import { createTeamPeople, TEAM_PEOPLE_FILE } from "./team-people.ts";

const dirs: string[] = [];
const dir = () => { const made = mkdtempSync(join(tmpdir(), "omb-team-people-")); dirs.push(made); return made; };
afterEach(() => { for (const made of dirs.splice(0)) rmSync(made, { recursive: true, force: true }); });

describe("the people a Team Cloud bot can report to", () => {
  it("retries required cleanup on repeated removal and before rejoining across a restart", () => {
    const at = dir();
    const email = "ada@acme.test";
    const people = createTeamPeople(at);
    people.seen(email, "member");
    const fail = () => { throw new Error("storage unavailable"); };
    people.onRemoval(fail);
    expect(() => people.left(email)).toThrow("storage unavailable");
    expect(people.has(email)).toBe(false);
    expect(() => people.left(email)).toThrow("storage unavailable");
    const restarted = createTeamPeople(at);
    const off = restarted.onRemoval(fail);
    expect(() => restarted.seen(email, "member")).toThrow("storage unavailable");
    expect(restarted.gone(email)).toBe(true);
    off();
    const erased: string[] = [];
    restarted.onRemoval(address => { erased.push(address); });
    restarted.seen(email, "member");
    expect(erased).toEqual([email]);
    expect(restarted.has(email)).toBe(true);
  });

  it.each(["join", "leave"])("keeps failed erasure across roster overflow on %s and restart", event => {
    const at = dir();
    const email = "ada@acme.test";
    const people = createTeamPeople(at);
    people.onRemoval(() => { throw new Error("disk full"); });
    expect(() => people.left(email)).toThrow("disk full");
    const path = join(at, TEAM_PEOPLE_FILE);
    const filler = Array.from({ length: 499 }, (_, i) => ({
      email: `member${i}@acme.test`, role: "member", firstSeenAt: 1, lastSeenAt: 1,
    }));
    const saved = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...saved, people: [...filler, ...saved.people] }));
    const full = createTeamPeople(at);
    if (event === "join") full.seen("next@acme.test", "member");
    else full.left("next@acme.test");
    expect(full.everyone().some(row => row.email === email)).toBe(false);
    const reopened = createTeamPeople(at);
    expect(reopened.gone(email)).toBe(true);
    const off = reopened.onRemoval(() => { throw new Error("disk full"); });
    expect(() => reopened.seen(email, "member")).toThrow("disk full");
    expect(reopened.has(email)).toBe(false);
    off();
    const save = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw new Error("roster unavailable"); });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(() => reopened.seen(email, "member")).toThrow("roster unavailable");
        expect(reopened.gone(email)).toBe(true);
      }
    } finally {
      save.mockRestore();
    }
    const remove = vi.fn();
    reopened.onRemoval(remove);
    reopened.seen(email, "member");
    expect(remove).toHaveBeenCalledWith(email);
    expect(createTeamPeople(at).gone(email)).toBe(false);
  });

  it("keeps the member departed if the roster cannot commit their return", () => {
    const at = dir();
    const email = "ada@acme.test";
    const people = createTeamPeople(at);
    people.left(email);
    const save = vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(() => { throw new Error("storage full"); });
    try {
      expect(() => people.seen(email, "member")).toThrow("storage full");
      expect(people.gone(email)).toBe(true);
      expect(createTeamPeople(at).gone(email)).toBe(true);
    } finally {
      save.mockRestore();
    }
    people.seen(email, "member");
    expect(createTeamPeople(at).has(email)).toBe(true);
  });

  it("are everyone the Admin paired, kept across a restart, by address", () => {
    const at = dir();
    const people = createTeamPeople(at);
    people.seen(" Ada@Acme.test ", "admin");
    people.seen("bob@acme.test", "member");
    expect(createTeamPeople(at).list().map((person) => [person.email, person.role])).toEqual([["ada@acme.test", "admin"], ["bob@acme.test", "member"]]);
    expect(people.has("ADA@acme.test")).toBe(true);
    expect(people.has("cleo@acme.test")).toBe(false);
  });

  it("stop offering someone the Admin said left, until they are paired again", () => {
    const at = dir();
    const people = createTeamPeople(at);
    people.seen("bob@acme.test", "member");
    people.left("bob@acme.test");
    const reread = createTeamPeople(at);
    expect(reread.list()).toEqual([]);
    expect([reread.has("bob@acme.test"), reread.gone("bob@acme.test")]).toEqual([false, true]);
    reread.seen("bob@acme.test", "member");
    expect([reread.has("bob@acme.test"), reread.gone("bob@acme.test")]).toEqual([true, false]);
  });

  it("are found by their key while they are on the team, joined when they last did", () => {
    let at = 100;
    const people = createTeamPeople(dir(), () => at);
    const bob = personKey({ id: "", email: "bob@acme.test" });
    expect(people.member(bob)).toBeUndefined();
    people.seen("bob@acme.test", "member");
    at = 200;
    people.seen("bob@acme.test", "admin");
    expect(people.member(bob)).toMatchObject({ role: "admin", firstSeenAt: 100 });
    people.left("bob@acme.test");
    expect([people.member(bob), people.member(null)]).toEqual([undefined, undefined]);
    at = 300;
    people.seen("bob@acme.test", "member");
    expect(people.member(bob)?.firstSeenAt).toBe(300);
  });

  it("say who joined, changed role or left, not each pairing", () => {
    const people = createTeamPeople(dir());
    const changes: string[] = [];
    people.onChange((email, change) => changes.push(`${email} ${change}`));
    people.seen("ada@acme.test", "member");
    people.seen("ada@acme.test", "member");
    people.seen("ada@acme.test", "admin");
    people.left("ada@acme.test");
    people.left("ada@acme.test");
    people.seen("ada@acme.test", "admin");
    expect(changes).toEqual(["ada@acme.test joined", "ada@acme.test role", "ada@acme.test left", "ada@acme.test joined"]);
  });
});
