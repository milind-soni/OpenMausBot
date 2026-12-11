import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { closeMessageDb } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { sectionLineage } from "../section-context.ts";
import { Store } from "../store.ts";
import { callRoute } from "./call-route.ts";
import { createSidebarSectionRoutes, type SidebarSectionRouteDeps } from "./sidebar-sections.ts";

const auth = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;

describe("department hierarchy routes", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  const fixture = () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const deps: SidebarSectionRouteDeps = {
      store,
      teamComputers: { forSection: () => undefined } as unknown as SidebarSectionRouteDeps["teamComputers"],
      maxBots: 100,
      assertTeamComputerChangeIdle: () => {},
      wireBot: bot => bot as never,
      visibleFor: () => ({ everything: true, member: false, sections: (names: string[]) => names }),
      mayManage: () => true,
      mayEditBot: () => true,
    };
    return { store, route: createSidebarSectionRoutes(deps) };
  };

  it("creates, renames, moves and removes sub-departments through the admin API", async () => {
    const { route } = fixture();
    for (const name of ["Root", "Other"]) {
      expect((await callRoute(route, { method: "POST", path: "/api/sidebar-sections", auth, body: { name, botIds: [] } })).status).toBe(200);
    }
    const created = await callRoute(route, { method: "POST", path: "/api/sidebar-sections", auth, body: { name: "Leaf", parent: "Root", botIds: [] } });
    expect(created).toMatchObject({ status: 200, body: { departmentMeta: { parents: { Leaf: "Root" } } } });
    expect(sectionLineage("Leaf")).toEqual(["Root", "Leaf"]);
    const renamed = await callRoute(route, { method: "PATCH", path: "/api/sidebar-sections?section=Leaf", auth, body: { name: "Renamed", parent: "Other" } });
    expect(renamed.status).toBe(200);
    expect(sectionLineage("Renamed")).toEqual(["Other", "Renamed"]);
    expect((await callRoute(route, { method: "DELETE", path: "/api/sidebar-sections?section=Renamed", auth })).status).toBe(200);
    expect(sectionLineage("Renamed")).toEqual([]);
  });

  it("rejects an unknown parent and a cycle without exposing or changing another branch", async () => {
    const { route } = fixture();
    for (const name of ["Root", "Leaf"]) await callRoute(route, { method: "POST", path: "/api/sidebar-sections", auth, body: { name, botIds: [] } });
    await callRoute(route, { method: "PATCH", path: "/api/sidebar-sections?section=Leaf", auth, body: { parent: "Root" } });
    expect((await callRoute(route, { method: "POST", path: "/api/sidebar-sections", auth, body: { name: "Orphan", parent: "Missing", botIds: [] } })).status).toBe(404);
    const cycle = await callRoute(route, { method: "PATCH", path: "/api/sidebar-sections?section=Root", auth, body: { parent: "Leaf" } });
    expect(cycle.status).toBe(409);
    expect(sectionLineage("Leaf")).toEqual(["Root", "Leaf"]);
    expect((await callRoute(route, { method: "DELETE", path: "/api/sidebar-sections?section=Root", auth })).status).toBe(409);
  });
});
