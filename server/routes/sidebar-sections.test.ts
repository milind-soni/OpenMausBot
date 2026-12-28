import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { closeMessageDb } from "../message-db.ts";
import { requiredScope, serviceAllowed, type RequestAuth } from "../request-auth.ts";
import { readDepartmentMembers, readDepartmentMeta, readSectionContext, writeDepartmentColor, writeDepartmentMembers, writeSectionContext } from "../section-context.ts";
import { Store } from "../store.ts";
import { TeamComputers } from "../team-computers.ts";
import { closeThreadRows } from "../registry-dual.ts";
import { callRoute } from "./call-route.ts";
import { createSidebarSectionRoutes, storeRefusal, type SidebarSectionRouteDeps } from "./sidebar-sections.ts";

const cleanup = () => {
  closeMessageDb();
  closeThreadRows();
  rmSync(DATA_DIR, { recursive: true, force: true });
};

beforeEach(cleanup);
afterEach(cleanup);

describe("a department refusal the store words", () => {
  it("carries its key, with the store's English unchanged", () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    store.createBot({ name: "Scout", section: "Delivery" });
    const missing = store.deleteSection("Nowhere")!;
    expect(storeRefusal(store.renameSection("Nowhere", "Elsewhere")!)).toEqual(storeRefusal(missing));
    const badName = store.renameSection("Delivery", "Bad\u0001name")!;
    expect(storeRefusal(missing)).toEqual({ error: "No such department", errorKey: "serverError.department.notFound" });
    expect(storeRefusal(badName)).toEqual({
      error: "Department name must be 1 to 60 characters without control characters", errorKey: "serverError.department.nameRule",
    });
  });

  it("stays plain English when the app has no words for it", () => {
    expect(storeRefusal("A team with that name already exists")).toEqual({ error: "A team with that name already exists" });
  });
});

