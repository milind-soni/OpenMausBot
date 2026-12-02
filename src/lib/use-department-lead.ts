import { useCallback } from "react";

import { useStoreSelector } from "@/state/store-select";
import { useViewerEmail } from "./default-bot";
import { leadsDepartment, onDepartmentList } from "./department-people";
import { useOwnerOrAdmin } from "./use-owner-or-admin";

/** Whether the person signed in may look after a named department (its people, its bots, its brief): the owner and
 * admins any department, and a Lead their own (server/department-access.ts decides; this only chooses what to show). */
export function useDepartmentManageCheck(): (section?: string | null) => boolean {
  const ownerOrAdmin = useOwnerOrAdmin();
  const email = useViewerEmail();
  const members = useStoreSelector((state) => state.departmentMeta.members);
  return useCallback((section?: string | null) => ownerOrAdmin !== false || Boolean(section && leadsDepartment(members[section], email)), [ownerOrAdmin, members, email]);
}

/** Whether the person signed in may open a department's own group: the owner and admins, anyone on its people list, and
 * anyone who sees its bots while that list names nobody (server/department-access.ts mayOpenDepartmentGroup decides). */
export function useDepartmentOpenCheck(): (section: string) => boolean {
  const ownerOrAdmin = useOwnerOrAdmin();
  const email = useViewerEmail();
  const members = useStoreSelector((state) => state.departmentMeta.members);
  return useCallback((section: string) => ownerOrAdmin !== false || !members[section]?.length || onDepartmentList(members[section], email), [ownerOrAdmin, members, email]);
}
