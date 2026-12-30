import { z } from "zod";

import { changedPeople } from "../../shared/department-people.ts";
import { DEPARTMENT_REACHES, departmentSectionKey, normalizeDepartmentPeople, type DepartmentCoordination, type DepartmentMetaSnapshot, type DepartmentReach } from "../../shared/departments.ts";
import type { WireBot } from "../../shared/wire.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { MAX_MCP_SERVERS_TOTAL } from "../mcp-registry.ts";
import { MAUS_COLOR_NAMES } from "../../shared/wire.ts";
import { readDepartmentCoordination, readDepartmentMembers, readDepartmentMeta, readSectionContext, writeDepartmentColor, writeDepartmentCoordination, writeDepartmentDefaults, writeDepartmentMembers } from "../section-context.ts";
import type { BotRecord, Store } from "../store.ts";
import type { TeamComputers } from "../team-computers.ts";
import type { RuleRefusal } from "../team-rules.ts";
import { USER_ERROR, userError, type UserErrorKey } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const STORE_REFUSALS: readonly UserErrorKey[] = ["serverError.department.notFound", "serverError.department.nameRule",
  "serverError.department.duplicate", "serverError.department.renameBusy", "serverError.department.emptyFirst", "serverError.department.deleteBusy", "serverError.department.generalChief"];

const ORDER_INVALID = "sections must be a non-empty array of distinct department names";

const deleteEmptySectionsBodySchema = z.object({
  sections: z.array(z.string().trim().min(1).max(60)).min(1).max(200),
}).strict();

const personSchema = z.object({
  id: z.string().min(1).max(200).optional(),
  name: z.string().min(1).max(120),
  email: z.string().max(200).optional(),
  role: z.string().max(80).optional(),
  lead: z.boolean().optional(),
}).strict();

const membersBodySchema = z.object({
  people: z.array(personSchema).max(200),
  // Sent by an app from before the list itself gave access; accepted and ignored.
  syncBotAccess: z.boolean().optional(),
  accessLevel: z.enum(["view", "chat", "edit"]).optional(),
}).strict();

const personKeySchema = z.string().min(1).max(200);
const memberChangeSchema = z.union([
  z.object({ add: personSchema.required({ id: true }) }).strict(),
  z.object({ change: personKeySchema, role: z.string().max(80).optional(), lead: z.boolean().optional() }).strict(),
  z.object({ remove: personKeySchema }).strict(),
]);

const coordinationBodySchema = z.object({
  reach: z.enum(DEPARTMENT_REACHES as [DepartmentReach, ...DepartmentReach[]]).optional(),
  coordinator: z.boolean().optional(),
  enabled: z.boolean(),
  mode: z.enum(["all", "chiefs"]).optional(),
  links: z.array(z.tuple([z.string().min(1), z.string().min(1)])).optional(),
}).strict();