describe("DELETE /api/sidebar-sections/empty", () => {
  const adminAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

  function harness() {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const teamComputers = new TeamComputers(join(DATA_DIR, "team-computers.json"), randomUUID());
    const renamed = vi.fn();
    const broadcastDepartmentMeta = vi.fn();
    const handler = createSidebarSectionRoutes({
      store,
      teamComputers,
      maxBots: 100,
      assertTeamComputerChangeIdle: () => {},
      wireBot: (bot) => bot as never,
      visibleFor: () => ({ sections: (list) => [...list], everything: true, member: false }),
      renamed,
      broadcastDepartmentMeta,
      mayManage: () => true,
      mayEditBot: () => true,
    });
    const call = async (method: string, path: string, body?: unknown) => {
      let status = 0;
      let payload: unknown;
      const result = await handler({
        req: {} as IncomingMessage,
        res: {} as ServerResponse,
        url: new URL(`http://127.0.0.1${path}`),
        path: new URL(`http://127.0.0.1${path}`).pathname,
        method,
        auth: adminAuth,
        json: (_res, code, data) => { status = code; payload = data; },
        readBody: async () => body ?? {},
      });
      return { result, status, payload };
    };
    return { store, teamComputers, renamed, broadcastDepartmentMeta, call };
  }

  it("stays admin-scoped and denied to service-trust loopback", () => {
    expect(requiredScope("DELETE", "/api/sidebar-sections/empty")).toBe("admin");
    expect(requiredScope("DELETE", "/api/sidebar-sections/empty", { sharedComputers: true, perBotLocalVm: true }, true)).toBe("admin");
    expect(serviceAllowed("DELETE", "/api/sidebar-sections/empty")).toBe(false);
  });

  it("removes only truly empty departments and skips active bots, archived bots, rooms, people, and assigned computers", async () => {
    const { store, teamComputers, renamed, broadcastDepartmentMeta, call } = harness();

    store.createBot({ name: "Scout", section: "Delivery" });
    const archived = store.createBot({ name: "Legacy", section: "ArchivedDept" });
    store.patchBot(archived.id, { hidden: true });
    const helper = store.createBot({ name: "Helper" });
    const room = store.createGroup("Standup", [helper.id]);
    store.patchGroup(room.id, { section: "RoomOnly" });
    store.setBotsSection([], "PeopleOnly");
    writeDepartmentMembers("PeopleOnly", [{ name: "Ada Lovelace", email: "ada@example.test", role: "Lead", lead: true }]);
    store.setBotsSection([], "ComputerDept");
    const computer = teamComputers.create("Shared Box");
    teamComputers.assign(computer.id, "ComputerDept");
    store.setBotsSection([], "EmptyAlpha");
    store.setBotsSection([], "EmptyBeta");
    store.setBotsSection([], "BriefOnly");
    writeSectionContext("BriefOnly", "Answer in French");
    writeDepartmentColor("EmptyAlpha", "coral");
    const chief = store.createBot({ name: "Chief" });
    store.patchBot(chief.id, { chiefOfStaff: true, managedSections: ["EmptyAlpha", "Delivery"] });

    const { status, payload } = await call("DELETE", "/api/sidebar-sections/empty", {
      sections: ["Delivery", "ArchivedDept", "RoomOnly", "PeopleOnly", "ComputerDept", "EmptyAlpha", "EmptyBeta", "BriefOnly"],
    });
    expect(status).toBe(200);
    expect(payload).toEqual({
      removed: ["EmptyAlpha", "EmptyBeta"],
      skipped: [
        { section: "Delivery", reason: "has-bots" },
        { section: "ArchivedDept", reason: "has-archived-bots" },
        { section: "RoomOnly", reason: "has-rooms" },
        { section: "PeopleOnly", reason: "has-people" },
        { section: "ComputerDept", reason: "has-computer" },
        { section: "BriefOnly", reason: "has-instructions" },
      ],
      sections: ["Delivery", "ArchivedDept", "RoomOnly", "PeopleOnly", "ComputerDept", "BriefOnly"],
    });
    expect(store.sections).toEqual(["Delivery", "ArchivedDept", "RoomOnly", "PeopleOnly", "ComputerDept", "BriefOnly"]);
    expect(readDepartmentMembers("PeopleOnly")).toEqual([expect.objectContaining({ name: "Ada Lovelace", email: "ada@example.test" })]);
    expect(store.bot(chief.id)?.managedSections).toEqual(["Delivery"]);
    expect(readSectionContext("BriefOnly")?.text).toBe("Answer in French");
    expect(readDepartmentMeta().colors?.EmptyAlpha).toBeUndefined();
    expect(renamed.mock.calls).toEqual([["EmptyAlpha", null], ["EmptyBeta", null]]);
    expect(broadcastDepartmentMeta).toHaveBeenCalledTimes(1);
  });

  it("is an idempotent no-op when no requested departments are empty", async () => {
    const { store, renamed, broadcastDepartmentMeta, call } = harness();
    store.createBot({ name: "Scout", section: "Delivery" });

    const { status, payload } = await call("DELETE", "/api/sidebar-sections/empty", { sections: ["Delivery"] });
    expect(status).toBe(200);
    expect(payload).toEqual({
      removed: [],
      skipped: [{ section: "Delivery", reason: "has-bots" }],
      sections: ["Delivery"],
    });
    expect(renamed).not.toHaveBeenCalled();
    expect(broadcastDepartmentMeta).not.toHaveBeenCalled();
  });

  it("requires a non-empty sections list and scopes deletion strictly to those names", async () => {
    const { store, renamed, broadcastDepartmentMeta, call } = harness();
    store.setBotsSection([], "PreviewedEmpty");
    store.setBotsSection([], "CreatedLater");

    for (const invalid of [undefined, {}, { sections: [] }, { sections: [""] }]) {
      const bad = await call("DELETE", "/api/sidebar-sections/empty", invalid);
      expect(bad.status).toBe(400);
    }
    expect(store.sections).toEqual(["PreviewedEmpty", "CreatedLater"]);

    const { status, payload } = await call("DELETE", "/api/sidebar-sections/empty", { sections: ["PreviewedEmpty"] });
    expect(status).toBe(200);
    expect(payload).toEqual({
      removed: ["PreviewedEmpty"],
      skipped: [],
      sections: ["CreatedLater"],
    });
    expect(store.sections).toEqual(["CreatedLater"]);
    expect(renamed.mock.calls).toEqual([["PreviewedEmpty", null]]);
    expect(broadcastDepartmentMeta).toHaveBeenCalledTimes(1);
  });

  it("fails closed with 503 before removing anything when the team computer registry is corrupted", async () => {
    const { store, renamed } = harness();
    store.setBotsSection([], "EmptyAlpha");
    writeFileSync(join(DATA_DIR, "team-computers.json"), "{not-json", "utf8");
    const brokenComputers = new TeamComputers(join(DATA_DIR, "team-computers.json"), randomUUID());
    const handler = createSidebarSectionRoutes({
      store,
      teamComputers: brokenComputers,
      maxBots: 100,
      assertTeamComputerChangeIdle: () => {},
      wireBot: (bot) => bot as never,
      visibleFor: () => ({ sections: (list) => [...list], everything: true, member: false }),
      renamed,
      mayManage: () => true,
      mayEditBot: () => true,
    });
    await expect(handler({
      req: {} as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL("http://127.0.0.1/api/sidebar-sections/empty"),
      path: "/api/sidebar-sections/empty",
      method: "DELETE",
      auth: adminAuth,
      json: () => {},
      readBody: async () => ({ sections: ["EmptyAlpha"] }),
    })).rejects.toMatchObject({ status: 503 });
    expect(store.sections).toEqual(["EmptyAlpha"]);
    expect(renamed).not.toHaveBeenCalled();
  });

  it.each(["bots.json", "groups.json"] as const)(
    "fails closed with 503 before removing anything when %s is unreadable",
    async (corruptFile) => {
      const seed = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
      seed.setBotsSection([], "EmptyAlpha");
      writeSectionContext("EmptyAlpha", "Keep me");
      closeThreadRows();
      writeFileSync(join(DATA_DIR, corruptFile), "{not-json", "utf8");

      const degraded = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
      expect(corruptFile === "bots.json" ? degraded.botsUnreadable : degraded.groupsUnreadable).toBe(true);
      const teamComputers = new TeamComputers(join(DATA_DIR, "team-computers.json"), randomUUID());
      const renamed = vi.fn();
      const broadcastDepartmentMeta = vi.fn();
      const handler = createSidebarSectionRoutes({
        store: degraded,
        teamComputers,
        maxBots: 100,
        assertTeamComputerChangeIdle: () => {},
        wireBot: (bot) => bot as never,
        visibleFor: () => ({ sections: (list) => [...list], everything: true, member: false }),
        renamed,
        broadcastDepartmentMeta,
        mayManage: () => true,
        mayEditBot: () => true,
      });

      let status = 0;
      let payload: unknown;
      await handler({
        req: {} as IncomingMessage,
        res: {} as ServerResponse,
        url: new URL("http://127.0.0.1/api/sidebar-sections/empty"),
        path: "/api/sidebar-sections/empty",
        method: "DELETE",
        auth: adminAuth,
        json: (_res, code, data) => { status = code; payload = data; },
        readBody: async () => ({ sections: ["EmptyAlpha"] }),
      });
      expect(status).toBe(503);
      expect(payload).toEqual({ error: "Bots or group chats could not be read; cannot safely remove empty departments" });
      expect(degraded.sections).toEqual(["EmptyAlpha"]);
      expect(readSectionContext("EmptyAlpha")?.text).toBe("Keep me");
      expect(renamed).not.toHaveBeenCalled();
      expect(broadcastDepartmentMeta).not.toHaveBeenCalled();
    },
  );

  it("reports thrown per-section errors in skipped while preserving earlier committed removals", async () => {
    const { store, renamed, broadcastDepartmentMeta, call } = harness();
    store.setBotsSection([], "EmptyAlpha");
    store.setBotsSection([], "EmptyBoom");
    store.setBotsSection([], "EmptyGamma");

    const original = store.changeEmptySection.bind(store);
    vi.spyOn(store, "changeEmptySection").mockImplementation((section, nextName) => {
      if (section === "EmptyBoom") throw new Error("disk full");
      return original(section, nextName);
    });

    const { status, payload } = await call("DELETE", "/api/sidebar-sections/empty", {
      sections: ["EmptyAlpha", "EmptyBoom", "EmptyGamma"],
    });
    expect(status).toBe(200);
    expect(payload).toEqual({
      removed: ["EmptyAlpha", "EmptyGamma"],
      skipped: [{ section: "EmptyBoom", reason: "error", error: "disk full" }],
      sections: ["EmptyBoom"],
    });
    expect(renamed.mock.calls).toEqual([["EmptyAlpha", null], ["EmptyGamma", null]]);
    expect(broadcastDepartmentMeta).toHaveBeenCalledTimes(1);
  });
});

