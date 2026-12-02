import { useCallback } from "react";

import { useStoreSelector } from "@/state/store-select";
import { useViewerEmail } from "./default-bot";
import { leadsDepartment } from "./department-people";
import { useOwnerOrAdmin } from "./use-owner-or-admin";

/** Whether the person signed in may look after a named department (its people, its bots, its brief): the owner and
 * admins any department, and a Lead their own (server/department-access.ts decides; this only chooses what to show). */
export function useDepartmentManageCheck(): (section?: string | null) => boolean {
  const ownerOrAdmin = useOwnerOrAdmin();
  const email = useViewerEmail();
  const members = useStoreSelector((state) => state.departmentMeta.members);
  return useCallback((section?: string | null) => ownerOrAdmin !== false || Boolean(section && leadsDepartment(members[section], email)), [ownerOrAdmin, members, email]);
}
