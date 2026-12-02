import { useCallback } from "react";

import { isDepartmentLead } from "../../shared/departments";
import { useStoreSelector } from "@/state/store-select";
import { useTeamPeople } from "@/state/team-people";
import { useOwnerOrAdmin } from "./use-owner-or-admin";

/**
 * Returns a predicate answering whether the signed-in user may manage a named department
 * (manage people, edit instructions/brief, or move bots):
 * - workspace owners/admins may manage any department
 * - on a Team Cloud, a department lead (`lead: true`) may manage their own department
 */
export function useDepartmentManageCheck(): (section?: string | null) => boolean {
  const ownerOrAdmin = useOwnerOrAdmin();
  const meEmail = useTeamPeople()?.me?.email;
  const members = useStoreSelector((state) => state.departmentMeta.members);
  return useCallback(
    (section?: string | null) => {
      if (ownerOrAdmin !== false) return true;
      return isDepartmentLead(members, section, meEmail);
    },
    [ownerOrAdmin, members, meEmail],
  );
}
