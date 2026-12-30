import { parentPort } from "node:worker_threads";

import { indexSessionForSearch, type SessionIndexItemResult } from "./agent-sessions/index-entry.ts";
import { createDefaultAgentSessionRegistry } from "./agent-sessions/providers/built-in.ts";
import type { DiscoveredSession } from "./agent-sessions/provider.ts";
import type { AgentSessionAgent, AgentSessionSummaryDraft } from "./agent-sessions/types.ts";

const registry = createDefaultAgentSessionRegistry();

export type WorkerSyncItemResult = SessionIndexItemResult;

export type WorkerRequest =
  | {
    id: number;
    kind: "sync-batch";
    agent: AgentSessionAgent;
    home: string;
    entries: DiscoveredSession[];
  }
  | {
    id: number;
    kind: "summary-batch";
    agent: AgentSessionAgent;
    home: string;
    entries: DiscoveredSession[];
  };

export type WorkerReply =
  | { id: number; kind: "sync-batch"; results: WorkerSyncItemResult[] }
  | { id: number; kind: "summary-batch"; summaries: Array<AgentSessionSummaryDraft | null> }
  | { id: number; failed: true };

async function runSyncBatch(
  agent: AgentSessionAgent,
  home: string,
  entries: readonly DiscoveredSession[],
): Promise<WorkerSyncItemResult[]> {
  const provider = registry.get(agent);
  if (!provider) return entries.map((entry) => ({ kind: "unreadable", id: entry.id }));
  const results: WorkerSyncItemResult[] = [];
  for (const entry of entries) {
    results.push(await indexSessionForSearch(provider, home, entry));
  }
  return results;
}

async function runSummaryBatch(
  agent: AgentSessionAgent,
  home: string,
  entries: readonly DiscoveredSession[],
): Promise<Array<AgentSessionSummaryDraft | null>> {
  const provider = registry.get(agent);
  if (!provider) return entries.map(() => null);
  return Promise.all(entries.map((entry) => provider.readSummary(home, entry)));
}

parentPort!.on("message", (request: WorkerRequest) => {
  const handle = request.kind === "sync-batch"
    ? runSyncBatch(request.agent, request.home, request.entries).then((results): WorkerReply => ({ id: request.id, kind: "sync-batch", results }))
    : runSummaryBatch(request.agent, request.home, request.entries).then((summaries): WorkerReply => ({ id: request.id, kind: "summary-batch", summaries }));

  handle.then(
    (reply) => parentPort!.postMessage(reply),
    () => parentPort!.postMessage({ id: request.id, failed: true } satisfies WorkerReply),
  );
});
