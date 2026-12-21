import { createHash, randomUUID } from "node:crypto";

import { isMcpSkillSource } from "./mcp-skills.ts";
import { redactSecretsInText } from "./redact.ts";
import { fetchSkillFromSource, type SkillImportSignIn } from "./skill-fetch.ts";
import { encodeSkillFile, skillFolderSideSha256, stagedSkillReferencesSha256, type StagedSkillFile } from "./skill-folder-files.ts";
import { listSkills, readSkillFile, readSkillReferences, STAGED_GIST_MAX, type StagedSkillWrite } from "./skills.ts";
import type { SkillRequestCardData } from "../shared/skill-request.ts";
import type { SkillBatchCardData } from "../shared/skill-request.ts";
import type { OptionCardData } from "../shared/wire.ts";

type SkillRequestStaged = Omit<Pick<StagedSkillWrite, "id" | "action" | "name" | "gist" | "source" | "files" | "sha256" | "referencesSha256" | "filesSha256" | "warnings">, "action"> &
  Pick<SkillRequestCardData, "action"> & { from?: string };

type SkillFile = StagedSkillFile;

export interface ImportedSkill {
  source: string;
  files: Array<{ path: string; content: Buffer; executable?: boolean }>;
  skipped: ReadonlyArray<{ path: string }>;
  /** What the import changed in the skill, said on the card. */
  note?: string;
}

export type McpSkillImport = (source: string) => Promise<{ skills: ImportedSkill[] } | { error: string }>;

export function skillCardCopy(staged: {
  action: "create" | "update" | "rename";
  name: string;
  from?: string;
  gist: string;
  warnings: string[];
  files?: Array<{ path: string }>;
}): { title: string; subtitle: string; tool: string } {
  const references = (staged.files ?? []).filter((file) => file.path !== "SKILL.md").length;
  const referenceNote = references ? ` It keeps ${references} supporting file${references === 1 ? "" : "s"} the bot reads when needed.` : "";
  return {
    title: staged.action === "create"
      ? `Enable skill "${staged.name}"?`
      : staged.action === "rename"
        ? `Rename skill "${staged.from}" to "${staged.name}"?`
        : `Update skill "${staged.name}"?`,
    subtitle: staged.action === "rename"
      ? `${staged.gist}\n\nAssignments, sharing and its files move with it.`
      : `${staged.gist || staged.name}\n\nAdds one line to the prompt index; the body is read only when used.${referenceNote}`,
    tool: "stage_skill",
  };
}

