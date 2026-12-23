import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { CliUpdateRow, CliUpdatesAnswer } from "../../shared/cli-update";
import { unlessRefused } from "@/lib/admin-scope";
import { api } from "@/state/store";
import { useStoreActions } from "@/state/store-select";

/** How often an update under way is read again. */
export const CLI_UPDATE_POLL_MS = 2_000;
/** How long "Updated to" stays before the row goes away. */
export const CLI_UPDATED_SHOWN_MS = 8_000;
/** How often the list is read again in the background; the server asks npm at most every six hours. */
export const CLI_UPDATE_REREAD_MS = 60 * 60_000;

interface CliUpdates {
  rows: CliUpdateRow[];
  start(key: string): void;
}

export const CliUpdatesContext = createContext<CliUpdates | null>(null);

const ROUTE = "/api/updates/clis";

export function CliUpdatesProvider({ children }: { children: ReactNode }) {
  const parent = useContext(CliUpdatesContext);
  return parent ? <>{children}</> : <UpdateState>{children}</UpdateState>;
}

function UpdateState({ children }: { children: ReactNode }) {
  const { refreshInstances } = useStoreActions();
  const [rows, setRows] = useState<CliUpdateRow[]>([]);
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const states = useRef(new Map<string, CliUpdateRow["state"]>());
  const clearing = useRef(new Map<string, number>());
  useEffect(() => () => { for (const timer of clearing.current.values()) window.clearTimeout(timer); }, []);

  const revision = useRef(0);
  const pending = useRef(new Set<string>());
  const read = useCallback((fresh: boolean) => {
    const id = ++revision.current;
    void unlessRefused(ROUTE, () => api<CliUpdatesAnswer>(`${ROUTE}${fresh ? "?fresh=1" : ""}`, { background: !fresh }), { clis: [] })
      .then((answer) => {
        if (id === revision.current && !pending.current.size) setRows(Array.isArray(answer?.clis) ? answer.clis : []);
      }, () => {});
  }, []);

  useEffect(() => {
    read(true);
    const timer = window.setInterval(() => read(false), CLI_UPDATE_REREAD_MS);
    return () => window.clearInterval(timer);
  }, [read]);

  const updating = rows.some((row) => row.state === "waiting" || row.state === "updating");
  useEffect(() => {
    if (!updating) return;
    const timer = window.setInterval(() => read(false), CLI_UPDATE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [updating, read]);

  useEffect(() => {
    const running = (state: CliUpdateRow["state"] | undefined) => state === "waiting" || state === "updating";
    let ended = false;
    for (const row of rows) {
      if (running(states.current.get(row.key)) && !running(row.state)) ended = true;
      const shown = `${row.key}@${row.version ?? row.latest}`;
      if (row.state === "updated" && !clearing.current.has(shown)) {
        clearing.current.set(shown, window.setTimeout(() => setGone((now) => new Set(now).add(shown)), CLI_UPDATED_SHOWN_MS));
      }
    }
    for (const [key, before] of states.current) if (running(before) && !rows.some((row) => row.key === key)) ended = true;
    states.current = new Map(rows.map((row) => [row.key, row.state]));
    if (ended) void Promise.resolve(refreshInstances()).catch(() => {});
  }, [rows, refreshInstances]);

  const start = useCallback((key: string) => {
    if (pending.current.has(key)) return;
    pending.current.add(key);
    revision.current++;
    setRows((now) => now.map((row) => row.key === key ? { ...row, state: "waiting" } : row));
    api<{ cli: CliUpdateRow }>(`${ROUTE}/${encodeURIComponent(key)}`, { method: "POST", body: "{}" })
      .then(({ cli }) => setRows((now) => now.map((row) => row.key === key ? cli : row)))
      .catch((cause: unknown) => setRows((now) => now.map((row) => row.key === key
        ? { ...row, state: "failed", reason: cause instanceof Error ? cause.message : String(cause) } : row)))
      .finally(() => { pending.current.delete(key); revision.current++; });
  }, []);

  const shown = rows.filter((row) => !(row.state === "updated" && gone.has(`${row.key}@${row.version ?? row.latest}`)));
  return <CliUpdatesContext.Provider value={{ rows: shown, start }}>{children}</CliUpdatesContext.Provider>;
}
