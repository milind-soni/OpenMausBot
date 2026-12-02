import { useState } from "react";
import { Hash, Loader2, Plus, UsersRound } from "lucide-react";

import { cn } from "@/lib/cn";
import { ensureDefaultGroup } from "@/lib/department-api";
import { DepartmentPeopleDialog } from "./DepartmentPeopleDialog";
import { InterDepartmentDialog } from "./InterDepartmentDialog";
import type { Action, Bot, Group } from "@/state/store";
import type { DepartmentPerson } from "../../shared/departments";
import type { Dispatch } from "react";
import { t } from "@/lib/i18n";
import { useStoreDispatch } from "@/state/store-select";

/**
 * Default group placeholder row shown in the sidebar (both for the all-department "Everyone" group and each department's default
 * group) before the room has been materialized. Clicking opens the real server-backed default group (with threads);
 * clicking `+` opens it and immediately creates a new thread.
 */
export function DefaultGroupRow({
  kind,
  section,
  botCount,
  peopleCount = 0,
  compact = false,
  onOpened,
}: {
  kind: "team" | "department";
  section?: string;
  botCount: number;
  peopleCount?: number;
  compact?: boolean;
  onOpened?: () => void;
}) {
  const dispatch = useStoreDispatch();
  const [opening, setOpening] = useState(false);

  const label = kind === "team"
    ? t("team.defaultGroup.teamHub")
    : t("team.defaultGroup.departmentLabel", { name: section ?? "" });

  const open = async (startNewThread: boolean) => {
    if (opening) return;
    setOpening(true);
    try {
      const target = kind === "team" ? { kind: "team" as const } : { kind: "department" as const, section: section ?? "" };
      const { group } = await ensureDefaultGroup(target);
      dispatch({ type: "groupPatched", group });
      dispatch({ type: "select", id: group.id });
      if (startNewThread) {
        dispatch({ type: "newGroupTask", groupId: group.id });
      }
      onOpened?.();
    } catch (error) {
      dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      setOpening(false);
    }
  };

  const Icon = kind === "team" ? UsersRound : Hash;

  if (compact) {
    return (
      <button
        type="button"
        disabled={opening}
        title={label}
        aria-label={label}
        data-default-group={kind === "team" ? "team" : section}
        onClick={() => void open(false)}
        className="mx-auto flex size-10 items-center justify-center rounded-xl text-ink-secondary transition-colors hover:bg-raised hover:text-ink disabled:opacity-50"
      >
        {opening ? <Loader2 size={16} className="animate-spin" /> : <Icon size={17} />}
      </button>
    );
  }

  return (
    <div
      data-default-group={kind === "team" ? "team" : section}
      className={cn(
        "group/default-group flex items-center gap-1 rounded-[10px] px-2 py-1.5 text-ink-secondary transition-colors hover:bg-raised/70 hover:text-ink",
      )}
    >
      <button
        type="button"
        disabled={opening}
        onClick={() => void open(false)}
        className="flex min-w-0 flex-1 items-center gap-2.5 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
          {opening ? <Loader2 size={14} className="animate-spin" /> : <Icon size={14} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-[13px] font-medium text-ink">{label}</span>
            <span className="shrink-0 rounded-full bg-control px-1.5 py-0.5 text-[10px] font-medium leading-none text-ink-tertiary">
              {t("team.defaultGroup.badge")}
            </span>
          </span>
          <span className="block truncate text-[11px] text-ink-tertiary">
            {kind === "team"
              ? `${t("team.defaultGroup.teamSubtitle")} · ${botCount} ${botCount === 1 ? "bot" : "bots"}`
              : `${botCount} ${botCount === 1 ? "bot" : "bots"}${peopleCount > 0 ? ` · ${peopleCount === 1 ? t("team.people.countOne") : t("team.people.countMany", { count: peopleCount })}` : ""}`}
          </span>
        </span>
      </button>
      <button
        type="button"
        disabled={opening}
        title={t("team.defaultGroup.newThread", { name: label })}
        aria-label={t("team.defaultGroup.newThread", { name: label })}
        onClick={() => void open(true)}
        className="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-tertiary opacity-0 transition-opacity hover:bg-control hover:text-ink focus-visible:opacity-100 group-hover/default-group:opacity-100 touch:opacity-100 disabled:opacity-40"
      >
        <Plus size={14} />
      </button>
    </div>
  );
}

export function TeamHubDefaultRow({ bots, groups, sections, compact, onOpened }: { bots: Bot[]; groups: Group[]; sections?: string[]; compact?: boolean; onOpened?: () => void }) {
  if (groups.some((g) => !g.dm && g.defaultKind === "team")) return null;
  const teamBots = bots.filter((b) => !b.hidden && !b.defaultBot);
  if (teamBots.length === 0 || ((sections?.length ?? 0) === 0 && teamBots.length < 2)) return null;
  return <DefaultGroupRow kind="team" botCount={teamBots.length} compact={compact} onOpened={onOpened} />;
}

export function sortDefaultGroupsFirst<T extends { defaultKind?: string }>(groups: readonly T[]): T[] {
  return [...groups].sort((a, b) => Number(Boolean(b.defaultKind)) - Number(Boolean(a.defaultKind)));
}

export function departmentHeaderPeople(people: readonly DepartmentPerson[]): { peopleCount?: number; peopleTitle?: string } {
  if (people.length === 0) return {};
  return { peopleCount: people.length, peopleTitle: people.map((p) => p.role ? `${p.name} (${p.role})` : p.name).join(", ") };
}

export function openDepartmentDefaultGroup(name: string, dispatch: Dispatch<Action>, onOpened?: () => void, onError?: (text: string) => void): void {
  void ensureDefaultGroup({ kind: "department", section: name })
    .then(({ group }) => { dispatch({ type: "groupPatched", group }); dispatch({ type: "select", id: group.id }); onOpened?.(); })
    .catch((cause) => onError?.(cause instanceof Error ? cause.message : String(cause)));
}

export function SidebarDepartmentDialogs({ peopleDepartment, onClosePeople, interDeptOpen, onCloseInterDept }: { peopleDepartment: string | null; onClosePeople: () => void; interDeptOpen: boolean; onCloseInterDept: () => void }) {
  return (<>{peopleDepartment && <DepartmentPeopleDialog section={peopleDepartment} onClose={onClosePeople} />}{interDeptOpen && <InterDepartmentDialog onClose={onCloseInterDept} />}</>);
}
