import { serverFetch } from "@/lib/relay-server";
import type {
  LinkedSkillFolder,
  PluginReview,
  SkillCollisionPolicy,
  SkillImportConflict,
  SkillScope,
  WorkspaceSkillItem,
  WorkspaceSkillsSnapshot,
} from "../../../shared/workspace-skills";

export class SkillImportConflictError extends Error {
  readonly conflicts: SkillImportConflict[];
  constructor(message: string, conflicts: SkillImportConflict[]) {
    super(message);
    this.name = "SkillImportConflictError";
    this.conflicts = conflicts;
  }
}

async function parseJson<T>(res: Response, fallback: string): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error || fallback);
  return body;
}

export async function fetchWorkspaceSkills(signal?: AbortSignal): Promise<WorkspaceSkillsSnapshot> {
  const res = await serverFetch("/api/workspace-skills", { signal });
  return parseJson<WorkspaceSkillsSnapshot>(res, "Could not load skills.");
}

export async function createWorkspaceSkillApi(
  input: {
    name: string;
    description?: string;
    instructions?: string;
    scope?: Partial<SkillScope>;
  },
): Promise<WorkspaceSkillItem> {
  const res = await serverFetch(
    "/api/workspace-skills/create",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  const body = await parseJson<{ skill: WorkspaceSkillItem }>(res, "Could not create skill.");
  return body.skill;
}

export interface ImportSkillsInput {
  source?: string;
  text?: string;
  filename?: string;
  archiveBase64?: string;
  files?: Array<{ path: string; base64: string; executable?: boolean }>;
  scope?: Partial<SkillScope>;
  onCollision?: SkillCollisionPolicy;
  /** The digest of the plugin review the person accepted. */
  pluginDigest?: string;
}

/** A plugin answers with `plugin`, its review, and adds nothing until the same files come back with its digest. */
export async function importWorkspaceSkillsApi(
  input: ImportSkillsInput,
): Promise<{ skills: WorkspaceSkillItem[]; errors: string[]; plugin?: PluginReview }> {
  const res = await serverFetch(
    "/api/workspace-skills/import",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  const body = (await res.json().catch(() => ({}))) as {
    skills?: WorkspaceSkillItem[];
    errors?: string[];
    plugin?: PluginReview;
    error?: string;
    conflicts?: SkillImportConflict[];
  };
  if (res.status === 409 && Array.isArray(body.conflicts) && body.conflicts.length > 0) {
    throw new SkillImportConflictError(body.error || "A skill with this name already exists.", body.conflicts);
  }
  if (!res.ok) throw new Error(body.error || "Could not import skill.");
  return {
    skills: body.skills ?? [],
    errors: body.errors ?? [],
    ...(body.plugin ? { plugin: body.plugin } : {}),
  };
}

export async function togglePluginApi(name: string, botId: string, enabled: boolean): Promise<void> {
  const res = await serverFetch(`/api/workspace-skills/plugins/${encodeURIComponent(name)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ botId, enabled }),
  });
  await parseJson(res, "Could not update plugin.");
}

export async function deletePluginApi(name: string): Promise<void> {
  const res = await serverFetch(`/api/workspace-skills/plugins/${encodeURIComponent(name)}`, { method: "DELETE" });
  await parseJson(res, "Could not remove plugin.");
}

export async function copyExternalSkillApi(
  input: {
    sourceId: string;
    scope: Partial<SkillScope>;
    move?: boolean;
  },
): Promise<WorkspaceSkillItem> {
  const res = await serverFetch(
    "/api/workspace-skills/copy-external",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  const body = await parseJson<{ skill: WorkspaceSkillItem }>(res, "Could not copy skill.");
  return body.skill;
}

export async function patchSkillItemApi(
  id: string,
  patch: {
    scope?: Partial<SkillScope>;
    enabled?: boolean;
    rename?: string;
    botToggle?: { botId: string; enabled: boolean };
  },
): Promise<WorkspaceSkillItem | undefined> {
  const res = await serverFetch(`/api/workspace-skills/item/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
  const body = await parseJson<{ skill?: WorkspaceSkillItem; ok?: boolean }>(res, "Could not update skill.");
  return body.skill;
}

export async function duplicateSkillItemApi(id: string, scope?: Partial<SkillScope>): Promise<WorkspaceSkillItem> {
  const res = await serverFetch(`/api/workspace-skills/item/${encodeURIComponent(id)}/duplicate`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(scope ? { scope } : {}),
    },
  );
  const body = await parseJson<{ skill: WorkspaceSkillItem }>(res, "Could not duplicate skill.");
  return body.skill;
}

export async function deleteSkillItemApi(id: string): Promise<void> {
  const res = await serverFetch(`/api/workspace-skills/item/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  await parseJson<{ ok: true }>(res, "Could not remove skill.");
}

export async function readSkillFileApi(id: string, path: string): Promise<string> {
  const res = await serverFetch(`/api/workspace-skills/item/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`);
  const body = await parseJson<{ content: string }>(res, "Could not read file.");
  return body.content;
}

export async function writeSkillFileApi(id: string, path: string, content: string): Promise<WorkspaceSkillItem> {
  const res = await serverFetch(`/api/workspace-skills/item/${encodeURIComponent(id)}/file`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, content }),
    },
  );
  const body = await parseJson<{ skill: WorkspaceSkillItem }>(res, "Could not save file.");
  return body.skill;
}

export async function deleteSkillFileApi(id: string, path: string): Promise<WorkspaceSkillItem> {
  const res = await serverFetch(`/api/workspace-skills/item/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`,
    { method: "DELETE" },
  );
  const body = await parseJson<{ skill: WorkspaceSkillItem }>(res, "Could not delete file.");
  return body.skill;
}

export async function addLinkedFolderApi(path: string, scope?: Partial<SkillScope>): Promise<LinkedSkillFolder> {
  const res = await serverFetch(
    "/api/workspace-skills/linked-folders",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, scope }),
    },
  );
  const body = await parseJson<{ folder: LinkedSkillFolder }>(res, "Could not link folder.");
  return body.folder;
}

export async function removeLinkedFolderApi(id: string): Promise<void> {
  const res = await serverFetch(`/api/workspace-skills/linked-folders/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  await parseJson<{ ok: true }>(res, "Could not unlink folder.");
}
