import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionRegistry } from "../sessions.ts";
import { createTeamPeople } from "../team-people.ts";
import { createTeamOwners } from "./team-owners.ts";

it("keeps departed members out on startup and lets a failed cleanup retry the same pairing", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "team-rejoin-"));
  try {
    const file = join(dataDir, "sessions.json");
    const member = { email: "ada@acme.test", role: "member" as const };
    const first = new SessionRegistry({ file });
    const old = first.openPairing({ scopes: ["client"], member });
    expect(first.exchange({ code: old.code, label: "phone", source: "a" }).ok).toBe(true);
    first.close();
    createTeamPeople(dataDir).left(member.email);

    const sessions = new SessionRegistry({ file });
    expect(sessions.list()).toHaveLength(1);
    const { people } = createTeamOwners({
      dataDir, sessions, team: { id: "acme", name: "Acme" }, starters: new Map(),
      store: () => { throw new Error("unexpected bot lookup"); }, audienceOf: () => { throw new Error("unexpected audience lookup"); },
    });
    expect(people!.gone(member.email)).toBe(true);
    const off = people!.onRemoval(() => { throw new Error("storage unavailable"); });
    const { code } = sessions.openPairing({ scopes: ["client"], member });
    const request = { code, label: "phone", source: "a", attemptId: "retry-123456" };
    expect(() => sessions.exchange(request)).toThrow("storage unavailable");
    expect(people!.gone(member.email)).toBe(true);
    expect(sessions.list()).toHaveLength(0);
    expect(JSON.parse(readFileSync(file, "utf8")).sessions).toHaveLength(0);
    off();
    const result = sessions.exchange(request);
    expect(result.ok).toBe(true);
    expect(people!.has(member.email)).toBe(true);
    expect(sessions.exchange(request)).toEqual(result);
    expect(sessions.list()).toHaveLength(1);
    sessions.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
