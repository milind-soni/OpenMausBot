// RBAC runtime policy and role-scoped discovery/coordination helpers for server/index.ts.
// Owns per-thread room-turn role tracking and enforces role boundaries across peer discovery,
// room membership, recalled threads, custom MCP servers, routines, waits, and engine sessions.
import { chiefOfStaffPrompt } from "../chief-of-staff.ts";
import {
  livePeerRoster,
  livePeerRosterBlock,
  peerRosterPrompt,
  peerStatus,
  peerStatusWords,
  reachablePeers,
  resolveTeammate,
  withElsewhere,
  type FarRoster,
  type TeamPrompt,
} from "../peer-roster.ts";
import { isRestrictedRole, narrowRole, type RoleStore } from "../roles.ts";
import type { Routine, RoutineManager } from "../routines.ts";
import type { BotRecord, GroupRecord, Store, TaskRecord } from "../store.ts";
import type { WaitManager } from "../waits.ts";
import type { LinkedChiefView } from "./linked-roster.ts";

export interface RbacHostDeps {
  roles: RoleStore;
  /** index.ts's store, made after this host. */
  store(): Pick<Store, "bots" | "groups" | "bot" | "group" | "botByThread" | "groupByThread" | "taskByThread" | "patchTask" | "sections">;
  /** index.ts's routines manager, assigned at boot. */
  routines(): Pick<RoutineManager, "listRoutines" | "update"> | null;
  directRole(threadId: string): string | undefined;
  handoffRole(handoffId: string): string | undefined;
  forgetHandoff(threadId: string): void;
}

export interface PeerAsker {
  botId: string;
  threadId: string;
  peerAllowed: (fromBotId: string, targetId: string, threadId?: string) => boolean;
}

