import type { Routine, RoutineRun } from "../routines.ts";

type ArchiveTurn = { threadId: string; botId: string; generation: string };
type Request = { generation: string; generations: ReadonlySet<string>; automationRunId?: string; stopped?: boolean; personLine?: true };
type Run = Pick<RoutineRun, "id" | "threadId" | "botId" | "status" | "routineId" | "manual" | "triggerSource" | "createdAt" | "routineRevision" | "scriptArgsProvided" | "eventSource" | "webhookId">;

export function archiveOwner(turn: ArchiveTurn, request: Request | undefined, run: Run | undefined,
  routine: Pick<Routine, "id" | "updatedAt"> | undefined, writer: string | undefined, author: string | null): string | undefined {
  if (!request || request.stopped || request.personLine || request.generation !== turn.generation || !request.generations.has(turn.generation)) return;
  if (!run || run.id !== request.automationRunId || run.threadId !== turn.threadId || run.botId !== turn.botId || run.status !== "running") return;
  if (run.manual || run.eventSource || run.webhookId || run.scriptArgsProvided || (run.triggerSource !== "schedule" && run.triggerSource !== "startup")) return;
  // The recorded writer can change on edit. It must still be the person behind this run.
  if (!routine || routine.id !== run.routineId) return;
  if (run.routineRevision === undefined ? !(routine.updatedAt < run.createdAt) : routine.updatedAt !== run.routineRevision) return;
  return writer && writer === author ? writer : undefined;
}

export function ownersRoutine(routine: Readonly<Routine> | undefined,
  authors: ReturnType<typeof import("../cloud-lending.ts").createCloudRoutineAuthors> | null, owner: string | null | undefined): boolean {
  if (!routine || !authors || !owner) return false;
  return authors.authored(routine.id, routine) || (authors.writer(routine.id) === owner && !authors.recorded(routine.id));
}

export function ownerRun(run: RoutineRun | null | undefined, threadId: string, taskRun: string | undefined,
  authors: Pick<ReturnType<typeof import("../cloud-lending.ts").createCloudRoutineAuthors>, "authored"> | null | undefined,
  held: (id: string) => Readonly<Routine> | undefined): boolean {
  if (!run || run.threadId !== threadId || taskRun !== run.id || !authors) return false;
  const routine = held(run.routineId);
  return !!routine && authors.authored(run.routineId, {
    ...routine, prompt: run.prompt, target: run.target, botId: run.botId, groupId: run.groupId, attachments: run.attachments, runOn: run.runOn,
  }) === true;
}

export function automationReader(turn: ArchiveTurn, deps: {
  prepareAutomationRead(person: string, threadId: string, closeLine?: string): import("./archive-read.ts").ArchiveCommit | undefined;
  run(id: string): RoutineRun | null;
  request(id: string): Request | undefined;
  taskRun(bot: string, id: string): string | undefined;
  routine(id: string): Readonly<Routine> | undefined;
  writer(id: string): string | undefined;
  author(run: RoutineRun, threadId: string): string | null;
}) {
  return (threadId: string, closeLine?: string) => {
    const run = deps.run(turn.threadId);
    if (!run || deps.taskRun(turn.botId, turn.threadId) !== run.id) return;
    const person = archiveOwner(turn, deps.request(turn.threadId), run, deps.routine(run.routineId),
      deps.writer(run.routineId), deps.author(run, turn.threadId));
    if (person) return deps.prepareAutomationRead(person, threadId, closeLine);
  };
}
