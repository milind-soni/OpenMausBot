// Which turns on a Cloud home may use the Mac lent to it, read from the harness's own records (server/cloud-lending.ts
// decides), and the plain words a turn that can't is told. A room member turn acts for the person's line that started
// its run, for that turn generation alone, while the run lasts.
import { answersOwnersLine, changedRoutineRefusalText, cloudHomeLendingRefusal, cloudHomeOwnTurnRefusal, cloudLendingRefusalText, handedOnForOwner, ON_THE_CARD, ONLY_THE_PERSON, ownersRoutineRun, teamLendingRefusal, type CheckBackWake, type CloudLendingRefusal, type CloudLendingTurn, type RoutineRunOwnership } from "../cloud-lending.ts";
import { unstamped } from "../cloud-owner-lines.ts";
import { deviceWord } from "../lent-computers.ts";
import { heldRoutineOf } from "../routine-list.ts";
import type { Routine, RoutineManager, RoutineRun, RoutineRunTrigger } from "../routines.ts";
import type { Message, Store } from "../store.ts";
import type { RoomRun } from "./acting-person.ts";
import type { createLendingLifts } from "./lending-lifts.ts";

type Turn = { botId: string; threadId: string; generation: string };

export interface CloudLendingTurnsDeps {
  store: Pick<Store, "botByThread" | "groupByThread" | "messagesFor" | "taskByThread" | "setTaskOpenedBy">;
  cloudHome: boolean;
  /** The team whose Cloud this is; null on a person's own. */
  team?: string | null;
  /** The one-on-one request a conversation's turns answer (index.ts directRequestOwners). */
  directRequest(threadId: string): CloudLendingTurn["request"];
  threadStarter(threadId: string): string | undefined;
  ownerPerson(person: string | undefined): boolean;
  cardAnswerer: CloudLendingTurn["cardAnswerer"];
  activeRoutineRun(threadId: string): RoutineRun | null;
  ownerStartedRun(runId: string): boolean;
  routineRunIsOwners(run: RoutineRun, botId: string, threadId: string): boolean;
  /** The routine is still the owner's own (index.ts cloudRoutineIsOwners). */
  ownersRoutine(routineId: string): boolean;
  /** Someone else's turn changed this bot's memory since the owner last reviewed it. */
  memoryChangedBySomeoneElse(botId: string): boolean;
  routines(): (Pick<RoutineManager, "listRoutines"> & Partial<Pick<RoutineManager, "routineHeld">>) | null;
  routineAuthors: { authored(id: string, routine: Routine): boolean } | null;
  lentPlatform(): Parameters<typeof deviceWord>[0];
  /** The owner's card, which lifts a lock for a line of theirs; none on a team. */
  lifts?: () => Pick<ReturnType<typeof createLendingLifts>, "raise" | "declined" | "outsideAllowed" | "checkBackAllowed"> | null;
  /** Work a bot handed into this conversation since `since`: made, or run, after then. Not the conversation's own turns, nor what they hand on. */
  handedSince?(threadId: string, since: number): boolean;
  /** A routine's run was refused the lent computer only because its routine isn't confirmed as the owner's
   * (host/refused-lending.ts): `used` when it tried to use the computer, not only to list it. */
  routineRefused?(threadId: string, runId: string, routineName: string, used: boolean): void;
}

