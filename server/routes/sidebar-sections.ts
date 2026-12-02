import { z } from "zod";

import type { GrantedLevel } from "../../shared/bot-access.ts";
import { departmentSectionKey, normalizeDepartmentPeople, type DepartmentCoordination, type DepartmentMetaSnapshot, type DepartmentPerson } from "../../shared/departments.ts";
import type { WireBot } from "../../shared/wire.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { canManageDepartment } from "../department-access.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import {
  SECTION_CONTEXT_MAX_BYTES,
  readDepartmentMembers,
  readDepartmentMeta,
  readSectionContext,
  sectionContextLabel,
  writeDepartmentCoordination,
  writeDepartmentMembers,
  writeSectionContext,
} from "../section-context.ts";
import type { BotRecord, Store } from "../store.ts";
import type { TeamComputers } from "../team-computers.ts";
import { USER_ERROR, userError, type UserErrorKey } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const STORE_REFUSALS: readonly UserErrorKey[] = ["serverError.department.notFound", "serverError.department.nameRule",
  "serverError.department.duplicate", "serverError.department.renameBusy", "serverError.department.emptyFirst", "serverError.department.deleteBusy", "serverError.department.generalChief"];

const ORDER_INVALID = "sections must be a non-empty array of distinct department names";

const personSchema = z.object({
  id: z.string().min(1).max(200).optional(),
  name: z.string().min(1).max(120),
  email: z.string().max(200).optional(),
  role: z.string().max(80).optional(),
  lead: z.boolean().optional(),
}).strict();

const membersBodySchema = z.object({
  people: z.array(personSchema).max(200),
  syncBotAccess: z.boolean().optional(),
  accessLevel: z.enum(["view", "chat", "edit"]).optional(),
}).strict();

const coordinationBodySchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(["all", "chiefs"]).optional(),
  links: z.array(z.tuple([z.string().min(1), z.string().min(1)])).optional(),
}).strict();

export function storeRefusal(error: string): { error: string; errorKey?: UserErrorKey } {
  const key = STORE_REFUSALS.find((candidate) => USER_ERROR[candidate] === error);
  return key ? userError(key) : { error };
}

export interface SidebarSectionRouteDeps {
  store: Store;
  teamComputers: TeamComputers;
  maxBots: number;
  assertTeamComputerChangeIdle(before: BotRecord, after: BotRecord): void;
  wireBot(bot: BotRecord): WireBot;
  /** The same filter the live department list (the `sections` frame) applies to this caller. */
  visibleFor(auth: RequestAuth): Pick<VisibleSet, "sections" | "everything" | "member">;
  /** Whether a non-admin caller may edit the named bot (used when a department lead moves bots). */
  canEditBot?(auth: RequestAuth, botId: string): boolean;
  /** A department was renamed (`to`) or deleted (null): what is kept about it by name follows. */
  renamed?(from: string, to: string | null): void;
  /** Broadcasts updated department people & coordination metadata to live sessions. */
  broadcastDepartmentMeta?(): void;
  /** Reconciles Team Cloud bot access when department people or bots change (grants members/leads, revokes removed). */
  syncDepartmentBotAccess?(section: string, people: DepartmentPerson[], level: GrantedLevel, previousPeople?: DepartmentPerson[]): void;
  /** Keeps existing default groups synced after department changes, or creates one when requested. */
  syncDefaultGroups?(section?: string, createIfMissing?: boolean): void;
  /** Optional hook notified when inter-department coordination policy changes. */
  coordinationChanged?(coordination: DepartmentCoordination): void;
}

const departmentMetaFor = (deps: SidebarSectionRouteDeps, auth: RequestAuth): DepartmentMetaSnapshot => {
  const visible = deps.visibleFor(auth);
  return visible.everything || !visible.member
    ? readDepartmentMeta()
    : readDepartmentMeta(visible.sections(deps.store.sections));
};

