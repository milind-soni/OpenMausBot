// Whose words are behind a bot's turn, read only from the harness's records, never from model text. What the turn may
// change for people is held to every one of them (server/profile-edit-right.ts, server/host/group-makers.ts).
// Security invariants: an empty answer is a turn no known person is behind, and allows nothing. A routine's run is its
// author's, unless an outside event started it or gave it its input. Work handed on is that of whoever was behind the
// turn that handed it on, never of whoever last wrote where it lands.
import { readFileSync } from "node:fs";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { answeredByPerson } from "../cloud-lending.ts";
import type { HandoffView } from "../coordinator.ts";
import type { RoutineRun } from "../routines.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { onlyTheirs, type DirectRequest, type HandedRun, type RoomRun } from "./acting-person.ts";
import { outsideEvent } from "./outside-lineage.ts";

const PERSON = /^p_[\w-]{22}$/;
/** As long as the coordinator keeps finished work, and no more entries than a busy team hands on in that time. */
const KEEP_MS = 30 * 24 * 60 * 60_000;
const MAX_ENTRIES = 20_000;
const fileSchema = z.object({ version: z.literal(1), work: z.record(z.string(), z.object({ people: z.array(z.string().regex(PERSON)).min(1), at: z.number() })) });

type Line = Pick<WireMessage, "id" | "at" | "role" | "peerAsk" | "aside" | "automated" | "via" | "queueId" | "sender" | "steered" | "relayed" | "card">;
type Request = DirectRequest & { automationRunId?: string };
type Run = RoomRun & { handedFor?: HandedRun; roomSourceId?: string; routineRunId?: string; goalRun?: { runId: string } };
type Work = Pick<HandoffView, "id" | "rootId" | "parentId" | "goalRunId" | "sourceMessageId">;
export type Turn = { threadId: string; generation: string };

export interface TurnPeopleDeps {
  /** Kept across a restart with the handed-on work itself. */
  file: string;
  messages(threadId: string): readonly Line[];
  room(threadId: string): boolean;
  direct(threadId: string): Request | undefined;
  roomRun(generation: string): Run | undefined;
  /** The coordinator's record of the work this turn does. */
  work(generation: string): Work | undefined;
  routineRun(runId: string): Pick<RoutineRun, "routineId" | "triggerSource" | "eventSource" | "waitSetBy" | "scriptArgsProvided"> | undefined;
  /** The person a routine is the work of, else null. */
  author(routineId: string): string | null;
  /** The person a conversation is private to, else null. */
  privateTo(threadId: string): string | null;
  now?: () => number;
}

/** The window a turn's own request line opens: who has written from that line onwards, and whether the line names no
 * sender and nobody joined it, which is the server's own person. Null when the turn has no request line of its own. */
export function turnWriterWindow(deps: Pick<TurnPeopleDeps, "messages" | "room" | "direct" | "roomRun">, { threadId, generation }: Turn): { unnamed: boolean; writers: Array<string | null> } | null {
  const thread = deps.messages(threadId);
  let messageId: string | undefined;
  if (deps.room(threadId)) {
    const run = deps.roomRun(generation);
    if (!run || run.cancelled) return null;
    messageId = run.requestMessageId;
  } else {
    const request = deps.direct(threadId);
    if (!request || request.stopped || !request.generations.has(generation) || request.automation !== undefined) return null;
    messageId = request.messageId;
  }
  const line = messageId ? thread.find((message) => message.id === messageId) : undefined;
  if (!line || line.role !== "user") return null;
  const unnamed = !line.sender?.id && !line.peerAsk && line.steered !== true && line.relayed !== true && onlyTheirs(thread, "", line.at);
  return { unnamed, writers: writersSince(thread, line.at) };
}

function writersSince(thread: readonly Line[], since: number, except?: string): Array<string | null> {
  return [...new Set(thread.filter((line) => line.at >= since && line.id !== except && line.role === "user" && !line.peerAsk && !line.aside).map((line) => line.sender?.id ?? null))];
}

