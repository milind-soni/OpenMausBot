import { AtSign, CheckCircle2, CircleAlert, UserCheck } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { relativeTime } from "@/lib/memory";
import type { MyWorkItem, MyWorkReason } from "@/lib/team-work-queue";
import { AttentionFace, isOpenThread, type AttentionThread, type BotFace, type OpenThread } from "../SidebarBotActivity";

const REASON_META: Record<
  MyWorkReason,
  {
    labelKey: "inbox.myWork.reason.approval" | "inbox.myWork.reason.assigned" | "inbox.myWork.reason.mention";
    className: string;
    Icon: typeof CircleAlert;
  }
> = {
  approval: { labelKey: "inbox.myWork.reason.approval", className: "bg-warning/15 text-warning", Icon: CircleAlert },
  assigned: { labelKey: "inbox.myWork.reason.assigned", className: "bg-accent/15 text-accent", Icon: UserCheck },
  mention: { labelKey: "inbox.myWork.reason.mention", className: "bg-raised text-ink-secondary", Icon: AtSign },
};

export function MyWorkList({
  items,
  faces,
  now,
  current,
  departments,
  departmentFilter,
  onDepartmentChange,
  onOpen,
}: {
  items: readonly MyWorkItem[];
  faces: readonly BotFace[];
  now: number;
  current?: OpenThread;
  departments: readonly string[];
  departmentFilter: string;
  onDepartmentChange: (next: string) => void;
  onOpen: (entry: AttentionThread) => void;
}) {
  const activeDept = departmentFilter === "all" || departments.includes(departmentFilter) ? departmentFilter : "all";
  const visible = activeDept === "all" ? items : items.filter((item) => item.department === activeDept);

  return (
    <div data-inbox-my-work className="flex min-h-0 flex-1 flex-col px-2 pb-2">
      {departments.length > 1 && (
        <div
          role="group"
          aria-label={t("inbox.myWork.departments")}
          className="mb-2.5 flex flex-wrap items-center gap-1.5 px-1"
        >
          <button
            type="button"
            aria-pressed={activeDept === "all"}
            data-my-work-dept="all"
            onClick={() => onDepartmentChange("all")}
            className={cn(
              "rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors",
              activeDept === "all" ? "bg-accent text-white" : "bg-raised text-ink-secondary hover:text-ink",
            )}
          >
            {t("automations.allDepartments")}
          </button>
          {departments.map((dept) => (
            <button
              key={dept}
              type="button"
              aria-pressed={activeDept === dept}
              data-my-work-dept={dept}
              onClick={() => onDepartmentChange(dept)}
              className={cn(
                "rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors",
                activeDept === dept ? "bg-accent text-white" : "bg-raised text-ink-secondary hover:text-ink",
              )}
            >
              {dept}
            </button>
          ))}
        </div>
      )}

      {visible.length === 0 ? (
        <div data-my-work-empty className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-dashed border-hairline/60 px-6 py-12 text-center">
          <div className="mb-3 flex size-10 items-center justify-center rounded-2xl bg-success/10 text-success">
            <CheckCircle2 size={20} aria-hidden="true" />
          </div>
          <p className="text-[14px] font-semibold text-ink">{t("inbox.myWork.empty")}</p>
          <p className="mt-1 max-w-xs text-[12px] leading-relaxed text-ink-secondary">{t("inbox.myWork.emptyHint")}</p>
        </div>
      ) : (
        <ul aria-label={t("inbox.myWork.tab")} className="divide-y divide-hairline/30 overflow-hidden rounded-xl border border-hairline/40 bg-card">
          {visible.map((item) => {
            const { labelKey, className, Icon } = REASON_META[item.reason];
            const when = item.updatedAt > 0 ? relativeTime(item.updatedAt, now) : "";
            const active = isOpenThread(item.entry, current);
            return (
              <li key={item.key} data-my-work-item={item.key} data-my-work-reason={item.reason}>
                <button
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => onOpen(item.entry)}
                  className={cn(
                    "flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-raised/60",
                    active && "bg-raised/70",
                  )}
                >
                  <div className="mt-0.5 shrink-0">
                    <AttentionFace entry={item.entry} faces={faces} Icon={Icon} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium text-ink">{item.title}</span>
                      {when && <span className="shrink-0 text-[11px] tabular-nums text-ink-secondary">{when}</span>}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium", className)}>
                        <Icon size={11} aria-hidden="true" />
                        {t(labelKey)}
                      </span>
                      <span className="truncate text-[11px] text-ink-secondary">{item.ownerLabel}</span>
                      {item.department && (
                        <span data-my-work-item-dept={item.department} className="rounded-full bg-raised px-2 py-0.5 text-[11px] text-ink-secondary">
                          {item.department}
                        </span>
                      )}
                    </div>
                    {item.preview && (
                      <p className="mt-1 line-clamp-1 text-[12px] text-ink-secondary">{item.preview}</p>
                    )}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
