import { Check, ChevronRight, GitBranch, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { SubagentEntry, SubagentRecord, SubagentStatus } from "../../shared/subagents";
import { api } from "@/state/api";
import { formatElapsed } from "@/lib/working-time";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { useAdvancedMode } from "@/lib/interface-mode";
import { WorkingDots, WorkingTimer } from "./WorkingIndicator";

export type SubagentRow = SubagentRecord & { messageId?: string };

export function subagentCounts(agents: readonly SubagentRecord[]) {
  const running = agents.filter((agent) => agent.status === "running").length;
  const failed = agents.filter((agent) => agent.status === "failed").length;
  return { total: agents.length, running, failed, settled: agents.length - running };
}

const statusText = (status: SubagentStatus) => t(status === "running" ? "subagents.running" : status === "done" ? "subagents.done" : "subagents.failed");

function StatusIcon({ status }: { status: SubagentStatus }) {
  if (status === "running") return <WorkingDots size={3.5} />;
  return status === "done" ? <Check size={13} className="text-success" aria-hidden="true" /> : <X size={13} className="text-danger" aria-hidden="true" />;
}

type LoadedEntries = { state: "idle" | "loading" | "done" | "failed"; entries?: readonly SubagentEntry[]; omittedEntries?: number };

/** Full subagent activity omitted from conversation pages, fetched when the record is opened. */
function useSubagentEntries(active: boolean, threadId: string | undefined, agent: SubagentRow): LoadedEntries {
  const omitted = agent.entries.length === 0 && (agent.entryCount ?? 0) > 0;
  const url = active && omitted && threadId && agent.messageId
    ? `/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(agent.messageId)}/subagent`
    : undefined;
  const [loaded, setLoaded] = useState<LoadedEntries & { url?: string }>({ state: "idle" });
  const refresh = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!url) return;
    const abort = new AbortController();
    let running = false;
    let queued = false;
    // Apply each response, coalescing any updates during the read into one follow-up.
    async function read(path: string) {
      if (running) { queued = true; return; }
      running = true;
      do {
        queued = false;
        setLoaded(previous => ({ ...(previous.url === path ? previous : {}), state: "loading", url: path }));
        try {
          const body = await api<{ entries: SubagentEntry[]; omittedEntries?: number }>(path, { signal: abort.signal });
          if (!abort.signal.aborted) setLoaded({ state: "done", url: path, entries: body.entries, omittedEntries: body.omittedEntries });
        } catch {
          if (!abort.signal.aborted) setLoaded(previous => ({ ...previous, state: "failed" }));
        }
      } while (queued && !abort.signal.aborted);
      running = false;
    }
    refresh.current = () => void read(url);
    return () => { refresh.current = null; abort.abort(); };
  }, [url]);
  useEffect(() => {
    refresh.current?.();
  }, [url, agent.entryCount, agent.entryRevision, agent.omittedEntries, agent.status]);
  return url && loaded.url === url ? loaded : { state: "idle" };
}

