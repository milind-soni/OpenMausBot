import type { BoardFileRef, BoardItem, BoardTarget, BoardItemPatchBody } from "../../shared/board.ts";
import { applyMove, BoardError, boardResult, startState } from "./state.ts";

export interface WorkAction {
  action: NonNullable<BoardItemPatchBody["action"]>;
  actor: { person: string; name: string; admin: boolean };
  expectedAt: number;
  result?: string;
  file?: BoardFileRef;
  target?: BoardTarget;
  dueAt?: number;
}

function conflict(message = "This work changed. Check the latest update and try again."): never {
  throw new BoardError(409, "board_bad_move", message);
}

function required(value?: string) {
  const text = boardResult(value);
  if (!text) throw new BoardError(400, "board_bad_input", "Include a result or feedback.");
  return text;
}

function address(item: BoardItem, target: BoardTarget): BoardItem {
  const { forPerson: _person, forBotId: _bot, forDepartment: _department, ...rest } = item;
  return target.kind === "bot" ? { ...rest, forBotId: target.id } : { ...rest, forPerson: { key: target.key, name: target.name } };
}

export function submitDelivery(done: BoardItem, by: string, at: number, file?: BoardFileRef): BoardItem {
  const flow = done.handoff!;
  const deliveries = [...flow.deliveries, { by, at, text: done.result ?? "", ...(file ? { file } : {}) }];
  if (!flow.review) return { ...done, handoff: { ...flow, deliveries } };
  const { result: _result, ...item } = done;
  const reviewer = done.createdBy;
  return address({ ...item, state: "ready", handoff: { ...flow, deliveries, phase: "review" } },
    { kind: "person", key: reviewer.id, name: reviewer.name });
}

export function applyHandoff(item: BoardItem, change: WorkAction, items: readonly BoardItem[], at: number): BoardItem {
  const { actor, action, target, result } = change;
  if (change.expectedAt !== item.updatedAt) conflict();
  const manager = actor.admin || (item.createdBy.kind === "person" && item.createdBy.id === actor.person);
  const flow = item.handoff;
  const owner = flow?.target.kind === "person" && flow.target.key === actor.person;
  const asPerson = { kind: "person" as const, person: actor.person };
  if (!(action === "accept" || action === "submit" ? owner : manager)) {
    throw new BoardError(403, "board_bad_move", "Only the assigned person or the designated reviewer can do that.");
  }
  if (action === "assign" && target) {
    if (!["ready", "waiting", "failed", "cancelled"].includes(item.state) || (item.state === "ready" && flow?.phase === "review")) conflict();
    const { result: _result, laterCount: _laterCount, ...rest } = item;
    return address({ ...rest, attempts: 0, state: startState(item, items), handoff: {
      phase: "assigned", target, dueAt: change.dueAt, review: flow?.review ?? false, deliveries: flow?.deliveries ?? [],
    } }, target);
  }
  if (action === "cancel") return applyMove(item, { move: "cancel" }, asPerson, items, at);
  if (action === "reopen") {
    const reopened = applyMove(item, { move: "reopen" }, asPerson, items, at);
    return flow ? address({ ...reopened, handoff: { ...flow, phase: "assigned" } }, flow.target) : reopened;
  }
  if (!flow || item.state !== "ready") conflict();
  if (action === "accept" && (flow.phase === "assigned" || flow.phase === "returned")) {
    return { ...item, handoff: { ...flow, phase: "accepted" } };
  }
  if (action === "submit" && flow.phase !== "review") {
    return submitDelivery(applyMove(item, { move: "done", result: required(result) }, asPerson, items, at), actor.name, at, change.file);
  }
  const last = flow.deliveries.at(-1);
  if (flow.phase !== "review" || !last || (action !== "approve" && action !== "return")) conflict();
  const feedback = action === "return" ? required(result) : undefined;
  const deliveries = [...flow.deliveries.slice(0, -1), { ...last, reviewer: actor.name, feedback }];
  const assigned = address(item, flow.target);
  if (action === "return") return { ...assigned, attempts: 0, laterCount: 0, handoff: { ...flow, phase: "returned", deliveries } };
  const done = applyMove(assigned, { move: "done", result: last.text }, asPerson, items, at);
  return { ...done, handoff: { ...flow, phase: "approved", deliveries } };
}