export function skillMdDiff(before: string, after: string): string | undefined {
  if (before === after) return undefined;
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix += 1;
  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  const lines = [
    "--- current",
    "+++ proposed",
    `@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
  ];
  return lines.length <= 400 ? lines.join("\n") : `${lines.slice(0, 398).join("\n")}\n… ${lines.length - 398} more changed lines`;
}

/** The installed version an update replaces, for Undo; undefined when it cannot be restored exactly. */
export function previousSkillVersion(botId: string, staged: { action: "create" | "update"; name: string }): SkillRequestCardData["previous"] {
  if (staged.action !== "update") return undefined;
  const preview = readSkillFile(botId, staged.name);
  const references = readSkillReferences(botId, staged.name);
  const source = listSkills(botId).find((skill) => skill.name === staged.name)?.source;
  if (preview === null || references === null || !source) return undefined;
  return {
    preview, source,
    ...(references.length ? { references } : {}),
    ...(skillFolderSideSha256(references) ? { filesSha256: skillFolderSideSha256(references)! } : {}),
  };
}

export function skillRequestReferences(staged: { files: SkillFile[]; referencesSha256?: string; filesSha256?: string }): Pick<SkillRequestCardData, "references" | "referencesSha256" | "filesSha256" | "fileTree"> {
  const side = staged.files.filter((file) => file.path !== "SKILL.md");
  return {
    ...(side.length ? { references: side } : {}),
    ...(staged.referencesSha256 ? { referencesSha256: staged.referencesSha256 } : {}),
    ...(staged.filesSha256 ? { filesSha256: staged.filesSha256 } : {}),
    ...(staged.files.length ? {
      fileTree: staged.files.map((file) => ({
        path: file.path,
        size: Buffer.byteLength(file.encoding === "base64" ? Buffer.from(file.content, "base64") : file.content),
        sha256: skillFileSha256(file),
        ...(file.executable ? { executable: true } : {}),
        ...(file.encoding === "base64" ? { binary: true } : {}),
      })),
    } : {}),
  };
}

function skillFileSha256(file: SkillFile): string {
  const bytes = file.encoding === "base64" ? Buffer.from(file.content, "base64") : Buffer.from(file.content, "utf8");
  return createHash("sha256").update(bytes).digest("hex");
}

/** Everything the card displayed still hashes to the folder digest recorded with it. */
export function skillRequestDigestsMatch(request: Pick<SkillRequestCardData, "preview" | "sha256" | "references" | "referencesSha256" | "filesSha256">): boolean {
  if (typeof request.preview !== "string" || typeof request.sha256 !== "string") return false;
  if (createHash("sha256").update(request.preview).digest("hex") !== request.sha256) return false;
  const files = request.references ?? [];
  if (stagedSkillReferencesSha256(files) !== request.referencesSha256) return false;
  return request.filesSha256 === undefined || skillFolderSideSha256(files) === request.filesSha256;
}

export function skillRequestData(args: {
  botId: string;
  threadId: string;
  requestId?: string;
  staged: SkillRequestStaged;
  previous?: SkillRequestCardData["previous"];
  shared?: SkillRequestCardData["shared"];
  applied?: boolean;
  diff?: string;
  scope?: SkillRequestCardData["scope"];
  catalog?: SkillRequestCardData["catalog"];
}): SkillRequestCardData {
  return {
    version: 1,
    requestId: args.requestId ?? randomUUID(),
    botId: args.botId,
    threadId: args.threadId,
    stagedId: args.staged.id,
    action: args.staged.action,
    name: args.staged.name,
    ...(args.staged.from ? { from: args.staged.from } : {}),
    gist: args.staged.gist,
    source: args.staged.source,
    preview: args.staged.files.find((file) => file.path === "SKILL.md")?.content ?? "",
    sha256: args.staged.sha256,
    ...skillRequestReferences(args.staged),
    ...(args.diff ? { diff: args.diff } : {}),
    ...(args.scope ? { scope: args.scope } : {}),
    ...(args.catalog ? { catalog: args.catalog } : {}),
    warnings: args.staged.warnings,
    createdAt: Date.now(),
    ...(args.applied ? { ...(args.previous ? { previous: args.previous } : {}), ...(args.shared ? { shared: args.shared } : {}) } : {}),
  };
}

export function parseSkillManageReferences(value: unknown): SkillFile[] | { error: string } {
  const references = value === undefined ? [] : value;
  const valid = Array.isArray(references) && references.every((file): file is SkillFile =>
    Boolean(file) && typeof file === "object" && typeof (file as { path?: unknown }).path === "string" &&
    typeof (file as { content?: unknown }).content === "string" &&
    ((file as { encoding?: unknown }).encoding === undefined || (file as { encoding?: unknown }).encoding === "base64") &&
    ((file as { executable?: unknown }).executable === undefined || typeof (file as { executable?: unknown }).executable === "boolean"));
  if (!valid) return { error: 'files must be a list of { path, content, encoding?, executable? } objects; encoding is "base64" for binary content' };
  return references.map((file) => ({
    path: file.path.trim(),
    content: file.content,
    ...(file.encoding ? { encoding: file.encoding } : {}),
    ...(file.executable ? { executable: true } : {}),
  }));
}

/**
 * skill_manage action "import": fetch the skill the way the Skills page Import box does (HTTPS from the app, no git on
 * the person's computer) and turn it into a create request, so it gets the same card, scan and name checks as one the
 * bot wrote. The complete skill folder comes in; files the source skipped are named on the card.
 */
export async function importedSkillRequest<T extends Record<string, unknown>>(
  body: T,
  fetcher: typeof fetch = fetch,
  cancel?: AbortSignal,
  authorization?: () => Promise<SkillImportSignIn>,
  mcp?: McpSkillImport,
): Promise<T | { importError: string }> {
  if (body.action !== "import") return body;
  const source = typeof body.source === "string" ? body.source.trim() : "";
  if (!source) return { importError: "skill_manage import needs source: owner/repo, a GitHub link to a skill folder or its SKILL.md, a skills.sh link, or the mcp: source skills_list shows." };
  const fetched: { skills: ImportedSkill[] } | { error: string } = !isMcpSkillSource(source)
    ? await fetchSkillFromSource(source, fetcher, cancel, authorization)
    : mcp ? await mcp(source) : { error: "a skill from an MCP server is imported on its own, for this bot only (not in a batch or with all_bots)" };
  if ("error" in fetched) return { importError: `Could not import a skill from ${source}: ${fetched.error}` };
  if (fetched.skills.length !== 1) {
    const names = fetched.skills.map((skill) => skill.source.split("/").pop()).join(", ");
    return { importError: `${source} has ${fetched.skills.length} skills (${names}). Import one at a time: pass the link to that skill's folder or its skills.sh page.` };
  }
  const skill = fetched.skills[0]!;
  const skillMd = skill.files.find((file) => file.path === "SKILL.md");
  if (!skillMd) return { importError: `${source} has no SKILL.md to import.` };
  const references = skill.files
    .filter((file) => file !== skillMd)
    .map((file) => encodeSkillFile(file));
  const left = skill.skipped.map((file) => file.path);
  const notes = [skill.note ?? "", left.length ? `Left out by the source: ${left.join(", ")}` : ""].filter(Boolean);
  const gist = notes.length ? `Imported from ${skill.source}. ${notes.join(" ")}`.slice(0, STAGED_GIST_MAX) : body.gist;
  return {
    ...body,
    action: "create",
    skill_name: undefined,
    skill_md: skillMd.content.toString("utf8"),
    references,
    source: skill.source,
    gist,
  };
}

