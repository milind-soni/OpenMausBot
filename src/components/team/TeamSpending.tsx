import {WeeklyResults} from "@/components/workflows/WeeklyResults";
import { useEffect, useRef, useState } from "react";

import { t } from "@/lib/i18n";
import { limitDay } from "@/lib/team-limit";
import { hasFiniteCost } from "@/lib/usage";
import { api } from "@/state/store";
import type { UsageCapView } from "../UsageCaps";
import { FIELD } from "./look";
import { Sheet } from "./Sheet";
import { limitText, money, spentAlone, typedLimit, type UsageByPerson } from "./team-page-data";
import { FailedLine, failureOf, PageGroup, PageRow, type Failure } from "./TeamPageRow";
import type { TeamUsage } from "./use-team-usage";

export function TeamSpending({ usage, failed, reload, setCaps }: TeamUsage) {
  const [editing, setEditing] = useState(false);
  const caps = usage?.caps ?? null;
  const reached = caps?.caps.find((cap) => cap.reached && cap.scope === "server" && cap.period === "month") ?? caps?.caps.find((cap) => cap.reached && cap.scope === "server");
  const fixed = caps?.env.server.includes("monthlyUsd") ?? false;
  const alone = spentAlone(usage), all = caps?.stops === "everything";
  const line = reached ? t(all ? "teamHome.limit.reached" : "teamHome.limit.reachedAutomations", { date: limitDay(reached.resetsAt) })
    : caps?.caps.length ? t(all ? "teamHome.limit.stops" : "teamHome.limit.stopsAutomations") : undefined;
  return (
    <PageGroup label={t("teamHome.spending")} data-team-part="spending">
      <WeeklyResults departments/>
      <PageRow name={t("teamHome.spending.month")} end={usage ? spentText(usage) : undefined} data-team-spent="" />
      {(caps || (!usage && !failed)) && <PageRow name={t("teamHome.limit")} line={line} warn={reached !== undefined} end={caps ? limitText(caps) : undefined} data-team-limit=""
        onPress={!caps || fixed ? undefined : () => setEditing(true)} />}
      {alone > 0 && <PageRow name={t("teamHome.spending.alone")} end={money(alone)} data-team-alone="" />}
      <FailedLine failure={failed && !usage ? { text: t("teamHome.spending.failed"), again: reload } : null} />
      {editing && caps && <LimitSheet caps={caps} onSaved={setCaps} onClose={() => setEditing(false)} />}
    </PageGroup>
  );
}

function spentText({ total }: UsageByPerson): string {
  if (hasFiniteCost(total.costUsd) && total.costUsd > 0) return t("teamHome.spending.about", { amount: money(total.costUsd) });
  return t(total.turns ? "teamHome.spending.unknown" : "teamHome.spending.nothing");
}

/** A limit set here stops everything, a person's own messages too. Only what changes is sent. */
export function monthlyLimit({ env }: Pick<UsageCapView, "env">, monthlyUsd: number) {
  return { ...(monthlyUsd && !env.stops ? { stops: "everything" as const } : {}), server: { monthlyUsd } };
}

function LimitSheet({ caps, onSaved, onClose }: { caps: UsageCapView; onSaved: (caps: UsageCapView) => void; onClose: () => void }) {
  const [text, setText] = useState(caps.server.monthlyUsd ? String(caps.server.monthlyUsd) : "");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { field.current?.focus(); field.current?.select(); }, []);
  const usd = typedLimit(text);
  const save = () => {
    if (usd === null || saving) return;
    setSaving(true);
    setFailure(null);
    void api<UsageCapView>("/api/usage/caps", { method: "PATCH", body: JSON.stringify(monthlyLimit(caps, usd)) })
      .then((next) => { onSaved(next); onClose(); }, (cause) => { setSaving(false); setFailure(failureOf(cause, t("share.failed"), save)); });
  };
  return (
    <Sheet title={t("teamHome.limit.title")} onClose={onClose} action={{ label: t("common.save"), onPress: save, disabled: usd === null || saving }} data={{ "data-team-limit-sheet": "" }}>
      <div className="relative">
        <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 start-2.5 flex items-center text-[15px] text-ink-tertiary">$</span>
        <input ref={field} type="text" inputMode="decimal" autoComplete="off" value={text} onChange={(event) => { setFailure(null); setText(event.target.value); }}
          aria-label={t("teamHome.limit.title")} aria-invalid={usd === null || undefined} placeholder={t("teamHome.limit.none")} className={`${FIELD} ps-6 tabular-nums`} />
      </div>
      <p className="mt-3 px-[9px] text-[14px] leading-5 text-ink-tertiary">{t("teamHome.limit.note")}</p>
      <FailedLine failure={failure} className="mt-3" />
    </Sheet>
  );
}
