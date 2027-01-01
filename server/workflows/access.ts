import type { WorkflowScope } from "./store.ts";

export interface WorkflowAccess { scope: WorkflowScope; canEdit: boolean }
export function workflowAccess(input: {
  actor: string; tenant: string; team: boolean; visible: boolean; editable: boolean;
  privateOwner: string | null; groupId?: string;
}): WorkflowAccess | undefined {
  const { actor, tenant, team, visible, editable, privateOwner, groupId } = input;
  if (!actor || !tenant || !visible || (privateOwner !== null && actor !== privateOwner)) return;
  const audience: WorkflowScope["audience"] = team && !privateOwner && groupId
    ? { kind: "room", groupId } : { kind: "private", personKey: actor };
  return { scope: { tenant, actor, audience }, canEdit: editable };
}
