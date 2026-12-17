import { composeEnvelope } from "./envelope.ts";
import { awaitingReview, readyReviews, resultReady, reviewsIndependently } from "./independent-review.ts";
import type { RuntimeStore } from "./store.ts";
import { asking, awaited, isTerminal, restartNote } from "./tree.ts";
import type { Assignment, EnvelopeNames, RunInput, TurnRunner } from "./types.ts";

export function prepareDispatch(
  n: Assignment, parent: Assignment | undefined, resumed: boolean, now: number, store: RuntimeStore,
  namesOf: (node: Assignment, parent: Assignment | undefined) => EnvelopeNames, validate: TurnRunner["validate"],
) {
  let reviewingReports: string[] | undefined;
  if (n.pendingAmendments?.length) {
    n.amendments = [...n.amendments ?? [], ...n.pendingAmendments];
    delete n.pendingAmendments;
  }
  const children = store.children(n.id);
  const work = awaited(children);
  const independent = reviewsIndependently(n, work);
  const activeReports = n.reviewingReports;
  // The regular joined review re-reads its results; independent reviews get only their own reports.
  const settled = independent
    ? activeReports ? work.filter(c => activeReports.includes(c.id) && isTerminal(c)) : resumed ? readyReviews(work) : []
    : work.filter(isTerminal);
  if (independent && settled.length) reviewingReports = settled.map(child => child.id);
  const selected = new Set(reviewingReports);
  const ids = new Set(children.map(c => c.id));
  const inbox = store.inbox({ threadId: n.assignee.destination.threadId }, true).filter(i => ids.has(i.assignmentId));
  const fresh = new Set(inbox.filter(i => i.kind === "needs_input").map(i => i.assignmentId));
  const again = new Set(n.restart === "rerun" ? n.carrying : undefined);
  const asked = awaited(children).filter(c => asking(c) && (fresh.has(c.id) || again.has(c.id)));
  const interruption = resumed && n.restart !== "rerun" && asked.length > 0;
  const names = namesOf(n, parent);
  const turn: RunInput["turn"] = resumed ? "resume" : n.restart === "rerun" ? "rerun" : n.answer !== undefined ? "answered"
    : n.continuation ? "continued" : "first";
  const reported = turn === "resume" || reviewingReports ? settled : [];
  for (const child of reported) {
    const withheld = validate(child, n);
    child.delivered = { at: now, ...(withheld ? { withheld } : {}) };
  }
  const input: RunInput = {
    turn,
    resumed: turn !== "first",
    restartNote: interruption ? "" : restartNote(n, children, child => namesOf(child, n).assignee),
    envelope: composeEnvelope(n, names, parent),
    ...(n.answer !== undefined ? { answer: n.answer } : {}),
    ...(n.continuation ? { continuation: { note: n.continuation.note, ...(n.continuation.handoffPath ? { handoffPath: n.continuation.handoffPath } : {}) } } : {}),
    ...(settled.length ? { settled } : {}),
    ...(independent && (resumed || activeReports) ? {
      independentReview: { morePending: work.some(c => !resultReady(c) || awaitingReview(c) && !selected.has(c.id)) },
    } : {}),
    ...(asked.length ? { asked } : {}),
    level: n.level, mode: n.mode,
  };
  const delivered = inbox.filter(i => !independent || i.kind === "needs_input" || selected.has(i.assignmentId)
    || work.some(c => c.id === i.assignmentId && !awaitingReview(c))).map(i => i.id);
  const carrying = asked.map(c => c.id);
  const carried = new Set(settled.map(c => c.id));
  return { input, delivered, carrying, carried, reported, interruption, reviewingReports };
}
