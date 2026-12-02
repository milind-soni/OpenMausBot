import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BotAccess } from "../shared/bot-access.ts";
import { isDepartmentLead, leadDepartmentsFor } from "../shared/departments.ts";
import { applyDepartmentAccessToBot, canManageDepartment, isSessionDepartmentLead, reconcileDepartmentBotAccess } from "./department-access.ts";
import { SECTION_CONTEXTS_FILE, writeDepartmentMembers } from "./section-context.ts";
import { createSidebarSectionRoutes } from "./routes/sidebar-sections.ts";
import { requiredScope, type RequestAuth } from "./request-auth.ts";
import type { BotRecord } from "./store.ts";

beforeEach(() => {
  rmSync(SECTION_CONTEXTS_FILE, { force: true });
});

afterEach(() => {
  rmSync(SECTION_CONTEXTS_FILE, { force: true });
});

function fakeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: overrides.id ?? "bot-1",
    name: overrides.name ?? "Bot 1",
    section: overrides.section,
    hidden: overrides.hidden,
    defaultBot: overrides.defaultBot,
    reportsTo: overrides.reportsTo,
    createdBy: overrides.createdBy,
    access: overrides.access ?? { everyone: "none", people: {} },
  } as BotRecord;
}

function memberSession(email: string, role: "owner" | "admin" | "member" = "member"): RequestAuth {
  return {
    kind: "session",
    scopes: role === "admin" || role === "owner" ? ["admin", "client"] : ["client"],
    session: {
      id: `sess-${email}`,
      personId: `p_${email.replace(/[^a-z0-9]/gi, "")}`,
      email,
      name: email.split("@")[0],
      role,
      membershipAuthority: "team",
    },
  } as unknown as RequestAuth;
}

describe("department lead helpers", () => {
  it("detects department leads case-insensitively and ignores General", () => {
    const members = {
      Engineering: [
        { id: "alice@acme.com", name: "Alice", email: "Alice@Acme.com", lead: true },
        { id: "bob@acme.com", name: "Bob", email: "bob@acme.com", lead: false },
      ],
      Design: [
        { id: "cara@acme.com", name: "Cara", email: "cara@acme.com", lead: true },
      ],
    };
    expect(isDepartmentLead(members, "Engineering", "alice@acme.com")).toBe(true);
    expect(isDepartmentLead(members, "Engineering", "bob@acme.com")).toBe(false);
    expect(isDepartmentLead(members, "Design", "alice@acme.com")).toBe(false);
    expect(isDepartmentLead(members, "", "alice@acme.com")).toBe(false);
    expect(leadDepartmentsFor(members, "ALICE@ACME.COM")).toEqual(["Engineering"]);
  });
});

