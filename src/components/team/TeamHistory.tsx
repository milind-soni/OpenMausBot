import { useEffect, useState } from "react";

import type { ActivityEntry } from "@/lib/activity";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import type { TeamPerson } from "@/state/team-people";
import { historyLines } from "./history-lines";
import { FailedLine, Folded, Opened, OpensRow } from "./TeamPageRow";

export function TeamHistory({ people }: { people: readonly TeamPerson[] }) {
  const bots = useStoreSelector((state) => state.bots);
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<ActivityEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setFailed(false);
    void api<{ entries?: ActivityEntry[] }>("/api/admin-activity", { background: true })
      .then((answer) => { if (current) setEntries(answer.entries ?? []); }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [open, asked]);
  const lines = entries ? historyLines(entries, people, bots) : null;
  return (
    <>
      <OpensRow name={t("teamHome.history")} data-team-history="" open={open} onPress={() => setOpen(!open)} />
      {open && (lines || failed) && <Opened>
        {lines && <Folded all={lines} most={30} shown={24} flush>
          {(line) => (
            <div key={line.key} data-team-history-line="" className="flex items-baseline gap-3 px-[9px] py-1.5">
              <span className="min-w-0 flex-1 break-words text-[14px] leading-5 text-ink-secondary">{line.text}</span>
              <span className="shrink-0 text-[14px] leading-5 tabular-nums text-ink-tertiary">{line.when}</span>
            </div>
          )}
        </Folded>}
        {lines?.length === 0 && <p className="px-[9px] text-[14px] leading-9 text-ink-tertiary">{t("teamHome.history.none")}</p>}
        <FailedLine failure={lines ? null : { text: t("teamHome.history.failed"), again: () => setAsked((count) => count + 1) }} className="py-2" />
      </Opened>}
    </>
  );
}