export function createRbacHost(deps: RbacHostDeps) {
  const { roles } = deps;

  /** Tracks active RBAC role for an executing room turn keyed by room threadId; cleaned up in finally. */
  const roomTurnRoles = new Map<string, string>();

  function activeRoleForThread(threadId: string): string | undefined {
    return deps.directRole(threadId) ?? roomTurnRoles.get(threadId);
  }

  function enterRoomTurnRole(
    threadId: string,
    orchestration?: { sessionRole?: string; roomHandoffId?: string },
    operation?: { sessionRole?: string },
  ): { roomRole: string | undefined; exit: () => void } {
    const roomRole = orchestration?.sessionRole
      ?? operation?.sessionRole
      ?? (orchestration?.roomHandoffId ? deps.handoffRole(orchestration.roomHandoffId) : undefined)
      ?? roomTurnRoles.get(threadId);
    const prevRoomRole = roomTurnRoles.get(threadId);
    if (isRestrictedRole(roomRole)) roomTurnRoles.set(threadId, roomRole!);
    else roomTurnRoles.delete(threadId);
    return {
      roomRole,
      exit: () => {
        if (prevRoomRole !== undefined) roomTurnRoles.set(threadId, prevRoomRole);
        else roomTurnRoles.delete(threadId);
      },
    };
  }

  function allowsPeer(fromBotId: string, targetBotId: string, threadId: string, explicitRole?: string): boolean {
    return roles.allowsPeer(explicitRole ?? activeRoleForThread(threadId), fromBotId, targetBotId);
  }

  function allowsRoom(roleName: string | undefined, fromBotId: string, group: Pick<GroupRecord, "memberIds">): boolean {
    if (!isRestrictedRole(roleName)) return true;
    return group.memberIds.every((id) => id === fromBotId || roles.allowsPeer(roleName, fromBotId, id));
  }

  function allowsRecalledThread(
    roleName: string | undefined,
    bot: Pick<BotRecord, "id">,
    threadId: string,
    roomByThread: ReadonlyMap<string, GroupRecord>,
  ): boolean {
    if (!isRestrictedRole(roleName)) return true;
    const store = deps.store();
    const room = roomByThread.get(threadId);
    if (room) return allowsRoom(roleName, bot.id, room);
    const task = store.taskByThread(bot.id, threadId);
    if (task?.openedBy?.botId && task.openedBy.botId !== bot.id && !roles.allowsPeer(roleName, bot.id, task.openedBy.botId)) {
      return false;
    }
    const ownerBot = store.botByThread(threadId);
    if (ownerBot && ownerBot.id !== bot.id && !roles.allowsPeer(roleName, bot.id, ownerBot.id)) {
      return false;
    }
    return true;
  }

  function allowsMcp(roleName: string | undefined, botId: string, serverName: string): boolean {
    if (!isRestrictedRole(roleName)) return true;
    return Object.hasOwn(roles.filterMcp(roleName, botId, { [serverName]: true }), serverName);
  }

  function filterMcpNames(roleName: string | undefined, botId: string, names: readonly string[]): string[] {
    if (!isRestrictedRole(roleName)) return [...names];
    const allowed = roles.filterMcp(roleName, botId, Object.fromEntries(names.map((n) => [n, true])));
    return names.filter((n) => Object.hasOwn(allowed, n));
  }

  function filterMcpMap<V>(roleName: string | undefined, botId: string, map: Map<string, V>): Map<string, V> {
    if (!isRestrictedRole(roleName)) return map;
    const filtered = new Map<string, V>();
    for (const [name, value] of map) {
      if (allowsMcp(roleName, botId, name)) filtered.set(name, value);
    }
    return filtered;
  }

  function allowsRoutine(roleName: string | undefined, fromBotId: string, routine: Pick<Routine, "botId" | "botIds" | "groupId">): boolean {
    if (!isRestrictedRole(roleName)) return true;
    const targetBotIds = routine.botIds?.length ? routine.botIds : [routine.botId];
    if (!targetBotIds.every((id) => id === fromBotId || roles.allowsPeer(roleName, fromBotId, id))) return false;
    if (routine.groupId) {
      const group = deps.store().group(routine.groupId);
      if (group && !allowsRoom(roleName, fromBotId, group)) return false;
    }
    return true;
  }

  function recentWorkInclude(threadId: string): (id: string) => boolean {
    const activeRole = activeRoleForThread(threadId);
    if (!isRestrictedRole(activeRole)) return () => true;
    return (id: string) => {
      const store = deps.store();
      const room = store.groupByThread(id);
      const bot = store.botByThread(threadId);
      if (room && bot) return allowsRoom(activeRole, bot.id, room);
      if (bot) {
        const task = store.taskByThread(bot.id, id);
        if (task?.openedBy?.botId && task.openedBy.botId !== bot.id && !roles.allowsPeer(activeRole, bot.id, task.openedBy.botId)) return false;
        const ownerBot = store.botByThread(id);
        if (ownerBot && ownerBot.id !== bot.id && !roles.allowsPeer(activeRole, bot.id, ownerBot.id)) return false;
      }
      return true;
    };
  }

  /** Shared-thread role boundary: compare active RBAC role against persisted task.lastEngineRole BEFORE resumePlan()
   * so cross-role turns clear resumeCursors/handedMessages and force a fresh engine session with replayed history. */
  function resetTaskOnRoleSwitch(
    botId: string,
    threadId: string,
    task: TaskRecord,
    activeRole?: string,
  ): { resumeTask: TaskRecord; roleSwitched: boolean } {
    const store = deps.store();
    const normalizedActiveRole = isRestrictedRole(activeRole) ? activeRole! : null;
    const previousEngineRole = task.lastEngineRole ?? null;
    const roleSwitched = previousEngineRole !== normalizedActiveRole;
    let resumeTask = task;
    if (roleSwitched) {
      store.patchTask(botId, threadId, { resumeCursors: {}, lastEngineRole: normalizedActiveRole });
      deps.forgetHandoff(threadId);
      resumeTask = { ...(store.taskByThread(botId, threadId) ?? task), resumeCursors: {}, handedMessages: undefined, lastEngineRole: normalizedActiveRole };
    } else if (task.lastEngineRole !== normalizedActiveRole) {
      store.patchTask(botId, threadId, { lastEngineRole: normalizedActiveRole });
      resumeTask = store.taskByThread(botId, threadId) ?? { ...task, lastEngineRole: normalizedActiveRole };
    }
    return { resumeTask, roleSwitched };
  }

  function liveRosterBlock(
    recipient: BotRecord,
    roleName: string | undefined,
    opts: { agentsMcp: boolean; newestActivityAt: (botId: string) => number; linkedLines: () => readonly string[] },
  ): string {
    if (!opts.agentsMcp) return "";
    const team = reachablePeers(deps.store().bots, recipient)
      .filter((peer) => roles.allowsPeer(roleName, recipient.id, peer.id))
      .map((peer) => ({
        ...peer,
        lastActivityAt: opts.newestActivityAt(peer.id),
      }));
    return livePeerRosterBlock(livePeerRoster(team), isRestrictedRole(roleName) ? undefined : opts.linkedLines());
  }

  function teamPromptForRole(args: {
    activeRole: string | undefined;
    bot: BotRecord;
    sectionPeers: readonly BotRecord[];
    agents: boolean;
    isChief: boolean;
    listed: (peer: BotRecord) => boolean;
    chiefLinked: () => LinkedChiefView | undefined;
    peerLinked: () => FarRoster | undefined;
    elsewhere: () => string;
  }): TeamPrompt {
    const store = deps.store();
    const { activeRole, bot, sectionPeers, agents, isChief } = args;
    const restricted = isRestrictedRole(activeRole);
    return withElsewhere(
      isChief
        ? chiefOfStaffPrompt(
            bot.id,
            restricted ? store.bots.filter((peer) => peer.id === bot.id || roles.allowsPeer(activeRole, bot.id, peer.id)) : store.bots,
            agents,
            (peer) => args.listed(peer as BotRecord) && roles.allowsPeer(activeRole, bot.id, peer.id),
            store.sections,
            restricted ? undefined : args.chiefLinked(),
          )
        : agents && (sectionPeers.length > 0 || (!restricted && args.peerLinked()))
          ? peerRosterPrompt(sectionPeers, bot, restricted ? undefined : args.peerLinked())
          : { rules: "", roster: "" },
      agents && !restricted ? args.elsewhere() : "",
    );
  }

  function wrapWaits(
    botWaits: Pick<WaitManager, "create" | "list" | "cancel">,
    waitHost: { recordSessionRole(waitId: string, role: string | undefined): void },
  ): Pick<WaitManager, "create" | "list" | "cancel"> {
    return {
      create: async (input) => {
        const role = activeRoleForThread(input.threadId);
        const result = await botWaits.create({ ...input, sessionRole: () => role });
        if (result.state === "created") waitHost.recordSessionRole(result.wait.id, role);
        return result;
      },
      list: (botId) => botWaits.list(botId).filter((wait) => wait.condition.kind !== "bot_idle" || allowsPeer(botId, wait.condition.botId, wait.threadId)),
      cancel: (id, botId) => botWaits.cancel(id, botId),
    };
  }

  function authorizeTriggerTarget(activeRole: string | undefined, fromBotId: string, forBotId: string | undefined): string | null {
    if (isRestrictedRole(activeRole) && forBotId && forBotId !== fromBotId && !roles.allowsPeer(activeRole, fromBotId, forBotId)) {
      return "that teammate is not reachable in this role";
    }
    return null;
  }

  function authorizeRoutineMutation(
    activeRole: string | undefined,
    fromBotId: string,
    proposedInput: { action: string; routineId?: unknown },
  ): string | null {
    if (!isRestrictedRole(activeRole) || proposedInput.action === "create") return null;
    const existingRoutine = typeof proposedInput.routineId === "string"
      ? deps.routines()?.listRoutines().find((candidate) => candidate.id === proposedInput.routineId)
      : undefined;
    if (!existingRoutine || !allowsRoutine(activeRole, fromBotId, existingRoutine)) {
      return "that routine is not accessible in this role";
    }
    if (existingRoutine.createdByRole !== activeRole) {
      return "role-scoped turns cannot modify, delete, or trigger routines owned by another role or admin";
    }
    const narrowed = narrowRole(existingRoutine.createdByRole, activeRole);
    return narrowed.ok ? null : narrowed.error;
  }

  function stampCreatedRoutine(
    activeRole: string | undefined,
    appliedResult: { resultId?: string; action?: string } | undefined,
  ): void {
    if (isRestrictedRole(activeRole) && appliedResult?.resultId && appliedResult.action === "create") {
      deps.routines()?.update(appliedResult.resultId, {}, undefined, { createdByRole: activeRole });
    }
  }

  function peerAskerFor(botId: string, threadId: string): PeerAsker {
    return {
      botId,
      threadId,
      peerAllowed: (fromBotId: string, targetId: string, tid?: string) => allowsPeer(fromBotId, targetId, tid ?? threadId),
    };
  }

  function internalAgentsPayload<TLinked extends { id: string }, TRemote>(args: {
    sender: BotRecord;
    threadId: string;
    peers: readonly BotRecord[];
    linkedAgents: (asker: PeerAsker) => readonly TLinked[];
    reachesLinked: (id: string) => boolean;
    remoteAgents: (asker: PeerAsker) => readonly TRemote[];
    elsewhereRoster: () => string;
  }) {
    const bots = args.peers
      .filter((b) => allowsPeer(args.sender.id, b.id, args.threadId))
      .map((b) => {
        const status = peerStatus(b.activity, b.busy);
        return {
          id: b.id,
          name: b.name,
          section: b.section?.trim() || "",
          model: b.modelSelection.model,
          busy: !!b.busy,
          status,
          statusText: peerStatusWords(status),
          title: b.title || undefined,
          description: b.description || undefined,
        };
      });
    const peerAsker = peerAskerFor(args.sender.id, args.threadId);
    const restrictedRole = isRestrictedRole(activeRoleForThread(args.threadId));
    return {
      bots: [
        ...bots,
        ...args.linkedAgents(peerAsker).filter((one) => args.reachesLinked(one.id)),
        ...args.remoteAgents(peerAsker),
      ],
      elsewhere: restrictedRole ? undefined : args.elsewhereRoster() || undefined,
    };
  }

  function internalRoomsPayload(args: {
    from: BotRecord;
    fromThreadId: string;
    eligibility: (group: GroupRecord) => { ok: true } | { ok: false; error: string };
    elsewhereHint: () => string;
  }) {
    const store = deps.store();
    const activeRole = activeRoleForThread(args.fromThreadId);
    const rooms: Array<{ id: string; name: string; members: string[] }> = [];
    const unpostable: Array<{ name: string; reason: string }> = [];
    for (const group of store.groups) {
      if (group.dm || !group.memberIds.includes(args.from.id)) continue;
      if (!allowsRoom(activeRole, args.from.id, group)) continue;
      const eligibility = args.eligibility(group);
      if (!eligibility.ok) {
        unpostable.push({ name: group.name, reason: eligibility.error });
        continue;
      }
      rooms.push({
        id: group.id,
        name: group.name,
        members: group.memberIds
          .map((id) => store.bot(id))
          .filter((member): member is BotRecord => Boolean(member))
          .map((member) => member.name),
      });
    }
    return {
      rooms: rooms.slice(0, 50),
      unpostable: unpostable.slice(0, 50),
      elsewhere: isRestrictedRole(activeRole) ? undefined : args.elsewhereHint() || undefined,
    };
  }

  function internalRoomTargetsPayload(args: {
    sender: BotRecord;
    threadId: string;
    source: GroupRecord | undefined;
    address: { groupId?: string; threadId: string; botId: string };
    peers: readonly BotRecord[];
    roomHandoffProblem: (
      target: { groupId: string; threadId: string; botId: string },
      from: { groupId?: string; threadId: string; botId: string },
    ) => string | null | undefined;
  }) {
    const store = deps.store();
    const rooms = store.groups
      .filter((g) => !g.dm && g.memberIds.every((id) => id === args.sender.id || allowsPeer(args.sender.id, id, args.threadId)))
      .map((g) => ({
        id: g.id,
        name: g.name,
        workingFolder: g.cwd || null,
        members: g.memberIds
          .map((id) => store.bot(id))
          .filter((b) => b && b.id !== args.sender.id &&
            allowsPeer(args.sender.id, b.id, args.threadId) &&
            !args.roomHandoffProblem({ groupId: g.id, threadId: g.id === args.source?.id ? args.address.threadId : g.threadId, botId: b.id }, args.address))
          .map((b) => ({ id: b!.id, name: b!.name, title: b!.title, busy: b!.busy })),
      }))
      .filter((g) => g.members.length);
    return {
      currentRoom: args.source ? { id: args.source.id, name: args.source.name, workingFolder: args.source.cwd || null } : null,
      bots: args.peers
        .filter((bot) => allowsPeer(args.sender.id, bot.id, args.threadId))
        .map((bot) => ({ id: bot.id, name: bot.name, title: bot.title, section: bot.section, busy: bot.busy })),
      rooms,
      note: "Each bot uses its own environment and permissions. To give a teammate a file, pass it with coordinate_bots files; a bare path only works when the recipient can already read it.",
    };
  }

  function resolveCoordinateTargets(args: {
    sender: BotRecord;
    threadId: string;
    rawBotIds: readonly string[];
    explain: (name: string) => ReturnType<NonNullable<Parameters<typeof resolveTeammate>[3]>>;
    restrictedHint: (asker: PeerAsker) => string;
    ownerNote: Parameters<typeof resolveTeammate>[4];
    reaches: (bot: BotRecord) => boolean;
    hides: (bot: BotRecord) => boolean;
    refusal: (bot: BotRecord) => string | null;
    alsoNamed: (name: string) => string;
  }): { ok: true; botIds: string[]; alsoNamed: string[] } | { ok: false; status: 403 | 400; error: string } {
    const store = deps.store();
    const botIds: string[] = [];
    const alsoNamed: string[] = [];
    const restrictedCoordRole = isRestrictedRole(activeRoleForThread(args.threadId));
    const coordAsker = peerAskerFor(args.sender.id, args.threadId);
    for (const raw of args.rawBotIds) {
      const resolved = resolveTeammate(
        store.bots,
        args.sender,
        raw,
        (name) => (restrictedCoordRole ? { hint: args.restrictedHint(coordAsker) } : args.explain(name)),
        args.ownerNote,
        {
          reaches: args.reaches,
          hides: (bot) => args.hides(bot) || !allowsPeer(args.sender.id, bot.id, args.threadId),
          refusal: args.refusal,
        },
      );
      if ("error" in resolved) return { ok: false, status: 403, error: resolved.error };
      if (resolved.id !== args.sender.id && !allowsPeer(args.sender.id, resolved.id, args.threadId)) {
        return { ok: false, status: 403, error: `No bot with id "${raw}" — call list_bots and copy the exact id from the result` };
      }
      botIds.push(resolved.id);
      if (resolved.byName && !restrictedCoordRole) alsoNamed.push(args.alsoNamed(store.bot(resolved.id)?.name ?? ""));
    }
    if (new Set(botIds).size !== botIds.length) {
      return { ok: false, status: 400, error: "bot_ids name the same teammate twice — send each teammate once" };
    }
    return { ok: true, botIds, alsoNamed };
  }

  return {
    activeRoleForThread,
    enterRoomTurnRole,
    allowsPeer,
    allowsRoom,
    allowsRecalledThread,
    allowsMcp,
    filterMcpNames,
    filterMcpMap,
    allowsRoutine,
    recentWorkInclude,
    resetTaskOnRoleSwitch,
    liveRosterBlock,
    teamPromptForRole,
    wrapWaits,
    authorizeTriggerTarget,
    authorizeRoutineMutation,
    stampCreatedRoutine,
    peerAskerFor,
    internalAgentsPayload,
    internalRoomsPayload,
    internalRoomTargetsPayload,
    resolveCoordinateTargets,
  };
}
