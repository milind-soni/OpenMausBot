import { Trash2 } from "lucide-react";
import { deleteEmptyDepartments, type DeleteEmptyDepartmentsResult } from "@/lib/department-api";
import { t } from "@/lib/i18n";
import type { Bot, Group } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

const sectionOf = (value?: string) => value?.trim() || "";

/** Departments with no bots (including archived bots), group chats, people, or placed other-place bots. */
export function emptyDepartmentNames(input: {
  sections: readonly string[];
  bots: readonly Pick<Bot, "section">[];
  groups: readonly Pick<Group, "section">[];
  members: Readonly<Record<string, readonly unknown[]>>;
  extraBotsBySection?: ReadonlyMap<string, number>;
}): string[] {
  const occupied = new Set<string>();
  for (const bot of input.bots) {
    const key = sectionOf(bot.section);
    if (key) occupied.add(key);
  }
  for (const group of input.groups) {
    const key = sectionOf(group.section);
    if (key) occupied.add(key);
  }
  for (const [name, people] of Object.entries(input.members)) {
    const key = sectionOf(name);
    if (key && people.length > 0) occupied.add(key);
  }
  if (input.extraBotsBySection) {
    for (const [name, count] of input.extraBotsBySection) {
      const key = sectionOf(name);
      if (key && count > 0) occupied.add(key);
    }
  }
  return input.sections.filter((name) => !occupied.has(name));
}

export function emptyDepartmentNotice(result: Pick<DeleteEmptyDepartmentsResult, "removed" | "skipped">): string {
  const base = result.removed.length === 1
    ? t("team.removeEmpty.removedOne")
    : result.removed.length > 1
      ? t("team.removeEmpty.removedMany", { count: result.removed.length })
      : t("team.removeEmpty.removedNone");
  return result.skipped.length > 0 ? `${base} ${t("team.removeEmpty.skipped", { count: result.skipped.length })}` : base;
}

let removeInFlight = false;

/** Advanced-only "+" menu item that removes empty departments (skipping any with bots, rooms, people, or computers). */
export function RemoveEmptyDepartmentsItem({ itemClass, onClose, onFeedback, extraBotsBySection }: {
  itemClass: string;
  onClose: () => void;
  onFeedback: (notice: { error: boolean; text: string }) => void;
  extraBotsBySection?: ReadonlyMap<string, number>;
}) {
  const { sections, bots, groups, members } = useStoreSelector(
    (state) => ({
      sections: state.sections ?? [],
      bots: state.bots,
      groups: state.groups,
      members: state.departmentMeta.members,
    }),
    sameFields,
  );
  const dispatch = useStoreDispatch();
  const targets = emptyDepartmentNames({ sections, bots, groups, members, extraBotsBySection });
  if (targets.length === 0) return null;

  const remove = () => {
    if (removeInFlight) return;
    removeInFlight = true;
    onClose();
    void deleteEmptyDepartments(targets)
      .then((result) => {
        dispatch({ type: "sections", sections: result.sections });
        onFeedback({ error: false, text: emptyDepartmentNotice(result) });
      })
      .catch((cause) => {
        onFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
      })
      .finally(() => {
        removeInFlight = false;
      });
  };

  return (
    <button
      type="button"
      role="menuitem"
      data-plus-remove-empty-departments
      className={itemClass}
      onClick={remove}
    >
      <Trash2 size={16} className="shrink-0 text-ink-secondary" />
      <span className="flex-1 truncate">{t("team.removeEmpty.menu")}</span>
      <span className="text-[12px] text-ink-secondary">{targets.length}</span>
    </button>
  );
}
