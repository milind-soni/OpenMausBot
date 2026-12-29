import { useMemo } from "react";

import { useViewerEmail } from "@/lib/default-bot";
import { useDirectChats } from "@/state/direct-chats";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { useTeamSide } from "@/state/team-side";
import { teamList, type TeamRow } from "./list";

const NONE: { rows: TeamRow[]; more: number } = { rows: [], more: 0 };

/** The team's list as this person has it. `everything`: also the shared bots past the few it shows at first. */
export function useTeamRows(everything: boolean): { rows: TeamRow[]; more: number } {
  const { bots, groups, departments, selectedId } = useStoreSelector((state) => ({
    bots: state.bots, groups: state.groups, departments: state.departmentMeta, selectedId: state.activeView === "chat" && !state.pluginsOpen ? state.selectedId : null,
  }), sameFields);
  const viewer = useViewerEmail() ?? null;
  const { team } = useTeamSide();
  const directs = useDirectChats();
  const several = (useTeamPeople()?.people.length ?? 0) > 1;
  return useMemo(() => (team ? teamList({
    bots, groups, directs, team, viewer, admin: !team.member, members: departments.members, selectedId, everyone: several && departments.everyoneRemoved !== true,
  }, everything) : NONE), [bots, groups, departments, selectedId, directs, team, viewer, several, everything]);
}