describe("reconcileDepartmentBotAccess & applyDepartmentAccessToBot", () => {
  it("grants members chat, grants leads edit, demotes former leads, revokes removed people, and preserves owners", () => {
    const bots = [
      fakeBot({
        id: "eng-restricted",
        section: "Engineering",
        createdBy: "owner@acme.com",
        access: { everyone: "none", people: { "owner@acme.com": "edit", "old@acme.com": "chat", "formerlead@acme.com": "edit" } },
      }),
      fakeBot({
        id: "eng-open",
        section: "Engineering",
        access: { everyone: "chat", people: { "formerlead@acme.com": "edit" } },
      }),
      fakeBot({
        id: "design-bot",
        section: "Design",
        access: { everyone: "none", people: {} },
      }),
      fakeBot({
        id: "personal-bot",
        section: "Engineering",
        defaultBot: { person: "owner@acme.com" } as BotRecord["defaultBot"],
        access: { everyone: "none", people: {} },
      }),
    ];

    const grants = new Map<string, BotAccess>();
    const previousPeople = [
      { id: "owner@acme.com", name: "Owner", email: "owner@acme.com" },
      { id: "old@acme.com", name: "Old", email: "old@acme.com" },
      { id: "formerlead@acme.com", name: "Former Lead", email: "formerlead@acme.com", lead: true },
    ];
    const nextPeople = [
      { id: "lead@acme.com", name: "Lead", email: "lead@acme.com", lead: true },
      { id: "dev@acme.com", name: "Dev", email: "dev@acme.com" },
      { id: "formerlead@acme.com", name: "Former Lead", email: "formerlead@acme.com", lead: false },
      { id: "external@other.com", name: "External", email: "external@other.com" },
    ];
    const teamEmails = new Set(["owner@acme.com", "old@acme.com", "formerlead@acme.com", "lead@acme.com", "dev@acme.com"]);

    const updated = reconcileDepartmentBotAccess(bots, "Engineering", nextPeople, {
      previousPeople,
      memberLevel: "chat",
      isTeamMember: (email) => teamEmails.has(email),
      grant: (bot, next) => {
        bot.access = next;
        grants.set(bot.id, next);
      },
    });

    expect(updated).toBe(2);
    expect(grants.has("design-bot")).toBe(false);
    expect(grants.has("personal-bot")).toBe(false);

    // Restricted bot: owner kept even though removed from dept; old removed; former lead downgraded to chat; new lead gets edit; new dev gets chat; external ignored
    expect(grants.get("eng-restricted")).toEqual({
      everyone: "none",
      people: {
        "owner@acme.com": "edit",
        "lead@acme.com": "edit",
        "dev@acme.com": "chat",
        "formerlead@acme.com": "chat",
      },
    });

    // Open bot: lead gets edit; former lead's explicit edit grant removed (falls back to everyone: chat)
    expect(grants.get("eng-open")).toEqual({
      everyone: "chat",
      people: {
        "lead@acme.com": "edit",
      },
    });
  });

  it("applies department roster automatically to a newly created or moved bot", () => {
    writeDepartmentMembers("Engineering", [
      { id: "lead@acme.com", name: "Lead", email: "lead@acme.com", lead: true },
      { id: "dev@acme.com", name: "Dev", email: "dev@acme.com" },
    ]);

    const bot = fakeBot({
      id: "new-eng-bot",
      section: "Engineering",
      access: { everyone: "none", people: {} },
    });
    let written: BotAccess | null = null;
    const changed = applyDepartmentAccessToBot(bot, "Engineering", {
      grant: (_target, next) => { written = next; },
    });

    expect(changed).toBe(true);
    expect(written).toEqual({
      everyone: "none",
      people: {
        "lead@acme.com": "edit",
        "dev@acme.com": "chat",
      },
    });
  });
});

