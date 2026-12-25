import { createHash, randomUUID } from "node:crypto";

import { isMcpSkillSource } from "./mcp-skills.ts";
import { redactSecretsInText } from "./redact.ts";
import { fetchSkillFromSource, type SkillImportSignIn } from "./skill-fetch.ts";
import { learnSource } from "./skill-learn.ts";
import { REVIEW_SOURCE } from "./skill-review.ts";
import { isSkillReferencePath, MAX_SKILL_REFERENCES, STAGED_SKILL_REFERENCE_MAX_BYTES } from "./skill-storage.ts";
import { listSkills, readSkillFile, readSkillReferences, STAGED_GIST_MAX, type StagedSkillWrite } from "./skills.ts";
import type { SkillRequestCardData } from "../shared/skill-request.ts";
import type { SkillBatchCardData } from "../shared/skill-request.ts";
import type { OptionCardData } from "../shared/wire.ts";

type SkillRequestStaged = Omit<Pick<StagedSkillWrite, "id" | "action" | "name" | "gist" | "source" | "files" | "sha256" | "referencesSha256" | "warnings">, "action"> &
  Pick<SkillRequestCardData, "action"> & { from?: string };

type SkillFile = { path: string; content: string };

export interface ImportedSkill {
  source: string;
  files: Array<{ path: string; content: Buffer }>;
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
  const referenceNote = references ? ` It keeps ${references} reference file${references === 1 ? "" : "s"} the bot reads when needed.` : "";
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

/** The installed version an update replaces, for Undo; undefined when it cannot be restored exactly. */
export function previousSkillVersion(botId: string, staged: { action: "create" | "update"; name: string }): SkillRequestCardData["previous"] {
  if (staged.action !== "update") return undefined;
  const preview = readSkillFile(botId, staged.name);
  const references = readSkillReferences(botId, staged.name);
  const source = listSkills(botId).find((skill) => skill.name === staged.name)?.source;
  if (preview === null || references === null || !source) return undefined;
  return { preview, source, ...(references.length ? { references } : {}) };
}

export function skillRequestReferences(staged: { files: SkillFile[]; referencesSha256?: string }): Pick<SkillRequestCardData, "references" | "referencesSha256"> {
  if (!staged.referencesSha256) return {};
  return { references: staged.files.filter((file) => file.path !== "SKILL.md"), referencesSha256: staged.referencesSha256 };
}

export function skillRequestData(args: {
  botId: string;
  threadId: string;
  requestId?: string;
  staged: SkillRequestStaged;
  previous?: SkillRequestCardData["previous"];
  shared?: SkillRequestCardData["shared"];
  applied?: boolean;
}): SkillRequestCardData {
  // Nobody approves the automatic review's own receipt, so it carries no SKILL.md: a phone shows it as one line (#5524).
  const shown = !(args.applied && args.staged.source === learnSource(REVIEW_SOURCE));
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
    ...(shown ? { preview: args.staged.files.find((file) => file.path === "SKILL.md")?.content ?? "" } : {}),
    sha256: args.staged.sha256,
    ...(shown ? skillRequestReferences(args.staged) : args.staged.referencesSha256 ? { referencesSha256: args.staged.referencesSha256 } : {}),
    warnings: args.staged.warnings,
    createdAt: Date.now(),
    ...(args.applied ? { ...(args.previous ? { previous: args.previous } : {}), ...(args.shared ? { shared: args.shared } : {}) } : {}),
  };
}

export function parseSkillManageReferences(value: unknown): SkillFile[] | { error: string } {
  const references = value === undefined ? [] : value;
  const valid = Array.isArray(references) && references.every((file): file is SkillFile =>
    Boolean(file) && typeof file === "object" && typeof (file as { path?: unknown }).path === "string" &&
    typeof (file as { content?: unknown }).content === "string");
  if (!valid) return { error: 'references must be a list of { path: "references/<topic>.md", content } objects' };
  return references.map((file) => ({ path: file.path.trim(), content: file.content }));
}

/**
 * skill_manage action "import": fetch the skill the way the Skills page Import box does (HTTPS from the app, no git on
 * the person's computer) and turn it into a create request, so it gets the same card, scan and name checks as one the
 * bot wrote. Only SKILL.md and its references/<topic>.md files come in; the card says what was left behind.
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
    .filter((file) => isSkillReferencePath(file.path) && file.content.byteLength <= STAGED_SKILL_REFERENCE_MAX_BYTES)
    .slice(0, MAX_SKILL_REFERENCES);
  const left = [...skill.files.filter((file) => file !== skillMd && !references.includes(file)).map((file) => file.path), ...skill.skipped.map((file) => file.path)];
  const notes = [skill.note ?? "", left.length ? `Not brought in (only SKILL.md and references/*.md are): ${left.join(", ")}` : ""].filter(Boolean);
  const gist = notes.length ? `Imported from ${skill.source}. ${notes.join(" ")}`.slice(0, STAGED_GIST_MAX) : body.gist;
  return {
    ...body,
    action: "create",
    skill_name: undefined,
    skill_md: skillMd.content.toString("utf8"),
    references: references.map((file) => ({ path: file.path, content: file.content.toString("utf8") })),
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
  const references = request.references?.map((file) => ({ path: redactSecretsInText(file.path), content: redactSecretsInText(file.content) }));
  const referencesUnchanged = (references ?? []).every((file, index) =>
    file.path === request.references![index]!.path && file.content === request.references![index]!.content);
  const sha256 = request.sha256 !== undefined && request.sha256 === previewSha256 && referencesUnchanged ? request.sha256 : undefined;
  return {
    ...request,
    gist: redactSecretsInText(request.gist),
    source: request.source === undefined ? undefined : redactSecretsInText(request.source),
    preview,
    sha256,
    ...(references ? { references } : {}),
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
