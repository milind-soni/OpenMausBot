import { useMemo, useRef, type ReactNode } from "react";

import { ensureDefaultGroup } from "@/lib/department-api";
import { DepartmentPeopleDialog } from "./DepartmentPeopleDialog";
import { InterDepartmentDialog } from "./InterDepartmentDialog";
import { ManageDepartmentsDialog } from "./ManageDepartmentsDialog";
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

export function SidebarDepartmentDialogs({ peopleDepartment, onClosePeople, interDeptOpen, onCloseInterDept, manageDeptsOpen = false, onCloseManageDepts, onRenamed, extraBotsBySection }: {
  peopleDepartment: string | null;
  onClosePeople: () => void;
  interDeptOpen: boolean;
  onCloseInterDept: () => void;
  manageDeptsOpen?: boolean;
  onCloseManageDepts?: () => void;
  onRenamed?: (from: string, to: string) => void;
  extraBotsBySection?: ReadonlyMap<string, number>;
}) {
  return (<>{peopleDepartment && <DepartmentPeopleDialog section={peopleDepartment} onClose={onClosePeople} />}{interDeptOpen && <InterDepartmentDialog onClose={onCloseInterDept} />}{manageDeptsOpen && onCloseManageDepts && <ManageDepartmentsDialog onClose={onCloseManageDepts} onRenamed={onRenamed} extraBotsBySection={extraBotsBySection} />}</>);
}

/** A department's own group that nobody has used yet stays out of the list: a row saying nothing under every folder is
 * noise. It shows once it holds a message, a second thread, work under way, or is the conversation open now. */
export const departmentRoomShown = (group: Group, selectedId: string | null | undefined): boolean =>
  group.messages.length > 0 || group.unread || Boolean(group.working) || Boolean(group.busyBotId) || (group.tasks?.length ?? 1) > 1 || group.id === selectedId;

/** The folder menu's "New group chat": opens the department's own group, making it first where nobody has yet. */
export async function openDepartmentRoom(dispatch: ReturnType<typeof useStoreDispatch>, section: string, groups: readonly Group[]): Promise<void> {
  const existing = groups.find((group) => !group.dm && group.defaultKind === "department" && group.section === section);
  try {
    const group = existing ?? (await ensureDefaultGroup({ kind: "department", section })).group;
    if (!existing) dispatch({ type: "groupPatched", group });
    dispatch({ type: "select", id: group.id });
  } catch (error) {
    dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
}