/** Someone who answered one of the turn's cards put words in it too. */
function answerersSince(thread: readonly Line[], since: number): Array<string | null> {
  return thread.flatMap(({ at, card }) => (at >= since && answeredByPerson(card) && card?.answeredBy?.kind === "session" ? [card.answeredBy.person ?? null] : []));
}

const personsOwn = (line: Line | undefined): line is Line => line?.role === "user" && !line.peerAsk && !line.automated && line.via !== "api" && Boolean(line.sender?.id);

export function createTurnPeople(deps: TurnPeopleDeps) {
  const now = deps.now ?? Date.now;
  const handed = new Map<string, { people: string[]; at: number }>();
  try {
    for (const [id, entry] of Object.entries(fileSchema.parse(JSON.parse(readFileSync(deps.file, "utf8"))).work)) handed.set(id, entry);
  } catch {
    // none yet, or unreadable: work handed on before now is nobody's
  }

  const authorOf = (runId: string, threadId: string): string | null => {
    const run = deps.routineRun(runId);
    if (!run || outsideEvent(run) || run.scriptArgsProvided) return null;
    return run.eventSource === "wait" ? deps.privateTo(threadId) : deps.author(run.routineId);
  };

  /** Everyone whose words this turn works on; `null` stands for a line that names nobody. */
  function behind({ threadId, generation }: Turn): Array<string | null> {
    const thread = deps.messages(threadId), work = deps.work(generation);
    const run = deps.room(threadId) ? deps.roomRun(generation) : undefined;
    const request = run ? undefined : deps.direct(threadId);
    if (run ? run.cancelled : !request || request.stopped || !request.generations.has(generation)) return [];
    const lineId = run ? run.requestMessageId ?? run.roomSourceId : request?.messageId ?? work?.sourceMessageId;
    const line = lineId ? thread.find((message) => message.id === lineId) : undefined;
    const joined = (since: number, except = lineId) => [...writersSince(thread, since, except), ...answerersSince(thread, since)];
    if (request?.automation === undefined && personsOwn(line)) {
      const queued = new Set(run?.queuedQueueIds ?? []);
      return [...new Set(joined(thread.reduce((first, message) => (message.queueId !== undefined && queued.has(message.queueId) ? Math.min(first, message.at) : first), line.at), ""))];
    }
    const kept = work && handed.get(work.id);
    if (kept) return [...new Set([...kept.people, ...joined(kept.at)])];
    const runId = run ? run.routineRunId ?? run.goalRun?.runId ?? work?.goalRunId : request?.automationRunId ?? work?.goalRunId;
    if (runId) {
      const author = authorOf(runId, threadId);
      return author ? [...new Set([author, ...(line ? joined(line.at) : [])])] : [];
    }
    const person = run ? run.handedFor?.person : request?.origin?.kind === "user" ? request.origin.person : undefined;
    if (person) return [...new Set([person, ...joined(line?.at ?? 0)])];
    if (request?.automation !== undefined || work?.parentId) return [];
    // A step that carries on after a restart names no line: the person's only in the chat that is theirs alone.
    const own = line ? null : deps.privateTo(threadId);
    return own ? [own] : [];
  }

  return {
    behind,
    /** The one person this turn works for, so what it makes for them is theirs; null for several, or for nobody. */
    author(turn: Turn): string | null {
      const people = behind(turn);
      return people.length === 1 ? people[0]! : null;
    },
    /** Records whose the work is that this turn hands on, and the turn's own root, which a restart may run again. */
    handOn(turn: Turn, work: Pick<Work, "id" | "rootId">): void {
      const people = behind(turn);
      if (!people.length || !people.every((person): person is string => person !== null)) return;
      const at = now(), own = deps.work(turn.generation)?.id ?? turn.generation;
      for (const id of new Set([work.id, ...(own === work.rootId ? [own] : [])])) if (!handed.has(id)) handed.set(id, { people, at });
      for (const [id, entry] of handed) if (at - entry.at > KEEP_MS || handed.size > MAX_ENTRIES) handed.delete(id);
      try {
        writeFileAtomic(deps.file, `${JSON.stringify({ version: 1, work: Object.fromEntries(handed) })}\n`, { mode: 0o600 });
      } catch (error) {
        console.warn(`handed-on work: could not save ${deps.file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
