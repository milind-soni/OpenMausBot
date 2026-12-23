import { departmentSectionKey } from "../../shared/departments.ts";
import type { RoomCreateResponse, RoomUpdateResponse, WireGroup } from "../../shared/wire.ts";
import { validateBotCwd } from "../bot-cwd.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { previewDepartmentDefaultGroup, previewTeamDefaultGroup } from "../default-groups.ts";
import type { RequestAuth } from "../request-auth.ts";
import { isRestrictedRole } from "../roles.ts";
import type { GroupDefaultResponder, GroupRecord, Store } from "../store.ts";
import type { ThreadStarters } from "../thread-starters.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface GroupRouteDeps {
  store: Pick<Store, "bot" | "group" | "messagesFor" | "newestMessageId" | "patchGroup" | "sections"> & Partial<Pick<Store, "bots" | "groups">>;
  cloudHome: boolean;
  /** A member may only put bots they can see in a room. */
  visibleFor(auth: RequestAuth): VisibleSet;
  actorKey(auth: RequestAuth & { kind: "session" }): string;
  threadStarters: Pick<ThreadStarters, "set">;
  createChannel(value: unknown, signedIn: boolean): GroupRecord;
  publicGroupState(record: GroupRecord): WireGroup;
  /** A room as this person has read it (a Team Cloud); the room itself anywhere else. */
  groupFor?(auth: RequestAuth, group: WireGroup): WireGroup;
  /** A Team Cloud: whether this person may open the department's own group (department-access.ts). */
  roomAudienceConflict?(ids: string[]): string | null;
  mayOpenDepartment?(auth: RequestAuth, section: string): boolean;
  ensureDefaultGroup?(target: { kind: "team" } | { kind: "department"; section: string }): { group: GroupRecord; created: boolean } | { error: string; status: number };
  createCrossDepartmentGroup?(input: { sections: string[]; botIds?: string[]; name?: string; bulletin?: string }): { group: GroupRecord } | { error: string; status: number };
}

/** A room's default responder from a request body; null when it is not one, or names a bot outside the room. */
export function checkedGroupResponder(value: unknown, memberIds: string[]): GroupDefaultResponder | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const responder = value as { kind?: unknown; botId?: unknown; fallbackBotId?: unknown };
  if (responder.kind === "everyone") return { kind: "everyone" };
  if (responder.kind === "mentions") return { kind: "mentions" };
  if (responder.kind === "auto") {
    if (responder.fallbackBotId === undefined || responder.fallbackBotId === null) return { kind: "auto" };
    return typeof responder.fallbackBotId === "string" && memberIds.includes(responder.fallbackBotId)
      ? { kind: "auto", fallbackBotId: responder.fallbackBotId }
      : null;
  }
  if (
    responder.kind === "member" &&
    typeof responder.botId === "string" &&
    memberIds.includes(responder.botId)
  ) {
    return { kind: "member", botId: responder.botId };
  }
  return null;
}