describe("a Lead's department, when only admins may share a bot with everyone in one", () => {
  const LEAD = { kind: "session", scopes: ["client"] } as unknown as RequestAuth;

  it("takes no new bot in, lets one there be sent again and lets one out", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const scout = store.createBot({ name: "Scout", section: "Sales" }), notes = store.createBot({ name: "Notes" });
    const refused = { error: "Only admins of Acme can share a bot with everyone in Sales. Ask Ada to share it.", code: "team_rule" as const, rule: "shareWithEveryone" as const };
    let held = true;
    const asked: string[] = [];
    const routes = createSidebarSectionRoutes({
      store, maxBots: 100, assertTeamComputerChangeIdle: () => {}, wireBot: (bot: unknown) => bot, visibleFor: () => ({ everything: true, member: undefined, sections: (all: unknown) => all }),
      mayManage: () => true, mayEditBot: () => true, openRefusal: (_auth: RequestAuth, department: string) => { asked.push(department); return held ? refused : null; },
    } as unknown as SidebarSectionRouteDeps);
    const put = (addBotIds: string[], removeBotIds: string[] = []) => callRoute(routes, { method: "PUT", path: "/api/sidebar-sections/bots?section=Sales", auth: LEAD, body: { addBotIds, removeBotIds } });
    expect(await put([notes.id])).toEqual({ status: 403, body: refused });
    expect(asked).toEqual(["Sales"]);
    expect(store.bot(notes.id)?.section).toBeUndefined();
    expect((await put([scout.id])).status).toBe(200);
    expect((await put([], [scout.id])).status).toBe(200);
    held = false;
    expect((await put([notes.id])).status).toBe(200);
    expect(store.bot(notes.id)?.section).toBe("Sales");
  });
});