/** Any scrub change to the SKILL.md or a reference drops sha256, so the card is deny-only and never approves bytes it did not show. */
export function scrubbedSkillRequest(request: SkillRequestCardData): SkillRequestCardData {
  const originalPreview = request.preview;
  const preview = originalPreview === undefined ? undefined : redactSecretsInText(originalPreview);
  const previewSha256 = preview !== undefined && preview === originalPreview
    ? createHash("sha256").update(preview).digest("hex")
    : undefined;
  const references = request.references?.map((file) => ({
    ...file,
    path: redactSecretsInText(file.path),
    content: file.encoding === "base64" ? file.content : redactSecretsInText(file.content),
  }));
  const referencesUnchanged = (references ?? []).every((file, index) =>
    file.path === request.references![index]!.path && file.content === request.references![index]!.content);
  const fileTree = request.fileTree?.map((file) => ({ ...file, path: redactSecretsInText(file.path) }));
  const treeUnchanged = (fileTree ?? []).every((file, index) => file.path === request.fileTree![index]!.path);
  const diff = request.diff === undefined ? undefined : redactSecretsInText(request.diff);
  const diffUnchanged = diff === request.diff;
  const unchanged = referencesUnchanged && treeUnchanged && diffUnchanged;
  const sha256 = request.sha256 !== undefined && request.sha256 === previewSha256 && unchanged ? request.sha256 : undefined;
  return {
    ...request,
    gist: redactSecretsInText(request.gist),
    source: request.source === undefined ? undefined : redactSecretsInText(request.source),
    preview,
    sha256,
    ...(references ? { references } : {}),
    ...(fileTree ? { fileTree } : {}),
    ...(diff === undefined ? {} : { diff }),
    ...(request.filesSha256 && sha256 && unchanged ? { filesSha256: request.filesSha256 } : { filesSha256: undefined }),
    ...(request.referencesSha256 && unchanged ? { referencesSha256: request.referencesSha256 } : { referencesSha256: undefined }),
    warnings: request.warnings.map((warning) => redactSecretsInText(warning)),
  };
}

export function scrubbedSkillBatch(batch: SkillBatchCardData): SkillBatchCardData {
  return {
    ...batch,
    items: batch.items.map((item) => ({ ...scrubbedSkillRequest(item), status: item.status, error: item.error === undefined ? undefined : redactSecretsInText(item.error) })),
  };
}

export function skillStagesForMessage(message: { from?: { botId?: string }; card?: OptionCardData }, directOwner?: string): Array<{ botId: string; stagedId: string }> {
  const botId = message.from?.botId ?? directOwner;
  if (!botId) return [];
  if (message.card?.skillBatch) return message.card.skillBatch.items.map((item) => ({ botId, stagedId: item.stagedId }));
  if (message.card?.skillRequest) return [{ botId, stagedId: message.card.skillRequest.stagedId }];
  return [];
}
