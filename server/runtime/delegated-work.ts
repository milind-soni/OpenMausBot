import type { Assignment, DelegatedWorkSummary } from "./types.ts";
import type { RuntimeStore } from "./store.ts";

const isRequired = (a: Assignment): boolean => a.mode === "work" && a.reply !== "none";

const requestKey = (a: Assignment): string => JSON.stringify([
  a.brief, a.mode, a.assignee.botId, a.assignee.destination.threadId, a.assignee.destination.groupId ?? "",
]);

const terminal = (a: Assignment): boolean => a.status === "completed" || a.status === "failed" || a.status === "cancelled";

/** Summarizes required direct work, keeping only the latest attempt of each logical request. */
export function summarizeDelegated(children: readonly Assignment[]): DelegatedWorkSummary | undefined {
  const latest = new Map<string, Assignment>();
  for (const child of children) if (isRequired(child)) latest.set(requestKey(child), child);
  if (!latest.size) return undefined;
  let satisfied = 0, failed = 0, pending = 0;
  const failedIds: string[] = [];
  for (const child of latest.values()) {
    if (!terminal(child)) { pending += 1; continue; }
    const nested = child.delegatedWork?.outcome;
    if (child.status === "completed" && nested !== "failed" && nested !== "pending") { satisfied += 1; continue; }
    if (child.status === "completed" && nested === "pending") { pending += 1; continue; }
    failed += 1;
    failedIds.push(child.id);
  }
  return {
    outcome: failed > 0 ? "failed" : pending > 0 ? "pending" : "satisfied",
    required: latest.size, satisfied, failed, pending, failedIds,
  };
}

/** The summary for a node, using stored summaries when present and reading older rows recursively otherwise. */
export function summarizeNode(
  id: string,
  childrenOf: (id: string) => readonly Assignment[],
  memo: Map<string, DelegatedWorkSummary | undefined> = new Map(),
): DelegatedWorkSummary | undefined {
  if (memo.has(id)) return memo.get(id);
  const children = childrenOf(id).map((child) => {
    if (child.delegatedWork) return child;
    const delegatedWork = summarizeNode(child.id, childrenOf, memo);
    return delegatedWork ? { ...child, delegatedWork } : child;
  });
  const summary = summarizeDelegated(children);
  memo.set(id, summary);
  return summary;
}

export function delegatedStatus(
  store: Pick<RuntimeStore, "get" | "children">,
  id: string,
  children: readonly Assignment[],
): { assignment: Assignment; children: Assignment[] } | undefined {
  const assignment = store.get(id);
  if (!assignment) return undefined;
  const memo = new Map<string, DelegatedWorkSummary | undefined>();
  const withDelegated = (row: Assignment): Assignment => {
    if (row.delegatedWork) return row;
    const delegatedWork = summarizeNode(row.id, (nodeId) => store.children(nodeId), memo);
    return delegatedWork ? { ...row, delegatedWork } : row;
  };
  const hydratedChildren = children.map(withDelegated);
  const hydratedAssignment = assignment.delegatedWork ? assignment : (() => {
    const delegatedWork = summarizeDelegated(hydratedChildren);
    return delegatedWork ? { ...assignment, delegatedWork } : assignment;
  })();
  return { assignment: hydratedAssignment, children: hydratedChildren };
}

function refreshDelegated(
  store: Pick<RuntimeStore, "get" | "children" | "update">,
  id: string,
  changed?: (row: Assignment) => void,
): boolean {
  const node = store.get(id);
  if (!node) return false;
  const next = summarizeNode(id, (nodeId) => store.children(nodeId));
  if (JSON.stringify(node.delegatedWork ?? null) === JSON.stringify(next ?? null)) return false;
  if (next) node.delegatedWork = next; else delete node.delegatedWork;
  store.update(node);
  changed?.(node);
  return true;
}

/** Refreshes a node and walks upward while an ancestor's summary changes. */
export function refreshDelegatedChain(
  store: Pick<RuntimeStore, "get" | "children" | "update">,
  id: string,
  changed?: (row: Assignment) => void,
): void {
  let current: string | undefined = id;
  let force = true;
  for (let hops = 0; current && hops < 16; hops++) {
    const updated = refreshDelegated(store, current, changed);
    if (!force && !updated) break;
    force = false;
    current = store.get(current)?.parentId;
  }
}