export function createSidebarSectionRoutes(deps: SidebarSectionRouteDeps): RouteHandler {
  const { store, teamComputers, assertTeamComputerChangeIdle, wireBot } = deps;
  const MAX_WORKSPACE_BOTS = deps.maxBots;
  const createSidebarSectionSchema = z.object({
    name: z.string(),
    botIds: z.array(z.string().regex(/^[\w-]+$/)).max(MAX_WORKSPACE_BOTS).default([]),
    people: z.array(personSchema).max(200).optional(),
    createDefaultGroup: z.boolean().optional(),
  }).strict();

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path === "/api/sidebar-sections" && method === "GET") {
      return json(res, 200, { sections: store.sections });
    }
    if (path === "/api/sidebar-sections/meta" && method === "GET") {
      return json(res, 200, departmentMetaFor(deps, auth));
    }
    if (path === "/api/sidebar-sections/members" && method === "PUT") {
      const section = departmentSectionKey(url.searchParams.get("section"));
      if (!section) return json(res, 400, { error: "Choose a named department" });
      if (!canManageDepartment(auth, section)) {
        return json(res, 403, { error: "Only an admin or a lead of this department can manage its people." });
      }
      if (!store.sections.includes(section)) return json(res, 404, userError("serverError.department.notFound"));
      const parsed = membersBodySchema.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "people must be a list of department members" });
      const previousPeople = readDepartmentMembers(section);
      const people = writeDepartmentMembers(section, parsed.data.people);
      if (parsed.data.syncBotAccess !== false) {
        deps.syncDepartmentBotAccess?.(section, people, parsed.data.accessLevel ?? "chat", previousPeople);
      }
      deps.broadcastDepartmentMeta?.();
      deps.syncDefaultGroups?.(section);
      return json(res, 200, { section, people, departmentMeta: departmentMetaFor(deps, auth) });
    }
    if (path === "/api/sidebar-sections/brief" && (method === "GET" || method === "PUT")) {
      const section = departmentSectionKey(url.searchParams.get("section"));
      if (!section) return json(res, 400, { error: "Choose a named department" });
      if (!store.sections.includes(section)) return json(res, 404, userError("serverError.department.notFound"));
      const allowed = method === "PUT"
        ? canManageDepartment(auth, section)
        : canManageDepartment(auth, section) || deps.visibleFor(auth).sections(store.sections).includes(section);
      if (!allowed) {
        return json(res, 403, { error: "Only an admin or a lead of this department can edit its instructions." });
      }
      if (method === "GET") {
        const context = readSectionContext(section);
        return json(res, 200, {
          section,
          label: sectionContextLabel(section),
          text: context?.text ?? "",
          updatedAt: context?.updatedAt ?? null,
          maxBytes: SECTION_CONTEXT_MAX_BYTES,
        });
      }
      const parsed = z.object({ text: z.string() }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "text must be a string" });
      if (Buffer.byteLength(parsed.data.text, "utf8") > SECTION_CONTEXT_MAX_BYTES) {
        return json(res, 400, { error: `section context is capped at ${SECTION_CONTEXT_MAX_BYTES / 1000}KB` });
      }
      const context = writeSectionContext(section, parsed.data.text);
      return json(res, 200, {
        ok: true,
        section,
        label: sectionContextLabel(section),
        text: context?.text ?? "",
        updatedAt: context?.updatedAt ?? null,
        maxBytes: SECTION_CONTEXT_MAX_BYTES,
      });
    }
    if (path === "/api/sidebar-sections/coordination" && method === "PUT") {
      const parsed = coordinationBodySchema.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "coordination must specify enabled, optional mode, and optional links" });
      const coordination = writeDepartmentCoordination(parsed.data);
      deps.coordinationChanged?.(coordination);
      deps.broadcastDepartmentMeta?.();
      deps.syncDefaultGroups?.();
      return json(res, 200, { coordination, departmentMeta: readDepartmentMeta() });
    }
    // The department order is one list every client shows (the desktop sidebar, a phone). A reorder names only the
    // departments it moves; the rest keep their places. `first` is a device offering the order it showed before the
    // order was shared: it applies only while nobody has set one.
    if (path === "/api/sidebar-sections/order" && method === "PUT") {
      const parsed = z.object({ sections: z.array(z.string().min(1)).min(1), first: z.boolean().optional() }).strict().safeParse(await readBody(req));
      if (!parsed.success || new Set(parsed.data.sections).size !== parsed.data.sections.length) return json(res, 400, { error: ORDER_INVALID });
      // A hidden department gets the same answer as a missing one, so the list cannot probe the workspace.
      const visible = deps.visibleFor(auth);
      const shown = new Set(visible.sections(store.sections));
      const unknown = parsed.data.sections.find((name) => !shown.has(name));
      if (unknown !== undefined) return json(res, 400, { error: `unknown department: ${unknown}` });
      const sections = store.reorderSections(parsed.data.sections, parsed.data.first);
      if (!sections) return json(res, 400, { error: ORDER_INVALID });
      return json(res, 200, { sections: visible.sections(sections) });
    }
    if (path === "/api/sidebar-sections" && (method === "PATCH" || method === "DELETE")) {
      const section = url.searchParams.get("section")?.trim();
      if (!section) return json(res, 400, { error: "Choose a named department" });
      if (method === "DELETE" && teamComputers.forSection(section)) return json(res, 409, userError("serverError.department.unassignComputer"));
      let nextName: string | null = null;
      if (method === "PATCH") {
        const parsed = z.object({ name: z.string().trim().min(1).max(60) }).strict().safeParse(await readBody(req));
        if (!parsed.success) return json(res, 400, userError("serverError.department.nameLength"));
        nextName = parsed.data.name;
      }
      const error = nextName === null ? store.deleteSection(section) : store.renameSection(section, nextName, teamComputers);
      if (error) return json(res, error === "No such department" ? 404 : 409, storeRefusal(error));
      deps.renamed?.(section, nextName);
      deps.broadcastDepartmentMeta?.();
      if (nextName) deps.syncDefaultGroups?.(nextName);
      return json(res, 200, { sections: store.sections });
    }
    if (method === "PUT" && (path === "/api/sidebar-sections" || path === "/api/sidebar-sections/bots")) {
      const section = url.searchParams.get("section")?.trim();
      if (!section) return json(res, 404, userError("serverError.department.notFound"));
      if (!canManageDepartment(auth, section)) {
        return json(res, 403, { error: "Only an admin or a lead of this department can manage its bots." });
      }
      if (!store.sections.includes(section)) return json(res, 404, userError("serverError.department.notFound"));
      const ids = z.array(z.string().regex(/^[\w-]+$/)).max(MAX_WORKSPACE_BOTS);
      const parsed = z.object({ addBotIds: ids, removeBotIds: ids }).strict().safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Provide addBotIds and removeBotIds" });
      if (!ownerOrAdmin(auth) && deps.canEditBot) {
        for (const id of [...parsed.data.addBotIds, ...parsed.data.removeBotIds]) {
          if (!deps.canEditBot(auth, id)) {
            return json(res, 403, { error: "Only people who can edit a bot can move it into or out of this department." });
          }
        }
      }
      for (const [botIds, destination] of [[parsed.data.addBotIds, section], [parsed.data.removeBotIds, undefined]] as const) {
        for (const id of botIds) {
          const bot = store.bot(id);
          if (bot) assertTeamComputerChangeIdle(bot, { ...bot, section: destination });
        }
      }
      const result = store.updateTeamMembers(section, parsed.data.addBotIds, parsed.data.removeBotIds);
      if (!result.ok) return json(res, result.reason === "unavailable" ? 404 : 409, result.reason === "chief-conflict" ? userError("serverError.department.moveChiefConflict")
          : result.reason === "membership-changed" ? userError("serverError.department.membershipChanged")
          : { error: "One or more bots are unavailable" });
      if (parsed.data.addBotIds.length > 0) {
        const deptPeople = readDepartmentMembers(section);
        if (deptPeople.some((p) => p.email?.includes("@"))) {
          deps.syncDepartmentBotAccess?.(section, deptPeople, "chat");
        }
      }
      deps.syncDefaultGroups?.(section);
      const visible = deps.visibleFor(auth);
      const sections = visible.everything || !visible.member ? store.sections : visible.sections(store.sections);
      return json(res, 200, { sections, bots: result.bots.map(wireBot) });
    }
    if (method === "POST" && path === "/api/sidebar-sections") {
      const parsed = createSidebarSectionSchema.safeParse(await readBody(req));
      if (!parsed.success) {
        return json(res, 400, { error: "Provide a department name and up to 100 valid botIds" });
      }
      const name = parsed.data.name.trim();
      if (name.length > 60) {
        return json(res, 400, { error: "name must be at most 60 characters" });
      }
      const botIds = [...new Set(parsed.data.botIds)];
      if (!name && !botIds.length) return json(res, 400, { error: "Department name is required" });
      for (const botId of botIds) {
        const bot = store.bot(botId);
        if (bot) assertTeamComputerChangeIdle(bot, { ...bot, section: name || undefined });
      }
      const result = store.setBotsSection(botIds, name);
      if (!result.ok) {
        if (result.reason === "chief-conflict") {
          return json(res, 409, {
            ...userError("serverError.department.oneChief"),
          });
        }
        return json(res, 404, { error: "one or more bots are unavailable" });
      }
      if (name && parsed.data.people?.length) {
        const people = writeDepartmentMembers(name, normalizeDepartmentPeople(parsed.data.people));
        if (people.some((p) => p.email?.includes("@"))) {
          deps.syncDepartmentBotAccess?.(name, people, "chat");
        }
        deps.broadcastDepartmentMeta?.();
      }
      if (name) deps.syncDefaultGroups?.(name, Boolean(parsed.data.createDefaultGroup));
      return json(res, 200, { section: name, sections: store.sections, bots: result.bots.map(wireBot) });
    }
    return PASS;
  };
}
