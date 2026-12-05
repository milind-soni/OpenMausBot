import { ArchiveRestore, Pin, PinOff } from "lucide-react";
import { useState } from "react";
import { intlLocale, t } from "@/lib/i18n";
import { useStoreSelector } from "@/state/store-select";
import type { SkillCuratorStatusWire, SkillUsageWire } from "../../shared/skill-curator";

const day = (at: number) => new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" }).format(at);

export function SkillUsageLine({ usage, botName }: { usage?: SkillUsageWire; botName?: string }) {
  if (!usage?.lastUsedAt) return <span>{t("skills.library.notUsed")}</span>;
  return (
    <span>
      {usage.uses === 1
        ? t("skills.library.usedOnce", { date: day(usage.lastUsedAt) })
        : t("skills.library.usedTimes", { count: usage.uses, date: day(usage.lastUsedAt) })}
      {botName ? ` ${t("skills.library.usedBy", { bot: botName })}` : ""}
    </span>
  );
}

export function SkillPinnedTag({ usage }: { usage?: SkillUsageWire }) {
  if (usage?.pinned !== true) return null;
  return <span className="rounded bg-accent/12 px-1.5 py-0.5 text-accent-text" title={t("skills.library.pinnedHint")}>{t("skills.library.pinned")}</span>;
}

export function SkillStaleTag({ usage }: { usage?: SkillUsageWire }) {
  if (usage?.state !== "stale") return null;
  return <span className="rounded bg-warning/10 px-1.5 py-0.5 text-warning" title={t("skills.library.staleHint")}>{t("skills.library.stale")}</span>;
}

export function SkillPinButton({ name, usage, disabled, onPin }: { name: string; usage?: SkillUsageWire; disabled: boolean; onPin: (pinned: boolean) => void }) {
  const pinned = usage?.pinned === true;
  const Icon = pinned ? PinOff : Pin;
  return (
    <button
      type="button"
      aria-pressed={pinned}
      aria-label={pinned ? t("skills.library.unpinNamed", { skill: name }) : t("skills.library.pinNamed", { skill: name })}
      disabled={disabled}
      onClick={() => onPin(!pinned)}
      className="ui-button ui-button-sm shrink-0"
    >
      <Icon size={14} aria-hidden="true" />
      <span className="max-sm:sr-only">{pinned ? t("skills.library.unpin") : t("skills.library.pin")}</span>
    </button>
  );
}

export function SkillCuratorPanel({ status, disabled, act }: {
  status: SkillCuratorStatusWire | null;
  disabled: boolean;
  act: (path: string, body: unknown) => Promise<unknown>;
}) {
  const features = useStoreSelector((state) => state.config?.features);
  const [summary, setSummary] = useState("");
  if (typeof features?.skillCurator !== "boolean") return null;
  const on = features.skillCurator;
  const tidy = async (action: "run" | "rollback") => {
    setSummary("");
    const result = (await act("/api/skills-library-curator", { action })) as { markedStale?: number; archived?: number; reactivated?: number; reset?: number } | undefined;
    if (!result) return;
    setSummary(action === "run"
      ? t("skills.library.tidySummary", { stale: result.markedStale ?? 0, archived: result.archived ?? 0, active: result.reactivated ?? 0 })
      : t("skills.library.undoSummary", { count: result.reset ?? 0 }));
  };
  const busy = disabled;
  return (
    <div className="mt-3 space-y-2" data-skill-curator>
      <div className="rounded-lg bg-inset px-2.5 py-2">
        <div className="text-[12px] font-medium text-ink">{t("skills.library.tidy")}</div>
        <div className="text-[12px] text-ink-secondary">{t(on ? "skills.library.tidyLine" : "skills.library.tidyOffLine")}</div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <button type="button" className="ui-button ui-button-sm" disabled={busy} onClick={() => void tidy("run")}>
            {t("skills.library.tidyNow")}
          </button>
          {status?.canRollBack && (
            <button type="button" className="ui-button ui-button-sm" disabled={busy} onClick={() => void tidy("rollback")}>
              {t("skills.library.tidyUndo")}
            </button>
          )}
          {status?.lastPassAt ? <span className="text-[12px] text-ink-secondary">{t("skills.library.tidyLast", { date: day(status.lastPassAt) })}</span> : null}
        </div>
        {summary && <p role="status" className="mt-1 text-[12px] text-ink-secondary">{summary}</p>}
      </div>
      {status && status.archived.length > 0 && (
        <div>
          <div className="mb-1 text-[12px] font-medium text-ink-secondary">{t("skills.library.archivedTitle")}</div>
          <div className="divide-y divide-hairline/40 overflow-hidden rounded-lg border border-hairline/40">
            {status.archived.map((skill) => (
              <div key={skill.name} className="flex items-center gap-2 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-[13px] text-ink-secondary">{skill.name}</div>
                  <div className="mt-0.5 flex flex-wrap gap-x-3 text-[12px] text-ink-secondary">
                    <span>{t("skills.library.archivedAt", { date: day(skill.archivedAt) })}</span>
                    <SkillUsageLine usage={skill} />
                  </div>
                </div>
                <button type="button" className="ui-button ui-button-sm shrink-0" disabled={busy}
                  aria-label={t("skills.library.restoreNamed", { skill: skill.name })}
                  onClick={() => void act(`/api/skills-library/${encodeURIComponent(skill.name)}/restore`, {})}>
                  <ArchiveRestore size={14} aria-hidden="true" />
                  {t("skills.library.restore")}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