export function createGroupRoutes(deps: GroupRouteDeps): RouteHandler {
  const { store, actorKey, threadStarters, createChannel, publicGroupState } = deps;
  const CLOUD_HOME = deps.cloudHome;
  return async ({ req, res, path, method, auth, json, readBody }) => {
    let m: RegExpMatchArray | null = null;
    const visible = deps.visibleFor(auth);
    const own = (group: WireGroup) => deps.groupFor?.(auth, group) ?? group;
    if (method === "POST" && path === "/api/groups") {
      const body = await readBody(req);
      const hiddenMember = Array.isArray(body?.memberIds) ? body.memberIds.find((id: unknown) => typeof id === "string" && store.bot(id) && !visible.bot(id)) : undefined;
      if (hiddenMember) return json(res, 400, { error: `unknown channel member: ${String(hiddenMember)}` });
      const group = createChannel(body, auth.kind === "session" && Boolean(auth.session.email));
      // On a Cloud home whoever opens a room names it (cloudThreadRefusal).
      if (CLOUD_HOME && auth.kind === "session") threadStarters.set(group.threadId, actorKey(auth));
      return json(res, 201, { group: { ...own(publicGroupState(group)), messages: [] } } satisfies RoomCreateResponse);
    }
    if (method === "POST" && path === "/api/groups/default" && deps.ensureDefaultGroup) {
      const body = await readBody(req);
      const kind = body?.kind;
      if (kind !== "team" && kind !== "department") {
        return json(res, 400, { error: "kind must be team or department" });
      }
      const callerRole = auth.kind === "session" ? auth.session?.role : undefined;
      if (kind === "department") {
        const section = typeof body?.section === "string" ? body.section.trim() : "";
        if (!section) return json(res, 400, { error: "section is required for department default group" });
        if ((!visible.everything && !visible.sections(store.sections).includes(section)) || deps.mayOpenDepartment?.(auth, section) === false) {
          return json(res, 404, { error: "No such department" });
        }
        if (!visible.everything && store.bots && store.groups) {
          const plan = previewDepartmentDefaultGroup({ bots: store.bots, groups: store.groups, bot: (id) => store.bot(id) }, section, deps.roomAudienceConflict);
          if (plan.existing && typeof visible.group === "function" && !visible.group(plan.existing.id)) {
            return json(res, 404, { error: "No such department" });
          }
          if (typeof visible.bot === "function" && plan.memberIds.some((id) => !visible.bot(id))) {
            return json(res, 404, { error: "No such department" });
          }
          if (isRestrictedRole(callerRole) && plan.memberIds.length === 0) {
            return json(res, 404, { error: "No such department" });
          }
        }
        const result = deps.ensureDefaultGroup({ kind: "department", section });
        if ("error" in result) return json(res, result.status, { error: result.error });
        if (!visible.everything && typeof visible.group === "function" && !deps.visibleFor(auth).group(result.group.id)) {
          return json(res, 404, { error: "No such department" });
        }
        if (result.created && CLOUD_HOME && auth.kind === "session") threadStarters.set(result.group.threadId, actorKey(auth));
        return json(res, result.created ? 201 : 200, {
          group: { ...own(publicGroupState(result.group)), messages: store.messagesFor(result.group.threadId) },
          created: result.created,
        });
      }
      if (!visible.everything && store.bots && store.groups) {
        const plan = previewTeamDefaultGroup({ bots: store.bots, groups: store.groups, bot: (id) => store.bot(id) });
        if (plan.existing && !plan.narrowedExisting && typeof visible.group === "function" && !visible.group(plan.existing.id)) {
          return json(res, 403, { error: "You do not have access to this team group" });
        }
        if (typeof visible.bot === "function" && plan.memberIds.some((id) => !visible.bot(id))) {
          return json(res, 403, { error: "You do not have access to this team group" });
        }
        if (isRestrictedRole(callerRole) && plan.memberIds.length === 0) {
          return json(res, 403, { error: "You do not have access to this team group" });
        }
      }
      const result = deps.ensureDefaultGroup({ kind: "team" });
      if ("error" in result) return json(res, result.status, { error: result.error });
      if (!visible.everything && typeof visible.group === "function" && !deps.visibleFor(auth).group(result.group.id)) {
        return json(res, 403, { error: "You do not have access to this team group" });
      }
      if (result.created && CLOUD_HOME && auth.kind === "session") threadStarters.set(result.group.threadId, actorKey(auth));
      return json(res, result.created ? 201 : 200, {
        group: { ...own(publicGroupState(result.group)), messages: store.messagesFor(result.group.threadId) },
        created: result.created,
      });
    }
    if (method === "POST" && path === "/api/groups/cross-department" && deps.createCrossDepartmentGroup) {
      const body = await readBody(req);
      const sections = Array.isArray(body?.sections) ? body.sections.filter((s: unknown): s is string => typeof s === "string") : [];
      const botIds = Array.isArray(body?.botIds) ? body.botIds.filter((id: unknown): id is string => typeof id === "string") : undefined;
      if (botIds) {
        const hiddenMember = botIds.find((id: string) => store.bot(id) && !visible.bot(id));
        if (hiddenMember) return json(res, 400, { error: `unknown channel member: ${hiddenMember}` });
      }
      let effectiveBotIds = botIds;
      if (!visible.everything) {
        const visibleSectionSet = new Set(visible.sections(store.sections).map(departmentSectionKey));
        if (sections.some((section: string) => !visibleSectionSet.has(departmentSectionKey(section)))) {
          return json(res, 403, { error: "You can only coordinate departments you have access to" });
        }
        const normalizedSections = [...new Set(sections.map(departmentSectionKey).filter(Boolean))];
        if (botIds && botIds.length > 0) {
          effectiveBotIds = typeof visible.bot === "function" ? botIds.filter((id: string) => visible.bot(id)) : botIds;
          if (effectiveBotIds.length < 2) {
            return json(res, 400, { error: "Select at least two bots across the chosen departments" });
          }
        } else if (store.bots && typeof visible.bot === "function") {
          if (normalizedSections.length < 2) {
            return json(res, 400, { error: "Pick at least two departments to coordinate" });
          }
          effectiveBotIds = store.bots
            .filter((b) => !b.hidden && !b.defaultBot && normalizedSections.includes(departmentSectionKey(b.section)) && visible.bot(b.id))
            .map((b) => b.id);
          if (effectiveBotIds.length < 2) {
            return json(res, 400, { error: "Select at least two bots across the chosen departments" });
          }
        }
      }
      const result = deps.createCrossDepartmentGroup({
        sections,
        botIds: effectiveBotIds,
        name: typeof body?.name === "string" ? body.name : undefined,
        bulletin: typeof body?.bulletin === "string" ? body.bulletin : undefined,
      });
      if ("error" in result) return json(res, result.status, { error: result.error });
      if (CLOUD_HOME && auth.kind === "session") threadStarters.set(result.group.threadId, actorKey(auth));
      return json(res, 201, { group: { ...own(publicGroupState(result.group)), messages: [] } } satisfies RoomCreateResponse);
    }
    m = path.match(/^\/api\/groups\/([\w-]+)\/setup$/);
    if (m && method === "PATCH") {
      const group = store.group(m[1]);
      if (!group || (!visible.everything && typeof visible.group === "function" && !visible.group(group.id))) return json(res, 404, { error: "no such room" });
      if (group.dm) return json(res, 400, { error: "direct-message channels do not have room setup" });
      const body = await readBody(req);
      if (body.action !== "complete" && body.action !== "skip") {
        return json(res, 400, { error: "action must be complete or skip" });
      }
      const settled = group.setupCompletedAt != null || group.setupSkippedAt != null;
      const talkedIn = store.newestMessageId(group.threadId) !== undefined;
      if (settled && (talkedIn || body.action === "skip")) {
        return json(res, 200, { group: own(publicGroupState(group)) } satisfies RoomUpdateResponse);
      }
      if (talkedIn) return json(res, 409, { error: "room setup must be finished before the first message" });

      const patch: Partial<Pick<GroupRecord, "cwd" | "defaultResponder" | "bulletin" | "setupCompletedAt" | "setupSkippedAt">> = {};
      if (body.action === "complete") {
        const checked = validateBotCwd(body.cwd ?? null);
        if (!checked.ok) return json(res, 400, { error: checked.error });
        if (typeof body.bulletin !== "string") return json(res, 400, { error: "bulletin must be a string" });
        if (body.bulletin.length > 12_000) return json(res, 400, { error: "bulletin must be at most 12000 characters" });
        const responder = checkedGroupResponder(body.defaultResponder, group.memberIds);
        if (!responder) return json(res, 400, { error: "invalid default responder" });
        patch.cwd = checked.cwd ?? undefined;
        patch.defaultResponder = responder;
        patch.bulletin = body.bulletin;
        patch.setupCompletedAt = group.setupCompletedAt ?? Date.now();
      } else {
        patch.setupSkippedAt = Date.now();
      }
      const updated = store.patchGroup(m[1], patch);
      if (!updated) return json(res, 404, { error: "no such room" });
      return json(res, 200, { group: own(publicGroupState(updated)) } satisfies RoomUpdateResponse);
    }
    return PASS;
  };
}
