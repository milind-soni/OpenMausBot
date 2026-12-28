import {WeeklyResults} from "@/components/workflows/WeeklyResults";
import {Decisions} from "../workflows/DecisionRow";
import { AtSign, CheckCircle2, CircleAlert, UserCheck } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { relativeTime } from "@/lib/memory";
import { localizedTaskTitle } from "@/lib/task-title";
import type { MyWorkItem, MyWorkReason } from "@/lib/team-work-queue";
import { AttentionFace, isOpenThread, type AttentionThread, type BotFace, type OpenThread } from "../SidebarBotActivity";
import { Select } from "../Select";
import { ThreadRenameField } from "../room-feed/ThreadRenameField";
import { useAttentionThreadRename } from "../thread-rename";
import { useThreadRenameMenu } from "../ThreadContextMenu";

const REASON_META: Record<
  MyWorkReason,
  {
    labelKey: "inbox.myWork.reason.approval" | "inbox.myWork.reason.assigned" | "inbox.myWork.reason.mention";
    Icon: typeof CircleAlert;
  }
> = {
  approval: { labelKey: "inbox.myWork.reason.approval", Icon: CircleAlert },
  assigned: { labelKey: "inbox.myWork.reason.assigned", Icon: UserCheck },
  mention: { labelKey: "inbox.myWork.reason.mention", Icon: AtSign },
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
  const rename = useAttentionThreadRename();
  const activeDept = departmentFilter === "all" || departments.includes(departmentFilter) ? departmentFilter : "all";
  const visible = activeDept === "all" ? items : items.filter((item) => item.department === activeDept);
  const list = useThreadRenameMenu(visible, {
    keyOf: (item) => item.key,
    titleOf: (item) => localizedTaskTitle(item.title),
    canRename: (item) => Boolean(rename?.canRename(item.entry)),
  });

  return (
    <div data-inbox-my-work className="flex min-h-0 flex-1 flex-col px-1.5 pb-1.5">
      {activeDept==="all" && <Decisions/>}
      {activeDept==="all" && <WeeklyResults/>}
      {departments.length > 1 && (
        <div className="mb-1.5 px-[7px]">
          <Select variant="quiet" size="sm" className="w-full" data-my-work-dept-filter aria-label={t("inbox.myWork.departments")}
            value={activeDept} onChange={(event) => onDepartmentChange(event.target.value)}>
            <option value="all">{t("automations.allDepartments")}</option>
            {departments.map((dept) => <option key={dept} value={dept}>{dept}</option>)}
          </Select>
        </div>
      )}

      {visible.length === 0 ? (
        <div data-my-work-empty className="flex flex-col items-center gap-3 px-4 py-10 text-center">
          <CheckCircle2 size={22} aria-hidden="true" className="text-ink-tertiary" />
          <p className="text-[14px] font-medium text-ink">{t("inbox.myWork.empty")}</p>
        </div>
      ) : (
        <ul aria-label={t("inbox.myWork.tab")} className="flex flex-col">
          {visible.map((item) => {
            const { labelKey, Icon } = REASON_META[item.reason];
            const when = item.updatedAt > 0 ? relativeTime(item.updatedAt, now) : "";
            const active = isOpenThread(item.entry, current);
            const where = [item.ownerLabel, item.department].filter(Boolean).join(" · ");
            return (
              <li key={item.key} data-my-work-item={item.key} data-my-work-reason={item.reason}>
                {list.renamingKey === item.key && rename ? (
                  <div className={cn("flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-2", active && "bg-raised/70")}>
                    <span className="shrink-0" aria-hidden="true">
                      <AttentionFace entry={item.entry} faces={faces} Icon={Icon} iconClass={item.reason === "approval" ? "text-warning" : "text-ink-secondary"} />
                    </span>
                    <ThreadRenameField title={item.entry.task.title} className="flex-1"
                      onDone={(next, refocus) => list.finishRename(item, next, refocus, (title) => rename.onRename(item.entry, title))} />
                  </div>
                ) : (
                  <button
                    {...list.rowProps(item)}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    title={[item.title, t(labelKey), where].filter(Boolean).join(" · ")}
                    onClick={() => onOpen(item.entry)}
                    className={cn(
                      "flex w-full min-w-0 items-start gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-raised/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60",
                      active && "bg-raised/70",
                    )}
                  >
                    <span className="mt-px shrink-0" aria-hidden="true">
                      <AttentionFace entry={item.entry} faces={faces} Icon={Icon} iconClass={item.reason === "approval" ? "text-warning" : "text-ink-secondary"} />
                    </span>
                    <span className="min-w-0 flex-1 space-y-px">
                      <span className="flex items-baseline gap-1.5">
                        <span className="min-w-0 truncate text-[13px] font-medium text-ink">{item.title}</span>
                        {when && <span className="ms-auto shrink-0 ps-1 text-[12px] tabular-nums text-ink-tertiary">{when}</span>}
                      </span>
                      <span className="flex min-w-0 items-baseline gap-1.5 text-[12px] leading-4">
                        <span data-my-work-item-reason className={cn("shrink-0 font-medium", item.reason === "approval" ? "text-warning" : "text-ink-secondary")}>{t(labelKey)}</span>
                        {where && <span data-my-work-item-dept={item.department} className="min-w-0 truncate text-ink-tertiary">{where}</span>}
                      </span>
                      {item.preview && <span className="block truncate text-[12px] leading-4 text-ink-tertiary">{item.preview}</span>}
                    </span>
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {list.menu}
    </div>
  );
}
