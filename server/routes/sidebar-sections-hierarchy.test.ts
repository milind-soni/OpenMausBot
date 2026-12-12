import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import * as atomic from "../atomic.ts";
import { DATA_DIR } from "../config.ts";
import { closeMessageDb } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { sectionLineage, SECTION_CONTEXTS_FILE } from "../section-context.ts";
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
      teamComputers: { forSection: () => undefined, renameSection: () => false } as unknown as SidebarSectionRouteDeps["teamComputers"],
      maxBots: 100,
      assertTeamComputerChangeIdle: () => {},
      wireBot: bot => bot as never,
      visibleFor: () => ({ everything: true, member: false, sections: (names: string[]) => names }),
      mayManage: () => true,
      mayEditBot: () => true,
      broadcastDepartmentMeta: vi.fn(),
    };
    return { store, route: createSidebarSectionRoutes(deps), broadcast: deps.broadcastDepartmentMeta! };
  };

  it("creates, renames, moves and removes sub-departments through the admin API", async () => {
    const { route, broadcast } = fixture();
    for (const name of ["Root", "Other"]) {
      expect((await callRoute(route, { method: "POST", path: "/api/sidebar-sections", auth, body: { name, botIds: [] } })).status).toBe(200);
    }
    const created = await callRoute(route, { method: "POST", path: "/api/sidebar-sections", auth, body: { name: "Leaf", parent: "Root", botIds: [] } });
    expect(created).toMatchObject({ status: 200, body: { departmentMeta: { parents: { Leaf: "Root" } } } });
    expect(broadcast).toHaveBeenCalled();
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

  it("broadcasts child metadata and leaves no partial department when the shared file cannot be saved", async () => {
    const { store, route } = fixture();
    await callRoute(route, { method: "POST", path: "/api/sidebar-sections", auth, body: { name: "Root", botIds: [] } });
    await callRoute(route, { method: "POST", path: "/api/sidebar-sections", auth, body: { name: "Other", botIds: [] } });
    const bot = store.createBot({ name: "Scout", section: "Leaf" });
    store.moveSection("Leaf", "Root");
    const write = atomic.writeFileAtomic;
    const failing = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((target, data, options) => {
      if (target === SECTION_CONTEXTS_FILE) throw new Error("disk full");
      write(target, data, options);
    });
    try {
      await expect(callRoute(route, { method: "PATCH", path: "/api/sidebar-sections?section=Leaf", auth, body: { name: "Renamed", parent: "Other" } })).rejects.toThrow("disk full");
    } finally { failing.mockRestore(); }
    expect(sectionLineage("Leaf")).toEqual(["Root", "Leaf"]);
    expect(sectionLineage("Renamed")).toEqual([]);
    expect(store.bot(bot.id)?.section).toBe("Leaf");
  });

  it("does not assign bots or register a child when its parent cannot be saved", async () => {
    const { store, route } = fixture();
    await callRoute(route, { method: "POST", path: "/api/sidebar-sections", auth, body: { name: "Root", botIds: [] } });
    const bot = store.createBot({ name: "Scout" });
    const write = atomic.writeFileAtomic;
    const failing = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((target, data, options) => {
      if (target === SECTION_CONTEXTS_FILE) throw new Error("disk full");
      write(target, data, options);
    });
    try {
      await expect(callRoute(route, { method: "POST", path: "/api/sidebar-sections", auth, body: { name: "Leaf", parent: "Root", botIds: [bot.id] } })).rejects.toThrow("disk full");
    } finally { failing.mockRestore(); }
    expect(store.sections).toEqual(["Root"]);
    expect(store.bot(bot.id)?.section).toBeUndefined();
  });
});
