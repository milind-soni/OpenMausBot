import { useEffect, useRef, useState } from "react";

import { namesLocale } from "@/lib/clock-time";
import { t } from "@/lib/i18n";
import { hasFiniteCost } from "@/lib/usage";
import { api } from "@/state/store";
import type { TeamPerson } from "@/state/team-people";
import { capsToSave, type UsageCapView } from "../UsageCaps";
import { FIELD } from "./look";
import { Sheet } from "./Sheet";
import { limitText, money, spenders, typedLimit, type UsageByPerson } from "./team-page-data";
import { FailedLine, failureOf, PageGroup, PageRow, type Failure } from "./TeamPageRow";
import type { TeamUsage } from "./use-team-usage";

const MOST = 5;

/** What the team spent this month, the one limit on it, and who spent it. */
export function TeamSpending({ usage, failed, reload, setCaps, people }: TeamUsage & { people: readonly TeamPerson[] }) {
  const [editing, setEditing] = useState(false);
  const caps = usage?.caps ?? null;
  const reached = caps?.caps.find((cap) => cap.reached && cap.scope === "server" && cap.period === "month") ?? caps?.caps.find((cap) => cap.reached && cap.scope === "server");
  const fixed = caps?.env.server.includes("monthlyUsd") ?? false;
  const top = usage ? spenders(usage, people).slice(0, MOST) : [];
  return (
    <PageGroup label={t("teamHome.spending")} data-team-part="spending">
      <PageRow name={t("teamHome.spending.month")} end={usage ? spentText(usage) : undefined} warn data-team-spent=""
        line={reached && t(caps!.stops === "everything" ? "teamHome.limit.reached" : "teamHome.limit.reachedAutomations", { date: new Date(reached.resetsAt).toLocaleDateString(namesLocale(), { month: "short", day: "numeric", timeZone: "UTC" }) })} />
      {caps && <PageRow name={t("teamHome.limit")} end={limitText(caps)} data-team-limit="" onPress={fixed ? undefined : () => setEditing(true)}
        line={!reached && caps.caps.length ? t(caps.stops === "everything" ? "teamHome.limit.stops" : "teamHome.limit.stopsAutomations") : undefined} />}
      {top.length > 1 && (
        <ul className="mt-3 flex flex-col">
          {top.map((one) => (
            <li key={one.key} data-team-spender={one.key} className="flex h-9 items-center gap-3 px-[9px]">
              <span dir="auto" className="w-[38%] shrink-0 truncate text-[14px] leading-5 text-ink-secondary">{one.name}</span>
              <span aria-hidden="true" className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-ink/[0.06]">
                <span className="block h-full min-w-1 rounded-full bg-ink/40" style={{ width: `${(one.usd / top[0]!.usd) * 100}%` }} />
              </span>
              <span className="w-16 shrink-0 text-end text-[14px] leading-5 tabular-nums text-ink-tertiary">{money(one.usd)}</span>
            </li>
          ))}
        </ul>
      )}
      <FailedLine failure={failed && !usage ? { text: t("teamHome.spending.failed"), again: reload } : null} />
      {editing && caps && <LimitSheet caps={caps} onSaved={setCaps} onClose={() => setEditing(false)} />}
    </PageGroup>
  );
}

function spentText({ total }: UsageByPerson): string {
  if (hasFiniteCost(total.costUsd) && total.costUsd > 0) return t("teamHome.spending.about", { amount: money(total.costUsd) });
  return t(total.turns ? "teamHome.spending.unknown" : "teamHome.spending.nothing");
}

/** A limit set here stops everything, a person's own messages too; every other limit the team has is sent back as read. */
export function withMonthlyLimit(caps: UsageCapView, usd: number) {
  const { monthlyUsd: _before, ...server } = caps.server;
  return capsToSave(caps, usd ? "everything" : caps.stops, usd ? { ...server, monthlyUsd: usd } : server, caps.bots);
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
    void api<UsageCapView>("/api/usage/caps", { method: "PUT", body: JSON.stringify(withMonthlyLimit(caps, usd)) })
      .then((next) => { onSaved(next); onClose(); }, (cause) => { setSaving(false); setFailure(failureOf(cause, t("share.failed"), save)); });
  };
  return (
    <Sheet title={t("teamHome.limit.title")} onClose={onClose} action={{ label: t("common.save"), onPress: save, disabled: usd === null || saving }} data={{ "data-team-limit-sheet": "" }}>
      <div className="relative">
        <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 start-2.5 flex items-center text-[15px] text-ink-tertiary">$</span>
        <input ref={field} type="text" inputMode="decimal" autoComplete="off" value={text} onChange={(event) => setText(event.target.value)}
          aria-label={t("teamHome.limit.title")} aria-invalid={usd === null || undefined} placeholder={t("teamHome.limit.none")} className={`${FIELD} ps-6 tabular-nums`} />
      </div>
      <p className="mt-3 px-[9px] text-[14px] leading-5 text-ink-tertiary">{t("teamHome.limit.note")}</p>
      <FailedLine failure={failure} className="mt-3" />
    </Sheet>
  );
}