export function createCloudLendingTurns(deps: CloudLendingTurnsDeps) {
  const { store } = deps;
  /** Each room member turn's generation, while its run lasts: the harness's own record of which line started it. */
  const roomTurnOperations = new Map<string, RoomRun>();

  /** A room member turn's request: the line its run answers, for this generation alone, stopped once the run is. */
  function roomTurnRequest(generation: string): CloudLendingTurn["request"] {
    const operation = roomTurnOperations.get(generation);
    return operation?.requestMessageId ? { messageId: operation.requestMessageId, generations: new Set([generation]), stopped: operation.cancelled } : undefined;
  }

  /** The routine run working in this conversation now, and how it stands with the owner. */
  function ownedRun(botId: string, threadId: string): { run: RoutineRun; ownership: RoutineRunOwnership } | null {
    const run = deps.activeRoutineRun(threadId);
    if (!run || run.threadId !== threadId || store.taskByThread(botId, threadId)?.routineRunId !== run.id) return null;
    return { run, ownership: {
      triggerSource: run.triggerSource ?? (run.manual ? "manual" : "schedule"),
      ownerStarted: deps.ownerStartedRun(run.id),
      ownerAuthored: deps.routineRunIsOwners(run, botId, threadId),
    } };
  }

  /** The prompt line of a run that acts for the owner names its routine, so its later runs in one conversation read it as theirs. */
  function ownerRoutineLine(botId: string, threadId: string, automation: RoutineRunTrigger | undefined, runId: string | undefined): Pick<Message, "ownerRoutineId"> {
    const owned = deps.cloudHome && runId ? ownedRun(botId, threadId) : null;
    return owned && owned.run.id === runId && ownersRoutineRun(automation, owned.ownership) ? { ownerRoutineId: owned.run.routineId } : {};
  }

  function cloudLendingTurn(capability: Turn): CloudLendingTurn {
    return {
      request: store.groupByThread(capability.threadId) ? roomTurnRequest(capability.generation) : deps.directRequest(capability.threadId),
      generation: capability.generation,
      thread: store.messagesFor(capability.threadId),
      starters: cloudThreadStarters(capability.threadId),
      reportsFromOthers: store.messagesFor(capability.threadId).some(cloudReportFromOthers),
      botOpened: cloudBotOpened(capability.threadId),
      openedForOwner: openedForOwner(capability.threadId),
      ownerPerson: deps.ownerPerson,
      cardAnswerer: deps.cardAnswerer,
      routineRun: () => ownedRun(capability.botId, capability.threadId)?.ownership ?? null,
      ownersRoutine: deps.ownersRoutine,
    };
  }

  /** A check-back's wake: no line of anyone's, only the harness's record of the owner's line whose turn set it. */
  function checkBackWake(turn: CloudLendingTurn): CheckBackWake | undefined {
    const request = turn.request;
    return request?.checkBack && !request.messageId && request.automation === undefined ? request.checkBack : undefined;
  }

  /** The wake judged as the owner's line that set it, in the conversation as it is now. */
  const asOwnersLine = (turn: CloudLendingTurn, ownerLine: string): CloudLendingTurn => ({ ...turn, request: { ...turn.request!, messageId: ownerLine } });

  /** Whether this conversation may reach the lent computer: what came in from outside before the owner allowed this line of
   * theirs on a card (a webhook's or another's routine's post, the work a bot opened it with) doesn't count against it, and
   * whatever comes in after does. The same judge decides; every other gate, and what feeds a bot's memory, reads the
   * conversation as it is. */
  function conversationGate(capability: Turn, judge: typeof cloudHomeLendingRefusal = cloudHomeLendingRefusal): CloudLendingRefusal | null {
    const turn = cloudLendingTurn(capability), lifts = deps.lifts?.();
    // Security invariant: the owner's Allow on a check-back's card lets that one wake use the lent computer, and nothing
    // else the owner's own turns get.
    const checkBack = checkBackWake(turn);
    if (checkBack && judge === cloudHomeLendingRefusal && lifts?.checkBackAllowed(capability.threadId, checkBack.id)) return judge(asOwnersLine(turn, checkBack.ownerLine));
    const allowed = lifts?.outsideAllowed(capability.threadId, turn.request?.messageId);
    return judge(!allowed ? turn : {
      ...turn,
      reportsFromOthers: store.messagesFor(capability.threadId).slice(allowed.index + 1).some(cloudReportFromOthers),
      botOpened: turn.botOpened === true && deps.handedSince?.(capability.threadId, allowed.at) !== false,
    });
  }

  /** Every gate, so what a turn hears never names a way out another gate closes. */
  function gates(capability: Turn): { conversation: CloudLendingRefusal | null; memoryChanged: boolean } {
    return { conversation: conversationGate(capability), memoryChanged: deps.memoryChangedBySomeoneElse(capability.botId) };
  }

  /** What a card may lift for this turn, or null: only for the owner's own line, and never another person's words. */
  function liftable(capability: Turn, { conversation, memoryChanged }: ReturnType<typeof gates>) {
    const lifts = deps.lifts?.();
    if (!lifts || (!conversation && !memoryChanged)) return null;
    const turn = cloudLendingTurn(capability);
    const checkBack = checkBackWake(turn);
    if (checkBack) {
      const requestMessageId = `check-back:${checkBack.id}`;
      return conversation === "unproven" && !memoryChanged && cloudHomeLendingRefusal(asOwnersLine(turn, checkBack.ownerLine)) === null && !lifts.declined(capability.threadId, requestMessageId)
        ? { requestMessageId, memoryChanged: false, outside: false, botOpened: false, checkBack } : null;
    }
    const requestMessageId = turn.request?.messageId;
    if (!requestMessageId || !answersOwnersLine(turn)) return null;
    if (conversation && cloudHomeLendingRefusal({ ...turn, reportsFromOthers: false, botOpened: false }) !== null) return null;
    return lifts.declined(capability.threadId, requestMessageId) ? null
      : { requestMessageId, memoryChanged, outside: conversation !== null, botOpened: conversation !== null && turn.botOpened === true };
  }

  /** Why this turn can't use the lent computer, in plain words for the person; null when it can or nothing is lent. */
  function cloudLendingRefusalNotice(capability: Turn): string | null {
    const shut = gates(capability);
    const { conversation, memoryChanged } = shut;
    if (!conversation && !memoryChanged) return null;
    if (deps.team) return teamLendingRefusal(deps.team);
    const changed = changedRoutineOnly(capability, shut);
    if (changed) return changedRoutineRefusalText(changed.name, deviceWord(deps.lentPlatform()));
    const thread = store.messagesFor(capability.threadId);
    const lift = liftable(capability, shut);
    const others = thread.filter((line) => line.role === "user" && !deps.ownerPerson(line.peerAsk ? undefined : line.sender?.id));
    return cloudLendingRefusalText(conversation ?? "memory-changed", { room: Boolean(store.groupByThread(capability.threadId)), fromBefore: others.length > 0 && others.every(unstamped),
      botOpened: others.length === 0 && cloudBotOpened(capability.threadId), outside: others.length === 0 && thread.some(cloudReportFromOthers), memoryChanged, onCard: lift !== null, checkBack: lift?.checkBack !== undefined, device: deviceWord(deps.lentPlatform()) });
  }

  /** What a refused call answers: the notice, then that the bot should stop. Where the owner can lift it, the card goes up
   * here. `used`: the call tried to use the computer (or asked for it), not only to list it. */
  function cloudLendingRefusalForBot(capability: Turn, used = true): string | null {
    const notice = cloudLendingRefusalNotice(capability);
    if (!notice || deps.team) return notice;
    const shut = gates(capability), changed = changedRoutineOnly(capability, shut);
    if (changed) deps.routineRefused?.(capability.threadId, changed.runId, changed.name, used);
    const lift = liftable(capability, shut);
    if (lift) deps.lifts?.()?.raise({ botId: capability.botId, threadId: capability.threadId, ...lift });
    return `${notice} ${lift ? ON_THE_CARD : ONLY_THE_PERSON}`;
  }

  function cloudLendingRefusal(capability: Turn): CloudLendingRefusal | "memory-changed" | "memory-changed-here" | null {
    const { conversation, memoryChanged } = gates(capability);
    if (memoryChanged) return conversation ? "memory-changed-here" : "memory-changed";
    return conversation;
  }

  /** What the owner's phones take: every gate, with work handed on for the owner not counting as the owner's. */
  function cloudOwnTurnRefusal(capability: Turn): CloudLendingRefusal | "memory-changed" | null {
    return deps.memoryChangedBySomeoneElse(capability.botId) ? "memory-changed" : conversationGate(capability, cloudHomeOwnTurnRefusal);
  }

  /** The routine this turn runs, when the run is refused only because the routine is no longer the owner's (someone else
   * changed it); a webhook's or another app's run, or one somebody else started by hand, is not this. */
  function changedRoutine(capability: Turn): { runId: string; name: string } | undefined {
    const turn = cloudLendingTurn(capability);
    const automation = turn.request?.automation;
    if (automation === undefined || automation === "webhook" || automation === "api") return undefined;
    const run = turn.routineRun();
    if (!run || run.ownerAuthored || run.triggerSource === "webhook" || run.triggerSource === "api" || (run.triggerSource === "manual" && !run.ownerStarted)) return undefined;
    const active = deps.activeRoutineRun(capability.threadId);
    const name = active ? heldRoutineOf(deps.routines(), active.routineId)?.name : undefined;
    return active && name !== undefined ? { runId: active.id, name } : undefined;
  }

  /** That routine, when it is the only gate shut. */
  function changedRoutineOnly(capability: Turn, { conversation, memoryChanged }: ReturnType<typeof gates>) {
    return conversation === "not-owner" && !memoryChanged ? changedRoutine(capability) : undefined;
  }

  /** A bot opened this conversation (a hand-off's work thread, one a bot started itself, a Chief's notices). */
  function cloudBotOpened(threadId: string): boolean {
    const bot = store.botByThread(threadId);
    return Boolean(bot && store.taskByThread(bot.id, threadId)?.openedBy);
  }

  /** Opened by a turn that could itself use the lent computer, with nothing handed in since but work from turns like it. */
  function openedForOwner(threadId: string): boolean {
    const bot = store.botByThread(threadId);
    return Boolean(bot && store.taskByThread(bot.id, threadId)?.openedBy?.forOwner);
  }

  /** The owner's line a check-back set now carries, so its wake may ask the owner on a card: only from a turn that answers
   * that line and could hand the lent computer on. */
  function checkBackOwnerLine(capability: Turn): string | undefined {
    const turn = cloudLendingTurn(capability);
    return answersOwnersLine(turn) && handsOnLending(capability) ? turn.request?.messageId : undefined;
  }

  /** Security invariant: whether what this turn hands on now may go on using the lent computer. Only the owner's own
   * one-on-one line, in a conversation every gate allows without a card, or work already handed on that way: never a
   * routine's or a webhook's run, a room, a turn a card let through, or a bot whose memory is locked. It may never reach
   * further than this turn itself can. */
  function handsOnLending(capability: Turn): boolean {
    if (!deps.cloudHome || deps.team || store.groupByThread(capability.threadId)) return false;
    const turn = cloudLendingTurn(capability);
    return (answersOwnersLine(turn) || handedOnForOwner(turn)) && cloudHomeLendingRefusal(turn) === null && !deps.memoryChangedBySomeoneElse(capability.botId);
  }

  /** Work handed into this conversation by a turn that could not hand on the lent computer: it no longer counts as the
   * owner's, whatever is handed in later. */
  function handedInUnproven(threadId: string): void {
    const bot = store.botByThread(threadId);
    const task = bot && store.taskByThread(bot.id, threadId);
    if (!bot || !task?.openedBy?.forOwner) return;
    const { forOwner: _cleared, ...openedBy } = task.openedBy;
    store.setTaskOpenedBy(bot.id, threadId, openedBy);
  }

  function cloudThreadStarters(threadId: string): (string | undefined)[] {
    const room = store.groupByThread(threadId);
    return [deps.threadStarter(threadId), ...(room && room.threadId !== threadId ? [deps.threadStarter(room.threadId)] : [])];
  }

  /** On a Cloud home a turn that may use the lent Mac reads only the owner's own conversations. */
  function cloudLendingView(capability: Turn): boolean {
    return deps.cloudHome && conversationGate(capability) === null;
  }

  function cloudReportFromOthers(line: Message): boolean {
    if (line.webhookPost) return true;
    const routineId = line.automation?.routineId ?? (line.kind === "routine.run" ? line.routineRun?.routineId : undefined);
    if (!routineId) return false;
    // Asked for every line of a conversation, and a routine can have thousands of lines in one: the routine is read as it is
    // held at this moment, with nothing kept between lines and none of the list's health worked out (who wrote it rests on
    // what it says and where it runs, never on its health).
    const manager = deps.routines();
    // An outside event's run belongs to no routine, so its words are never the owner's.
    const routine = manager?.routineHeld ? manager.routineHeld(routineId) : manager?.listRoutines().find((candidate) => candidate.id === routineId);
    return !routine || deps.routineAuthors?.authored(routine.id, routine) !== true;
  }

  return {
    cloudLendingTurn, ownerRoutineLine, cloudLendingRefusalNotice, cloudLendingRefusalForBot, cloudLendingRefusal, cloudThreadStarters, cloudBotOpened, cloudLendingView, cloudReportFromOthers, handsOnLending, handedInUnproven, cloudOwnTurnRefusal, checkBackOwnerLine,
    /** A room member turn of this run started: its generation acts for the line the run answers. */
    roomTurnStarted(generation: string, run: RoomRun): void { roomTurnOperations.set(generation, run); },
    /** The run ended: none of its turn generations act for anyone any more. */
    roomTurnEnded(run: RoomRun): void { for (const [generation, owner] of roomTurnOperations) if (owner === run) roomTurnOperations.delete(generation); },
    /** The run a room member turn generation belongs to, while it lasts (server/host/acting-person.ts reads whom it acts for). */
    roomRun: (generation: string): RoomRun | undefined => roomTurnOperations.get(generation),
  };
}