function SubagentRecordRow({ agent, advanced, threadId }: { agent: SubagentRow; advanced: boolean; threadId?: string }) {
  const [expanded, setExpanded] = useState(false);
  const status = statusText(agent.status);
  const fetched = useSubagentEntries(expanded, threadId, agent);
  const entries = agent.entries.length > 0 ? agent.entries : (fetched.entries ?? agent.entries);
  const omittedEntries = fetched.omittedEntries ?? agent.omittedEntries;
  return (
    <details
      data-testid="subagent-record"
      data-status={agent.status}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
      className="group/agent rounded-lg bg-inset"
    >
      <summary
        aria-label={t("subagents.details", { description: agent.description, status })}
        className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px] hover:bg-ink/[0.06] focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden"
      >
        <span className="shrink-0" aria-hidden="true"><StatusIcon status={agent.status} /></span>
        <span className={cn("min-w-0 flex-1 truncate font-medium", agent.status === "failed" ? "text-danger" : "text-ink")}>{agent.description}</span>
        {agent.subagentType && <span className="shrink-0 text-[12px] text-ink-secondary">{agent.subagentType}</span>}
        <span className="shrink-0 text-[12px] tabular-nums text-ink-secondary">
          {agent.status === "running" ? <WorkingTimer since={agent.startedAt} /> : formatElapsed((agent.completedAt ?? agent.startedAt) - agent.startedAt)}
        </span>
        <ChevronRight size={12} className="shrink-0 transition-transform motion-reduce:transition-none group-open/agent:rotate-90" aria-hidden="true" />
      </summary>
      {expanded && (
        <div className="space-y-3 border-t border-hairline/40 p-2.5 text-[13px] text-ink-secondary">
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[12px]">
            <span>{status}</span>
            {advanced && agent.model && <span>{agent.model}</span>}
            {advanced && agent.usage && <span className="tabular-nums">{t("subagents.tokens", { input: agent.usage.input, output: agent.usage.output })}</span>}
          </div>
          {agent.prompt && <section>
            <h4 className="mb-1 text-[12px] font-medium">{t("subagents.prompt")}</h4>
            <pre dir="auto" className="max-h-52 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-ink">{agent.prompt}</pre>
          </section>}
          {(omittedEntries ?? 0) > 0 && <p className="text-[12px]">{t("subagents.omitted", { count: omittedEntries! })}</p>}
          {entries.length > 0 && <section data-testid="subagent-entries" className="space-y-2">
            <h4 className="mb-1 text-[12px] font-medium">{t("subagents.activity")}</h4>
            {entries.map((entry, index) => entry.kind === "text" ? (
              <p key={index} dir="auto" className="whitespace-pre-wrap break-words text-ink">{entry.text}</p>
            ) : (
              <div key={entry.itemId} data-testid="subagent-tool" className="space-y-1 border-s-2 border-hairline ps-2">
                <div className="flex items-center gap-2 font-medium text-ink">
                  <span>{entry.name ?? "tool"}</span>
                  {entry.ok !== undefined && <span className={entry.ok ? "text-success" : "text-danger"}>{statusText(entry.ok ? "done" : "failed")}</span>}
                </div>
                {entry.input && <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">{entry.input}</pre>}
                {entry.output && <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">{entry.output}</pre>}
              </div>
            ))}
          </section>}
          {(fetched.state === "loading" || fetched.state === "failed") && <p className="text-[12px]" role="status">{t(fetched.state === "loading" ? "subagents.loading" : "subagents.loadFailed")}</p>}
          {agent.liveText && <p dir="auto" aria-live="polite" data-testid="subagent-live-text" className="whitespace-pre-wrap break-words text-ink">{agent.liveText}</p>}
          {!entries.length && fetched.state === "idle" && !agent.liveText && agent.status === "running" && <p className="text-[12px]">{t("subagents.noActivity")}</p>}
          {agent.output && <section>
            <h4 className="mb-1 text-[12px] font-medium">{t("subagents.finalReport")}</h4>
            <pre dir="auto" className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-ink">{agent.output}</pre>
          </section>}
        </div>
      )}
    </details>
  );
}

export function SubagentList({ agents, threadId }: { agents: readonly SubagentRow[]; threadId?: string }) {
  const advanced = useAdvancedMode();
  if (!agents.length) return null;
  return (
    <div data-testid="subagent-list" className="space-y-2">
      {agents.map((agent) => <SubagentRecordRow key={agent.agentId} agent={agent} advanced={advanced} threadId={threadId} />)}
    </div>
  );
}

export function SubagentMark({ agents }: { agents: readonly SubagentRecord[] }) {
  const counts = subagentCounts(agents);
  if (!counts.total) return null;
  const label = t("subagents.badge", { done: counts.settled, total: counts.total });
  return (
    <span data-testid="subagent-mark" role="status" aria-label={label} title={label} className="inline-flex shrink-0 items-center gap-1 text-[12px] tabular-nums text-ink-secondary">
      <GitBranch size={12} aria-hidden="true" />{counts.running ? `${counts.settled}/${counts.total}` : counts.total}
    </span>
  );
}
