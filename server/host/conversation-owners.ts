// A Team Cloud's conversations whose owner is not on record any more: at start, each gets the owner its own records prove,
// or is closed to everyone. Security invariant: without an entry a conversation is the team's, so a private one whose
// entry was lost would open to every member. Nothing here guesses: what is not proven is closed.
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";

import { defaultBotPerson } from "../../shared/default-bot.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import { CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY } from "../cloud-sharing.ts";
import type { OwnerLine } from "../message-db-owner-lines.ts";
import { personKey } from "../person-key.ts";
import { readRoutineFile, type RoutineFileContents } from "../routine-file.ts";
import type { BotRecord, Store, TaskRecord } from "../store.ts";
import { closedKey, entriesLost, isClosedKey, readStarters, type ThreadStarters } from "../thread-starters.ts";
import type { ConversationShares } from "./conversation-shares.ts";
import type { createTeamRoutines } from "./team-routines.ts";
import { PERSON_INBOX_FILE } from "./person-inbox.ts";

export const RESTORE_FILE = "thread-starters.restore.json";
const TEAMS: ReadonlySet<string> = new Set([CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY]);

export interface ConversationOwnersDeps {
  dataDir: string;
  starters: ThreadStarters;
  store: Pick<Store, "bots" | "botsUnreadable">;
  /** A conversation's lines, oldest first; only the first `limit` when given. */
  lines(threadId: string, limit?: number): readonly OwnerLine[];
  shares: Pick<ConversationShares, "get" | "unreadable">;
  people: { member(person: string): unknown; readonly unreadable: boolean };
  routines: Pick<ReturnType<typeof createTeamRoutines>, "home" | "reportsElsewhere">;
  record(row: Omit<AdminActionRow, "at" | "actor">): void;
}

interface Chat { bot: BotRecord; task: TaskRecord }

/** More than the greetings a conversation can begin with. */
const FIRST_LINES = 10;
/** `meeting id:item`; every other creation key is a hash. */
const meetingWork = ({ task }: Chat) => task.creationKey?.includes(":") === true;
const firstChat = ({ bot, task }: Chat) => task.createdAt === bot.createdAt;
const opened = ({ task }: Chat) => Boolean(task.openedBy || task.routineRunId || task.botApi || task.origin);
/** Only a bot's first conversation is made together with its greeting; elsewhere a line of that moment can be a report. */
const greeting = (line: OwnerLine, chat: Chat) => line.bot && (line.helperIntro || (firstChat(chat) && line.at === chat.task.createdAt)
  || (chat.task.setupRequest?.greeted === true && line.at === chat.task.setupRequest.at));

/** The one person who began the conversation and wrote every person's line in it, on every branch. */
function onlyWriter(chat: Chat, lines: readonly OwnerLine[]): string | undefined {
  let writer: string | undefined;
  for (const line of lines) {
    if (line.person) {
      if (!line.sender || (writer && line.sender !== writer)) return undefined;
      writer = line.sender;
    } else if (!writer && !greeting(line, chat)) return undefined;
  }
  return writer;
}

function startedByPerson(chat: Chat, lines: readonly OwnerLine[]): boolean {
  const first = lines.find((line) => !greeting(line, chat));
  return Boolean(first?.person && first.sender);
}

function readRecords(file: string, key: string): Record<string, Record<string, unknown>> {
  if (!existsSync(file)) return {};
  const value = (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> | null)?.[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`no ${key}`);
  return value as Record<string, Record<string, unknown>>;
}

