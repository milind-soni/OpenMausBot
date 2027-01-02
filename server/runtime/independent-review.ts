import { isTerminal } from "./tree.ts";
import type { Assignment } from "./types.ts";

function independentWork(a: Assignment): boolean {
  return a.independent === true && a.mode === "work" && a.reply === "resume" && a.fanOut === undefined
    && a.assignee.destination.groupId === undefined;
}

export function reviewsIndependently(a: Assignment, work: readonly Assignment[]): boolean {
  return a.parentId === undefined && a.assignee.destination.groupId === undefined && a.origin.kind === "person"
    && a.requester.kind === "person" && a.requester.chief === true && a.reply === "resume" && a.goalRunId === undefined
    && work.some(independentWork);
}

export const resultReady = (a: Assignment): boolean => isTerminal(a) && a.reportedAt !== undefined;
export const awaitingReview = (a: Assignment): boolean => a.delivered === undefined && !(a.status === "completed" && (a.statusOnly || a.humanIntervened));
export function readyReviews(work: readonly Assignment[]): Assignment[] {
  const ready = work.filter(a => resultReady(a) && awaitingReview(a));
  const first = ready.find(independentWork);
  return first ? [first] : work.every(resultReady) ? ready : [];
}
