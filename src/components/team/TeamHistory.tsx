import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";

import type { ActivityEntry } from "@/lib/activity";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import type { TeamPerson } from "@/state/team-people";
import { ROW_NAME } from "./look";
import { historyLines } from "./team-page-data";
import { FailedLine, Folded, PageRow } from "./TeamPageRow";

/** What people changed on the team, under its own row once it is asked for. */
export function TeamHistory({ people }: { people: readonly TeamPerson[] }) {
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
  const lines = entries ? historyLines(entries, people) : null;
  return (
    <>
      <PageRow name={t("teamHome.history")} data-team-history="" expanded={open} onPress={() => setOpen(!open)}
        end={<ChevronDown size={16} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform motion-reduce:transition-none", open && "rotate-180")} />} />
      {open && <div className="min-h-9">
        {lines && <Folded all={lines} most={30} shown={24}>
          {(line) => (
            <div key={line.key} data-team-history-line="" className="flex min-h-8 items-baseline gap-3 px-[9px]">
              <span dir="auto" title={line.text} className={cn(ROW_NAME, "flex-1 text-[14px] text-ink-secondary")}>{line.text}</span>
              <span className="shrink-0 text-[14px] leading-5 tabular-nums text-ink-tertiary">{line.when}</span>
            </div>
          )}
        </Folded>}
        {lines?.length === 0 && <p className="px-[9px] text-[14px] leading-9 text-ink-tertiary">{t("teamHome.history.none")}</p>}
        <FailedLine failure={failed && !entries ? { text: t("teamHome.history.failed"), again: () => setAsked((count) => count + 1) } : null} />
      </div>}
    </>
  );
}