export function settleConversationOwners(deps: ConversationOwnersDeps): void {
  const { starters, store, shares } = deps;
  const chats: Chat[] = store.bots.flatMap((bot) => (bot.tasks ?? []).map((task) => ({ bot, task })));
  const unread = [...(store.botsUnreadable ? ["bots"] : []), ...shares.unreadable,
    ...(deps.people.unreadable ? ["team-people.json"] : []), ...(starters.uncopied ? ["a copy of thread-starters.json"] : [])];
  const reading = <T>(name: string, read: () => T, none: T): T => {
    try { return read(); } catch { unread.push(name); return none; }
  };
  const moved = reading("team-move-ins.json", () => readRecords(join(deps.dataDir, "team-move-ins.json"), "bots"), {});
  const inboxes = reading(PERSON_INBOX_FILE, () => readRecords(join(deps.dataDir, PERSON_INBOX_FILE), "homes"), {});
  const onTeam = (person: string | undefined) => (person && deps.people.member(person) ? person : undefined);
  /** Made here: a chat moved in or restored from a backup carries the time it was made elsewhere. */
  const native = ({ bot, task }: Chat) => !Object.hasOwn(moved, bot.id) && task.createdAt >= bot.createdAt;
  const report = (action: string, counts: Record<string, unknown>, name: string) => {
    console.log(`conversation owners: ${action} ${JSON.stringify(counts)}`);
    deps.record({ category: "visibility", action, target: { kind: "conversation", name }, after: counts });
  };

  /** The person key, or the team's marker, the records prove; undefined when they prove none. */
  function proven(chat: Chat, ran: RoutineFileContents["runs"]): string | undefined {
    const { bot, task } = chat, share = shares.get(task.threadId);
    if (share) return onTeam(share.owner);
    const lines = deps.lines(task.threadId);
    const inbox = Object.entries(inboxes).find(([, home]) => home.threadId === task.threadId)?.[0];
    if (inbox) return lines.every((line) => !line.person || line.sender === inbox) ? onTeam(inbox) : undefined;
    const own = defaultBotPerson(bot);
    if (own && firstChat(chat)) return onTeam(personKey({ id: "", email: own }));
    if (ran.length) return lines[0]?.automated && ran.every((run) => run.triggerSource === "webhook" && run.eventSource !== "wait") ? CLOUD_NOBODY_KEY : undefined;
    if (task.botApi && !task.origin) return CLOUD_NOBODY_KEY;
    if (task.openedBy || task.routineRunId) return undefined;
    if (!own && firstChat(chat) && native(chat) && !lines.some((line) => line.helperIntro)) {
      const writers = new Set(lines.filter((line) => line.person).map((line) => line.sender));
      if (writers.size > 1 && !writers.has(undefined)) return CLOUD_NOBODY_KEY;
      if (!writers.size && lines.every((line) => greeting(line, chat))) return CLOUD_NOBODY_KEY;
    }
    return onTeam(onlyWriter(chat, lines));
  }

  /** Whether every version recorded who opened it. A bot left with nothing but routine runs gets a fresh conversation that
   * nobody opened, so one with no older conversation beside it proves nothing; a run somebody wrote in is not marked as one. */
  function hadEntry(chat: Chat): boolean {
    const { bot, task } = chat;
    if (shares.get(task.threadId)) return true;
    if (!native(chat)) return Object.hasOwn(moved, bot.id) && task.createdAt < bot.createdAt;
    if (opened(chat) || meetingWork(chat) || !startedByPerson(chat, deps.lines(task.threadId, FIRST_LINES))) return false;
    return bot.tasks!.some((older) => older.createdAt < task.createdAt && native({ bot, task: older }) && !older.routineRunId && !deps.lines(older.threadId, 1)[0]?.automated);
  }

  function restore(): void {
    const file = join(deps.dataDir, RESTORE_FILE), copy = readStarters(file);
    if (copy.state === "missing") return;
    if (copy.state === "unreadable") return report("owners.restore-unreadable", {}, RESTORE_FILE);
    let copied = 0;
    for (const chat of chats) if (native(chat) && copy.entries.has(chat.task.threadId)) copied = Math.max(copied, chat.task.createdAt);
    const back = chats.flatMap((chat): Array<[string, string]> => {
      const { threadId, createdAt } = chat.task, person = copy.entries.get(threadId);
      if (!isClosedKey(starters.get(threadId))) return [];
      if (person) return TEAMS.has(person) || onTeam(person) ? [[threadId, person]] : [];
      return copy.complete && native(chat) && createdAt < copied ? [[threadId, CLOUD_NOBODY_KEY]] : [];
    });
    let fileKept = !starters.settle(back);
    if (!fileKept) try { renameSync(file, join(deps.dataDir, `thread-starters.restored-${Date.now()}.json`)); } catch { fileKept = true; }
    report("owners.restore", { restored: back.length, closed: closedConversations(deps), ...(fileKept ? { fileKept } : {}) }, String(back.length));
  }

  const bare = chats.filter(({ task }) => !starters.get(task.threadId));
  let lost = entriesLost(starters.read, bare.length > 0 || store.botsUnreadable), owners: Array<[string, string]> = [], routines: RoutineFileContents["routines"] = [];
  if (lost) {
    try {
      // A member's own MausBot is made only on a Team Cloud: a workspace restored from a computer has none, and no file either.
      if (starters.read.state === "missing" && !unread.length) lost = store.bots.some((bot) => defaultBotPerson(bot)) && bare.some(hadEntry);
      if (lost && !unread.length) {
        const file = readRoutineFile(join(deps.dataDir, "routines.json"), Date.now());
        if (file.state === "unreadable") unread.push("routines.json");
        if (file.state === "ok") routines = file.routines.filter((routine) => routine.enabled);
        const runs = new Map<string, RoutineFileContents["runs"]>();
        for (const run of file.state === "ok" ? file.runs : []) if (run.threadId) runs.set(run.threadId, [...(runs.get(run.threadId) ?? []), run]);
        owners = bare.map((chat) => [chat.task.threadId, proven(chat, runs.get(chat.task.threadId) ?? []) ?? closedKey(chat.task.threadId)]);
      }
    } catch (error) {
      console.warn(`conversation owners: ${error instanceof Error ? error.message : String(error)}`);
      unread.push("the conversations");
    }
  }
  if (lost && unread.length) {
    starters.closeUnsaved(bare.map(({ task }) => task.threadId));
    return report("owners.waiting", { unreadable: unread, closed: bare.length }, unread.join(", "));
  }
  starters.settle(owners);
  try {
    const team = owners.filter(([, person]) => TEAMS.has(person)).length, closed = owners.filter(([, person]) => isClosedKey(person)).length;
    if (owners.length > team) {
      const paused = routines.filter((routine) => isClosedKey(deps.routines.home(routine) ?? undefined));
      const moving = routines.filter((routine) => !paused.includes(routine) && isClosedKey(starters.get(routine.resultsThreadId ?? "")) && deps.routines.reportsElsewhere(routine));
      report(closed ? "owners.close" : "owners.recover", { closed, team, givenToOnePerson: owners.length - team - closed, routinesPaused: paused.length, routinesNewResults: moving.length }, String(closed || owners.length));
    }
    if (!unread.length) restore();
  } catch (error) {
    console.warn(`conversation owners: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function closedConversations({ store, starters }: Pick<ConversationOwnersDeps, "store" | "starters">): number {
  return store.bots.reduce((sum, bot) => sum + (bot.tasks ?? []).filter((task) => isClosedKey(starters.get(task.threadId))).length, 0);
}
