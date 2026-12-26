import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { closeMessageDb } from "../message-db.ts";
import { Store } from "../store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { callRoute } from "./call-route.ts";
import { createSidebarSectionRoutes, storeRefusal, type SidebarSectionRouteDeps } from "./sidebar-sections.ts";

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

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
