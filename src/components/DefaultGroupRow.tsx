import { useMemo, useRef, type ReactNode } from "react";

import { ensureDefaultGroup } from "@/lib/department-api";
import { DepartmentPeopleDialog } from "./DepartmentPeopleDialog";
import { InterDepartmentDialog } from "./InterDepartmentDialog";
import type { Bot, Group } from "@/state/store";
import { t } from "@/lib/i18n";
import { useStoreDispatch } from "@/state/store-select";

/** Draws a group's sidebar row; `open` is what a click (false) or its New thread button (true) does instead. */
export type DefaultGroupRowDraw = (group: Group, open: (newThread: boolean) => void) => ReactNode;

/**
 * The row of a default group nobody has opened yet: "Everyone", or a department's own group. It is drawn by the same
 * row a real group gets, from a stand-in with the name and bots the server will give the group, so opening it (which
 * makes the group) changes nothing on screen but the selection.
 */
export function DefaultGroupRow({ kind, section, memberIds, draw, onOpened }: {
  kind: "team" | "department";
  section?: string;
  memberIds: readonly string[];
  draw: DefaultGroupRowDraw;
  onOpened?: () => void;
}) {
  const dispatch = useStoreDispatch();
  const opening = useRef(false);
  const name = kind === "team" ? t("team.defaultGroup.teamHub") : t("team.defaultGroup.departmentLabel", { name: section ?? "" });
  const members = memberIds.join(" ");
  const standIn = useMemo<Group>(() => ({
    id: `default-group:${kind}:${section ?? ""}`, threadId: "", name, memberIds: members ? members.split(" ") : [], defaultResponder: { kind: "auto" },
    bulletin: "", unread: false, createdAt: 0, messages: [], defaultKind: kind, ...(section ? { section } : {}),
  }), [kind, section, name, members]);

  const open = async (newThread: boolean) => {
    if (opening.current) return;
    opening.current = true;
    try {
      const { group } = await ensureDefaultGroup(kind === "team" ? { kind } : { kind, section: section ?? "" });
      dispatch({ type: "groupPatched", group });
      dispatch({ type: "select", id: group.id });
      if (newThread) dispatch({ type: "newGroupTask", groupId: group.id });
      onOpened?.();
    } catch (error) {
      dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      opening.current = false;
    }
  };

  return <div data-default-group={kind === "team" ? "team" : section}>{draw(standIn, (newThread) => void open(newThread))}</div>;
}

/** "Everyone" before anyone opened it: once there are team bots. It seats only the bots everyone sees (server/default-groups.ts). */
export function TeamHubDefaultRow({ bots, sections, draw, onOpened }: { bots: Bot[]; sections?: string[]; draw: DefaultGroupRowDraw; onOpened?: () => void }) {
  const teamBots = bots.filter((b) => !b.hidden && !b.defaultBot);
  if (teamBots.length === 0 || ((sections?.length ?? 0) === 0 && teamBots.length < 2)) return null;
  return <DefaultGroupRow kind="team" memberIds={teamBots.filter((bot) => (bot.visibility ?? "everyone") === "everyone").map((bot) => bot.id)} draw={draw} onOpened={onOpened} />;
}

/** The bots a department's group will hold: the department's own, never a hidden bot or a person's default bot. */
export function departmentGroupBots(bots: readonly Bot[], section: string | null): string[] {
  return section ? bots.filter((bot) => !bot.hidden && !bot.defaultBot && (bot.section?.trim() ?? "") === section).map((bot) => bot.id) : [];
}

export function SidebarDepartmentDialogs({ peopleDepartment, onClosePeople, interDeptOpen, onCloseInterDept }: { peopleDepartment: string | null; onClosePeople: () => void; interDeptOpen: boolean; onCloseInterDept: () => void }) {
  return (<>{peopleDepartment && <DepartmentPeopleDialog section={peopleDepartment} onClose={onClosePeople} />}{interDeptOpen && <InterDepartmentDialog onClose={onCloseInterDept} />}</>);
}