describe("department lead authorization & routes", () => {
  it("allows client scope on lead-capable department routes while keeping /api/section-context and PUT /api/sidebar-sections admin-only", () => {
    expect(requiredScope("PUT", "/api/sidebar-sections/members")).toBe("client");
    expect(requiredScope("GET", "/api/sidebar-sections/brief")).toBe("client");
    expect(requiredScope("PUT", "/api/sidebar-sections/brief")).toBe("client");
    expect(requiredScope("PUT", "/api/sidebar-sections/bots")).toBe("client");
    expect(requiredScope("PUT", "/api/sidebar-sections")).toBe("admin");
    expect(requiredScope("PUT", "/api/section-context")).toBe("admin");
    expect(requiredScope("DELETE", "/api/sidebar-sections")).toBe("admin");
  });

  it("lets a department lead manage only their own department's people, brief, and editable bots", async () => {
    writeDepartmentMembers("Engineering", [
      { id: "lead@acme.com", name: "Lead", email: "lead@acme.com", lead: true },
      { id: "dev@acme.com", name: "Dev", email: "dev@acme.com" },
    ]);
    writeDepartmentMembers("Design", [
      { id: "designer@acme.com", name: "Designer", email: "designer@acme.com", lead: true },
    ]);

    const lead = memberSession("lead@acme.com", "member");
    const dev = memberSession("dev@acme.com", "member");
    const admin = memberSession("boss@acme.com", "admin");

    expect(isSessionDepartmentLead(lead, "Engineering")).toBe(true);
    expect(isSessionDepartmentLead(lead, "Design")).toBe(false);
    expect(canManageDepartment(lead, "Engineering")).toBe(true);
    expect(canManageDepartment(lead, "Design")).toBe(false);
    expect(canManageDepartment(dev, "Engineering")).toBe(false);
    expect(canManageDepartment(admin, "Design")).toBe(true);

    const engBot = fakeBot({ id: "eng-1", section: "Engineering" });
    const designBot = fakeBot({ id: "des-1", section: "Design" });
    const syncSpy = vi.fn();
    const handler = createSidebarSectionRoutes({
      store: {
        sections: ["Engineering", "Design"],
        bots: [engBot, designBot],
        bot: (id: string) => [engBot, designBot].find((b) => b.id === id),
        updateTeamMembers: (_section: string, _add: string[], _remove: string[]) => ({ ok: true as const, bots: [engBot] }),
      } as never,
      teamComputers: { forSection: () => null } as never,
      maxBots: 100,
      assertTeamComputerChangeIdle: () => {},
      wireBot: (b) => b as never,
      visibleFor: (auth) => ({
        everything: auth.kind === "session" && auth.scopes.includes("admin"),
        member: auth.kind === "session" && Boolean(auth.session.email),
        sections: (all: readonly string[]) => auth.kind === "session" && auth.scopes.includes("admin") ? [...all] : all.filter((s) => s === "Engineering"),
      }),
      canEditBot: (_auth, botId) => botId === "eng-1",
      syncDepartmentBotAccess: syncSpy,
    });

    const call = async (method: string, rawPath: string, auth: RequestAuth, body?: unknown) => {
      const url = new URL(`http://127.0.0.1${rawPath}`);
      let status = 0;
      let payload: unknown = null;
      await handler({
        req: {} as never,
        res: {} as never,
        url,
        path: url.pathname,
        method,
        auth,
        json: (_res: unknown, code: number, data: unknown) => { status = code; payload = data; },
        readBody: async () => body,
      } as never);
      return { status, payload: payload as Record<string, unknown> };
    };

    // Regular member blocked on Engineering
    expect((await call("PUT", "/api/sidebar-sections/members?section=Engineering", dev, { people: [] })).status).toBe(403);
    expect((await call("PUT", "/api/sidebar-sections/brief?section=Engineering", dev, { text: "Nope" })).status).toBe(403);
    expect((await call("PUT", "/api/sidebar-sections/bots?section=Engineering", dev, { addBotIds: ["eng-1"], removeBotIds: [] })).status).toBe(403);

    // Lead blocked on Design (another department)
    expect((await call("PUT", "/api/sidebar-sections/members?section=Design", lead, { people: [] })).status).toBe(403);
    expect((await call("PUT", "/api/sidebar-sections/brief?section=Design", lead, { text: "Nope" })).status).toBe(403);
    expect((await call("PUT", "/api/sidebar-sections/bots?section=Design", lead, { addBotIds: ["eng-1"], removeBotIds: [] })).status).toBe(403);

    // Lead allowed on Engineering members — and response hides Design!
    const memRes = await call("PUT", "/api/sidebar-sections/members?section=Engineering", lead, {
      people: [
        { id: "lead@acme.com", name: "Lead", email: "lead@acme.com", lead: true },
        { id: "newdev@acme.com", name: "New Dev", email: "newdev@acme.com" },
      ],
    });
    expect(memRes.status).toBe(200);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    const meta = memRes.payload.departmentMeta as { members: Record<string, unknown> };
    expect(Object.keys(meta.members)).toEqual(["Engineering"]);

    // Lead allowed to edit & read Engineering brief
    const putBrief = await call("PUT", "/api/sidebar-sections/brief?section=Engineering", lead, { text: "Ship small PRs." });
    expect(putBrief.status).toBe(200);
    expect(putBrief.payload.text).toBe("Ship small PRs.");
    const getBrief = await call("GET", "/api/sidebar-sections/brief?section=Engineering", dev);
    expect(getBrief.status).toBe(200);
    expect(getBrief.payload.text).toBe("Ship small PRs.");

    // Lead blocked from moving a bot they cannot edit, allowed for a bot they can edit
    expect((await call("PUT", "/api/sidebar-sections/bots?section=Engineering", lead, { addBotIds: ["des-1"], removeBotIds: [] })).status).toBe(403);
    const moveOk = await call("PUT", "/api/sidebar-sections/bots?section=Engineering", lead, { addBotIds: ["eng-1"], removeBotIds: [] });
    expect(moveOk.status).toBe(200);
    expect(moveOk.payload.sections).toEqual(["Engineering"]);
  });
});