const defaultsBodySchema = z.object({
  modelSelection: z.object({
    instanceId: z.string().min(1).max(120),
    model: z.string().min(1).max(120),
    effort: z.enum(["low", "medium", "high", "max", "xhigh"]).optional(),
  }).strict().nullable().optional(),
  approvalMode: z.enum(["ask", "auto"]).nullable().optional(),
  mcpServers: z.array(z.string().min(1).max(80)).max(MAX_MCP_SERVERS_TOTAL).nullable().optional(),
  soul: z.string().max(12_000).nullable().optional(),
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
  /** A department was renamed (`to`) or deleted (null): what is kept about it by name follows. */
  renamed?(from: string, to: string | null): void;
  /** Broadcasts updated department people & coordination metadata to live sessions. */
  broadcastDepartmentMeta?(): void;
  /** Whether this session may change the department's people: the owner, an admin, or a Lead of that department
   * (department-access.ts). The route is client-scoped, so this is its gate. */
  mayManage(auth: RequestAuth, section: string): boolean;
  /** Whether this session may change the bot's setup: the owner and admins every bot, anyone else by its level. */
  mayEditBot(auth: RequestAuth, botId: string): boolean;
  /** Why the team's rules let this person open no bot to a whole department, or null. */
  openRefusal?(auth: RequestAuth, department: string): RuleRefusal | null;
  /** Read right before a department's people list is written; what it returns, called right after, tells everyone who sees
   * its bots now (department-access.ts) and ends the streams of whoever that changed something for. */
  peopleChange?(section: string): () => void;
  /** Keeps existing default groups synced after department changes; one is made only when somebody opens it. */
  syncDefaultGroups?(section?: string): void;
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
    // Sent by an app from before the group row was always there; accepted and ignored.
    createDefaultGroup: z.boolean().optional(),
  }).strict();

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path === "/api/sidebar-sections" && method === "GET") {
      return json(res, 200, { sections: store.sections });
    }
    if (path === "/api/sidebar-sections/meta" && method === "GET") {
      return json(res, 200, departmentMetaFor(deps, auth));
    }
    // PATCH makes one change to the people, as the app's dialog does. PUT sets the list whole, as older apps do.
    if (path === "/api/sidebar-sections/members" && (method === "PUT" || method === "PATCH")) {
      const section = departmentSectionKey(url.searchParams.get("section"));
      if (!section) return json(res, 400, { error: "Choose a named department" });
      // Someone who may not manage the department gets what a missing one answers, so the route cannot probe names.
      if (!store.sections.includes(section) || !deps.mayManage(auth, section)) return json(res, 404, userError("serverError.department.notFound"));
      const body = await readBody(req);
      const change = method === "PATCH" ? memberChangeSchema.safeParse(body) : null;
      const parsed = membersBodySchema.safeParse(change ? { people: change.success ? changedPeople(readDepartmentMembers(section), change.data) : null } : body);
      if (!parsed.success) return json(res, 400, { error: change ? "Provide one person to add, change or remove" : "people must be a list of department members" });
      const changed = deps.peopleChange?.(section);
      const people = writeDepartmentMembers(section, parsed.data.people);
      changed?.();
      deps.broadcastDepartmentMeta?.();
      return json(res, 200, { section, people, departmentMeta: departmentMetaFor(deps, auth) });
    }
    if (path === "/api/sidebar-sections/defaults" && method === "PUT") {
      const section = departmentSectionKey(url.searchParams.get("section"));
      if (!section) return json(res, 400, { error: "Choose a named department" });
      if (!store.sections.includes(section) || !deps.mayManage(auth, section)) return json(res, 404, userError("serverError.department.notFound"));
      const parsed = defaultsBodySchema.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "invalid department defaults" });
      const raw = parsed.data;
      const defaults = writeDepartmentDefaults(section, {
        ...(raw.modelSelection ? { modelSelection: raw.modelSelection } : {}),
        ...(raw.approvalMode ? { approvalMode: raw.approvalMode } : {}),
        ...(raw.mcpServers ? { mcpServers: raw.mcpServers } : {}),
        ...(raw.soul ? { soul: raw.soul } : {}),
      });
      deps.broadcastDepartmentMeta?.();
      return json(res, 200, { section, defaults, departmentMeta: departmentMetaFor(deps, auth) });
    }
    // A department's colour, a bot palette name or null for none. Admin-scoped, like renaming it.
    if (path === "/api/sidebar-sections/color" && method === "PUT") {
      const section = departmentSectionKey(url.searchParams.get("section"));
      if (!section || !store.sections.includes(section)) return json(res, 404, userError("serverError.department.notFound"));
      const parsed = z.object({ color: z.enum(MAUS_COLOR_NAMES).nullable() }).strict().safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "color must be a palette colour name or null" });
      const color = writeDepartmentColor(section, parsed.data.color);
      deps.broadcastDepartmentMeta?.();
      return json(res, 200, { section, color, departmentMeta: departmentMetaFor(deps, auth) });
    }
    if (path === "/api/sidebar-sections/coordination" && method === "PUT") {
      const parsed = coordinationBodySchema.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "coordination must specify enabled, optional mode, and optional links" });
      const { reach, coordinator } = readDepartmentCoordination();
      const coordination = writeDepartmentCoordination({ reach, coordinator, ...parsed.data });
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
    if (path === "/api/sidebar-sections/empty" && method === "DELETE") {
      const parsed = deleteEmptySectionsBodySchema.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "sections must be a non-empty list of department names" });
      if (store.botsUnreadable || store.groupsUnreadable) {
        return json(res, 503, { error: "Bots or group chats could not be read; cannot safely remove empty departments" });
      }
      const targetSet = new Set(parsed.data.sections);
      const computerSections = new Set(teamComputers.list().flatMap((entry) => entry.section ? [entry.section] : []));
      const removed: string[] = [];
      const skipped: Array<{ section: string; reason: "has-bots" | "has-archived-bots" | "has-rooms" | "has-people" | "has-instructions" | "has-computer" | "error"; error?: string }> = [];
      try {
        for (const section of store.sections.slice()) {
          if (!targetSet.has(section)) continue;
          if (computerSections.has(section)) {
            skipped.push({ section, reason: "has-computer" });
            continue;
          }
          const members = store.bots.filter((bot) => departmentSectionKey(bot.section) === section);
          if (members.some((bot) => !bot.hidden)) {
            skipped.push({ section, reason: "has-bots" });
            continue;
          }
          if (members.length > 0) {
            skipped.push({ section, reason: "has-archived-bots" });
            continue;
          }
          if (store.groups.some((group) => departmentSectionKey(group.section) === section)) {
            skipped.push({ section, reason: "has-rooms" });
            continue;
          }
          if (readDepartmentMembers(section).length > 0) {
            skipped.push({ section, reason: "has-people" });
            continue;
          }
          if (readSectionContext(section)?.text.trim()) {
            skipped.push({ section, reason: "has-instructions" });
            continue;
          }
          let error: string | undefined;
          try {
            error = store.changeEmptySection(section, null);
          } catch (cause) {
            error = cause instanceof Error ? cause.message : String(cause);
          }
          if (error) {
            skipped.push({ section, reason: "error", error });
            continue;
          }
          removed.push(section);
          try {
            deps.renamed?.(section, null);
          } catch (cause) {
            console.warn("[departments] could not tidy up after removing a department", cause);
          }
        }
      } finally {
        if (removed.length > 0) deps.broadcastDepartmentMeta?.();
      }
      return json(res, 200, { removed, skipped, sections: store.sections });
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
    // A department's bots. `/api/sidebar-sections` is admin-scoped; `/bots` is the same change for a Lead, who is a
    // client session: their own department only, and only bots they can edit, in or out.
    const leadMove = path === "/api/sidebar-sections/bots";
    if (method === "PUT" && (path === "/api/sidebar-sections" || leadMove)) {
      const section = url.searchParams.get("section")?.trim();
      if (!section || !store.sections.includes(section) || (leadMove && !deps.mayManage(auth, section))) return json(res, 404, userError("serverError.department.notFound"));
      const ids = z.array(z.string().regex(/^[\w-]+$/)).max(MAX_WORKSPACE_BOTS);
      const parsed = z.object({ addBotIds: ids, removeBotIds: ids }).strict().safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Provide addBotIds and removeBotIds" });
      if (leadMove && [...parsed.data.addBotIds, ...parsed.data.removeBotIds].some((id) => !deps.mayEditBot(auth, id))) {
        return json(res, 403, { error: "Only people who can edit a bot can move it into or out of this department." });
      }
      const refused = leadMove && parsed.data.addBotIds.some((id) => store.bot(id)?.section?.trim() !== section) ? deps.openRefusal?.(auth, section) : null;
      if (refused) return json(res, 403, refused);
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
      deps.syncDefaultGroups?.(section);
      const visible = deps.visibleFor(auth);
      return json(res, 200, { sections: visible.everything || !visible.member ? store.sections : visible.sections(store.sections), bots: result.bots.map((bot) => wireBot(bot)) });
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
        const changed = deps.peopleChange?.(name);
        writeDepartmentMembers(name, normalizeDepartmentPeople(parsed.data.people));
        changed?.();
        deps.broadcastDepartmentMeta?.();
      }
      if (name) deps.syncDefaultGroups?.(name);
      return json(res, 200, { section: name, sections: store.sections, bots: result.bots.map((bot) => wireBot(bot)) });
    }
    return PASS;
  };
}
