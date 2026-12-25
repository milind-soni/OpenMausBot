import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { OPEN_TEAM_RULES } from "../../shared/team-rules.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createTeamRules } from "../team-rules.ts";
import { callRoute } from "./call-route.ts";
import { createTeamRulesRoutes } from "./team-rules.ts";

const AUTH = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const PATH = "/api/team/rules";
let dataDir = "";
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "omb-team-rules-route-")); });
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function setup(team = true) {
  const rows: unknown[] = [];
  let told = 0;
  const rules = team ? createTeamRules({ team: { name: "Acme" }, dataDir, people: () => [], personName: () => undefined, language: () => undefined, turnPerson: () => null, bot: () => null }) : null;
  const routes = createTeamRulesRoutes({ rules, record: (_auth, row) => { rows.push(row); }, changed: () => { told++; } });
  return { rows, told: () => told, call: (method: string, body?: unknown) => callRoute(routes, { method, path: PATH, auth: AUTH, body }) };
}

describe("/api/team/rules", () => {
  it("anyone on the team reads the rules; only an admin's sign-in reaches the change", () => {
    expect(requiredScope("GET", PATH)).toBe("client");
    expect(requiredScope("PUT", PATH)).toBe("admin");
  });

  it("changes the rules it is sent, tells open pages once and records one row for each that changed", async () => {
    const { call, rows, told } = setup();
    expect(await call("GET")).toEqual({ status: 200, body: OPEN_TEAM_RULES });
    const after = { makeBots: "admins", shareWithEveryone: "everyone", connectApps: "admins" };
    expect(await call("PUT", { makeBots: "admins", shareWithEveryone: "everyone", connectApps: "admins" })).toEqual({ status: 200, body: after });
    expect(rows).toEqual([
      { category: "config", action: "rules.update", target: { kind: "team-rule", id: "makeBots" }, changed: ["makeBots"], before: { makeBots: "everyone" }, after: { makeBots: "admins" } },
      { category: "config", action: "rules.update", target: { kind: "team-rule", id: "connectApps" }, changed: ["connectApps"], before: { connectApps: "everyone" }, after: { connectApps: "admins" } },
    ]);
    expect(told()).toBe(1);
    expect(await call("PUT", { makeBots: "admins" }), "the same again").toEqual({ status: 200, body: after });
    expect([rows.length, told()]).toEqual([2, 1]);
  });

  it("refuses anything that is not a rule, and changes nothing", async () => {
    const { call, rows } = setup();
    for (const body of [{}, { makeBots: "me" }, { makeBots: "admins", other: 1 }, []]) expect((await call("PUT", body)).status, JSON.stringify(body)).toBe(400);
    expect((await call("DELETE")).status).toBe(405);
    expect((await call("GET")).body).toEqual(OPEN_TEAM_RULES);
    expect(rows).toEqual([]);
  });

  it("is not there anywhere but on a team", async () => {
    const { call } = setup(false);
    expect((await call("GET")).status).toBe(404);
    expect((await call("PUT", { makeBots: "admins" })).status).toBe(404);
  });
});

describe("the ways a bot arrives that only an admin's sign-in reaches", () => {
  it("need no rule of their own", () => {
    for (const path of ["/api/teams/import", "/api/share/import", "/api/org-library/add"]) expect(requiredScope("POST", path), path).toBe("admin");
  });
});
