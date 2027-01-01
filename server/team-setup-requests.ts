import { createHash } from "node:crypto";
import { botOwner, chiefScope } from "../shared/bot-owner.ts";
import { z } from "zod";
import { soulDiffLines } from "../shared/line-diff.ts";
import { newId, type ModelSelection } from "./contracts.ts";
import { fitsOnOneLine, parseBotProfilePatch } from "./bot-profile.ts";
import { profileSnapshot } from "./profile-revision.ts";
import { recordProfileChange, type HistoryActor } from "./profile-versions.ts";
import { validateBotCwd } from "./bot-cwd.ts";
import { UNDO_STALE, type DirectApply } from "./direct-apply.ts";
import type { NewBotApproval } from "./new-bot-defaults.ts";
import { harnessCapabilityLines, type DriverCapabilities } from "./harness-capabilities.ts";
import { MAX_MCP_SERVERS_TOTAL, mcpServerNameError } from "./mcp-registry.ts";
import { redactSecretsInText } from "./redact.ts"; import { chiefLevel } from "./chief-level.ts"; import { defaultBotRefusal } from "./default-bot.ts";
import type { BotRecord, OptionCardData } from "./store.ts"; import { outsideDepartmentReason, setupChangeCovered } from "./peer-roster.ts";
import type { TeamSetupFields, TeamSetupOperation, TeamSetupRequest, TeamSetupResult, TeamSetupUndo } from "../shared/team-setup.ts";
import { teamSetupMascotBody, teamSetupMascotExpression } from "./team-setup-look.ts";
import {
  applyDepartmentRenames, createTeamSetupDepartments, departmentCardLines, departmentControlCharFree, departmentOpsCovered,
  departmentRenameMap, departmentUndoProblem, hasDepartmentOps, renamedResourcesRevision, rollbackDepartmentRenames, sectionOrderRevision,
  undoDepartmentDeletesAndRenames, undoDepartmentOrder, validateDepartmentPlanBeforeOps, validateEmptyDepartmentsAfterOps,
  type TeamSetupDepartments,
} from "./team-setup-departments.ts";

export { createTeamSetupDepartments, type TeamSetupDepartments };

const section = (value?: string) => value?.trim() || "";
const teamName = z.string().trim().min(1).max(60).refine(fitsOnOneLine).refine(departmentControlCharFree, "Department names cannot contain control characters").refine((value) => redactSecretsInText(value) === value, "Team names cannot contain credentials");
const renameTeamSchema = z.object({ from: teamName, to: teamName }).strict();
const FIELD_LABELS: Record<string, string> = { name: "Name", title: "Title", description: "Description", section: "Department", cwd: "Working folder", mascotBody: "Mascot body", mascotExpression: "Mascot expression" };
const modelSelectionText = (selection: ModelSelection) =>
  `${selection.instanceId}/${selection.model}${selection.variant ? ` (variant ${selection.variant})` : " (no variant)"}${selection.effort ? ` (effort ${selection.effort})` : ""}`;
/** One setup may edit a whole department at once (a model switch, an added rule), but each new bot still needs a close review. */
const MAX_SETUP_BOTS = 40;
const MAX_NEW_BOTS = 8;
const fieldsSchema = z.object({
  chiefOfStaff: z.boolean().optional(),
  name: z.string().optional(), title: z.string().optional(), description: z.string().optional(), soul: z.string().optional(),
  soulAppend: z.string().trim().min(1).optional(),
  cwd: z.string().optional(),
  section: z.string().trim().max(60).refine(fitsOnOneLine).refine((value) => redactSecretsInText(value) === value, "Team names cannot contain credentials").optional(),
  modelSelection: z.object({ instanceId: z.string().trim().min(1), model: z.string().trim().min(1), effort: z.string().optional(), variant: z.string().optional() }).strict().optional(),
  fallback: z.array(z.object({
    instanceId: z.string().trim().regex(/^[\w.-]+$/, "fallback engine ids use letters, numbers, dots, underscores and dashes"),
    model: z.string().trim().min(1).max(500),
  }).strict()).max(5, "A bot can have at most five backup AIs").optional(),
  mcpServers: z.array(z.string()).max(MAX_MCP_SERVERS_TOTAL, `Select at most ${MAX_MCP_SERVERS_TOTAL} MCP servers.`).optional(),
  mascotBody: z.string().nullable().optional(),
  mascotExpression: z.string().nullable().optional(),
}).strict();
/** The card says which execution permission a plan changes when it changes a bot's MCP servers. */
const touchesMcp = (request: TeamSetupRequest) => request.operations.some((operation) => operation.fields.mcpServers !== undefined);
const planSchema = z.object({
  reason: z.string().trim().min(1).max(500),
  newTeams: z.array(teamName).max(8).default([]),
  renameTeams: z.array(renameTeamSchema).max(20).default([]),
  deleteEmptyTeams: z.array(teamName).max(40).default([]),
  sectionOrder: z.array(teamName).min(1).max(100).optional(),
  operations: z.array(z.discriminatedUnion("action", [
    z.object({ action: z.literal("create"), key: z.string().trim().min(1).max(80), fields: fieldsSchema }).strict(),
    z.object({ action: z.literal("update"), botId: z.string().min(1).max(128), fields: fieldsSchema }).strict(),
  ])).max(MAX_SETUP_BOTS, `Review at most ${MAX_SETUP_BOTS} bots in one setup`).default([]),
}).strict();

/** The keys the object at `path` takes; undefined below the levels a call spells out. */
function takenKeys(path: readonly PropertyKey[]): string | undefined {
  const last = path.at(-1);
  if (last === "fields") return Object.keys(fieldsSchema.shape).join(", ");
  if (last === "modelSelection") return "instanceId, model, effort, variant";
  if (path.length === 2 && path[0] === "operations") return "action, key (create) or botId (update), fields";
  if (path.length === 2 && path[0] === "renameTeams") return "from, to";
  return path.length ? undefined : Object.keys(planSchema.shape).join(", ");
}

/** The first problem with where it is, so a model shown only a shortened schema can still correct its call. A wrong or
 * missing value names what the object it belongs in (or, for fields and modelSelection, the object itself) takes. */
function planProblem(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid team setup";
  const where = issue.path.length ? `${issue.path.map(String).join(".")}: ` : "";
  const keys = issue.code === "unrecognized_keys" ? takenKeys(issue.path)
    : issue.code === "invalid_union" || issue.code === "invalid_type" ? takenKeys(issue.path) ?? takenKeys(issue.path.slice(0, -1)) : undefined;
  return `${where}${issue.message}${keys ? `. It takes ${keys}.` : ""}`;
}

export class TeamSetupError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status = 400, code?: string) { super(message); this.status = status; this.code = code; }
}

/** Without `fields` (deletions) any drift cancels; with them it pins only the before-values the card showed, and authority is re-checked at confirm. */
export function teamSetupRevision(bot: BotRecord, fields?: TeamSetupFields): string {
  if (fields === undefined) {
    return createHash("sha256").update(JSON.stringify({
      ...profileSnapshot(bot), section: section(bot.section), modelSelection: bot.modelSelection, fallback: bot.fallback ?? [],
      hidden: Boolean(bot.hidden), chiefOfStaff: Boolean(bot.chiefOfStaff),
      managedSections: bot.managedSections,
      approvalMode: bot.approvalMode, autoApprove: bot.autoApprove, approvalGrant: bot.approvalGrant,
      receipt: bot.lastTeamSetupReceipt?.requestId,
    })).digest("hex");
  }
  const snapshot = profileSnapshot(bot);
  const scope: Record<string, unknown> = {};
  if (fields.name !== undefined) scope.name = snapshot.name;
  if (fields.title !== undefined) scope.title = snapshot.title;
  if (fields.description !== undefined) scope.description = snapshot.description;
  if (fields.soul !== undefined) scope.soul = snapshot.soul;
  if (fields.section !== undefined) scope.section = section(bot.section);
  if (fields.modelSelection !== undefined) scope.modelSelection = bot.modelSelection;
  if (fields.fallback !== undefined) scope.fallback = bot.fallback ?? [];
  if (fields.chiefOfStaff !== undefined) scope.chiefOfStaff = Boolean(bot.chiefOfStaff);
  if (fields.mcpServers !== undefined) Object.assign(scope, mcpSelectionOf(bot));
  if (fields.mascotBody !== undefined) scope.mascotBody = bot.mascotBody ?? null;
  if (fields.mascotExpression !== undefined) scope.mascotExpression = bot.mascotExpression ?? null;
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

/** What counts of a bot's MCP selection: its list, or without one the selected-only servers it was picked for. */
const mcpSelectionOf = (bot: Pick<BotRecord, "mcpServers" | "mcpOptIns">) => ({ mcpServers: bot.mcpServers ?? null, ...(!bot.mcpServers && bot.mcpOptIns?.length ? { mcpOptIns: bot.mcpOptIns } : {}) });
const mcpSelectionRevision = (bot: Pick<BotRecord, "mcpServers" | "mcpOptIns">): string => createHash("sha256").update(JSON.stringify(mcpSelectionOf(bot))).digest("hex");
type McpPicks = ReadonlyMap<string, readonly string[]>;

interface SetupStore {
  bots: BotRecord[];
  bot(id: string): BotRecord | null | undefined;
  messagesFor(threadId: string): Array<{ id: string; role?: string; card?: OptionCardData }>;
  appendMessage(threadId: string, message: { role: "bot"; kind: "options"; card: OptionCardData; from?: { botId: string; name: string; color: string } }): { id: string };
  patchMessage(threadId: string, messageId: string, patch: { card: OptionCardData }): unknown;
  applyTeamSetup(request: TeamSetupRequest, approval?: NewBotApproval, mcpOptIns?: McpPicks): TeamSetupResult;
  patchBot(id: string, patch: Partial<BotRecord>): unknown;
}

interface Options {
  store: SetupStore;
  teams(): string[];
  hasTeamAuthority(from: BotRecord, target?: string): boolean;
  canPersist(botId: string, threadId: string): { ok: true } | { ok: false; status: number; error: string };
  validateModel(selection: ModelSelection, current?: BotRecord): string | null;
  targetBusy(botId: string, sourceThreadId?: string): boolean;
  /** The approval level the saved New bot defaults give a new bot, if they set one this setup may use. */
  newBotApproval?(): NewBotApproval | undefined;
  /** Null only where the owner confirms on a card (direct-apply.ts). */
  autoApply?(botId: string, threadId: string): DirectApply | null;
  driverCapabilities?(instanceId: string): DriverCapabilities | undefined;
  validateChange?(before: BotRecord, fields: TeamSetupFields): void;
  /** Why this MCP server cannot be given to this bot (unknown, or another bot's own); null when it can. */
  mcpServerProblem?(name: string, botId: string): string | null;
  /** Whether bots are picked one by one for this MCP server now. */
  selectedOnly?(name: string): boolean;
  maxBots: number;
  ownsThread(botId: string, threadId: string): boolean;
  /** Returns any cleanup warning. Undo of a creation deletes without a reviewed request. */
  deleteBot(botId: string, revalidate: () => void, request?: TeamSetupRequest): Promise<string | void>;
  /** Why deleting this bot would be refused now, as a person's hold reaches it; null when it would not. */
  deletionRefusal(botId: string): string | null;
  /** Optional department lifecycle adapter for renameTeams, deleteEmptyTeams, and sectionOrder. */
  departments?: TeamSetupDepartments;
}

type RequestFrom = { botId: string; name: string; color: string };
type SetupArgs = { botId: string; threadId: string; plan: unknown; from?: RequestFrom };
type DeletionArgs = { botId: string; threadId: string; targetBotId: string; reason: string; from?: RequestFrom };
/** Server-only invocation lease. Never saved on a request or approval card. */
/** `refusal`: why whoever is behind the turn may not have this done, in words for the bot. */
type SubmitAuthority = { canCommit?: () => boolean; refusal?: (request: TeamSetupRequest) => string | null };

export class TeamSetupRequestService {
  private readonly resolving = new Set<string>();
  private readonly undoing = new Set<string>();
  private readonly options: Options;
  constructor(options: Options) { this.options = options; }

  private chief(botId: string): BotRecord {
    const chief = this.options.store.bot(botId);
    if (!chief || chief.hidden || !chiefLevel(chief)) throw new TeamSetupError("Only an active Chief of Staff can propose team setup", 403);
    return chief;
  }

  private requesterScope(request: TeamSetupRequest): TeamSetupFields | undefined {
    if (request.deletion) return undefined;
    const scope: TeamSetupFields = {};
    for (const operation of request.operations) if (operation.botId === request.botId) Object.assign(scope, operation.fields);
    return scope;
  }

  private fields(input: z.infer<typeof fieldsSchema>, current?: BotRecord): TeamSetupFields {
    const { section: targetSection, modelSelection, fallback, chiefOfStaff, cwd: rawCwd, mcpServers, mascotBody: rawBody, mascotExpression: rawExpression, ...profile } = input;
    const safe = Object.fromEntries(Object.entries(profile).map(([key, value]) => [key, redactSecretsInText(value!)]));
    const parsed = parseBotProfilePatch(safe, true);
    if (!parsed.ok) throw new TeamSetupError(parsed.error);
    const result: TeamSetupFields = { ...parsed.patch };
    if (targetSection !== undefined) result.section = targetSection;
    if (chiefOfStaff !== undefined) result.chiefOfStaff = chiefOfStaff;
    if (rawCwd !== undefined) {
      if (current) throw new TeamSetupError("A working folder can only be chosen when creating a bot; propose_profile changes it later");
      const checked = validateBotCwd(rawCwd);
      if (!checked.ok) throw new TeamSetupError(checked.error);
      result.cwd = checked.cwd ?? "";
    }
    if (modelSelection) {
      const selection = modelSelection as ModelSelection;
      const error = this.options.validateModel(selection, current);
      if (error) throw new TeamSetupError(error);
      result.modelSelection = selection;
    }
    if (fallback !== undefined) {
      if (!current) throw new TeamSetupError("Backup AIs can only be set on an existing bot");
      const chain = fallback.map((entry) => ({ instanceId: entry.instanceId, model: entry.model.trim() }));
      const seen = new Set<string>();
      for (const entry of chain) {
        const key = `${entry.instanceId}\0${entry.model}`;
        if (seen.has(key)) throw new TeamSetupError("Backup AIs cannot list the same engine and model twice");
        seen.add(key);
        const error = this.options.validateModel(entry, current);
        if (error) throw new TeamSetupError(error);
      }
      result.fallback = chain;
    }
    if (mcpServers !== undefined) {
      if (!current) throw new TeamSetupError("MCP servers can only be chosen for an existing bot; a new bot starts with the Chief's apps");
      const names = [...new Set(mcpServers)];
      for (const name of names) {
        const problem = mcpServerNameError(name) ?? this.options.mcpServerProblem?.(name, current.id) ?? null;
        if (problem) throw new TeamSetupError(`MCP server ${JSON.stringify(name)}: ${problem}`);
      }
      result.mcpServers = names;
    }
    if (rawBody !== undefined) {
      if (rawBody === null) result.mascotBody = null;
      else {
        try { result.mascotBody = teamSetupMascotBody(rawBody); }
        catch (error) { throw new TeamSetupError(error instanceof Error ? error.message : "invalid mascotBody"); }
      }
    }
    if (rawExpression !== undefined) {
      if (rawExpression === null) result.mascotExpression = null;
      else {
        try { result.mascotExpression = teamSetupMascotExpression(rawExpression); }
        catch (error) { throw new TeamSetupError(error instanceof Error ? error.message : "invalid mascotExpression"); }
      }
    }
    return result;
  }

  private validate(request: TeamSetupRequest, confirming: boolean, immediate = false): void {
    const chief = this.chief(request.botId);
    if (!this.options.ownsThread(request.botId, request.threadId)) throw new TeamSetupError("The requesting conversation no longer exists", 409);
    if (immediate && !this.grant(request)) throw new TeamSetupError("This conversation can no longer apply team setup on its own; ask the owner", 409);
    if (confirming && !immediate && !this.options.store.messagesFor(request.threadId).some((message) => message.card?.requestId === request.requestId && !message.card.answered && !message.card.dismissed)) throw new TeamSetupError("This setup card is no longer pending", 409);
    if (confirming && teamSetupRevision(chief, this.requesterScope(request)) !== request.requesterRevision) throw new TeamSetupError("The Chief's settings changed. This setup was cancelled; review a new proposal.", 409);
    const existingTeams = new Set(this.options.teams().map(section));
    const fail = (message: string, status = 400): never => { throw new TeamSetupError(message, status); };
    const { renameMap, renameTargets, deleteSet } = validateDepartmentPlanBeforeOps({
      chief, request, existingTeams, bots: this.options.store.bots, departments: this.options.departments,
      hasTeamAuthority: this.options.hasTeamAuthority, targetBusy: this.options.targetBusy, confirming, immediate, fail,
    });
    const projectedManaged = new Set([
      ...(chief.managedSections ?? []).map((name) => renameMap.get(section(name)) ?? section(name)).filter((name) => !deleteSet.has(name)),
      ...request.newTeams,
    ]);
    if (projectedManaged.size > 100) throw new TeamSetupError("A Chief may coordinate at most 100 additional teams", 409);
    for (const name of request.newTeams) if (existingTeams.has(name)) throw new TeamSetupError(confirming
      ? `Team ${JSON.stringify(name)} now exists. Review a new proposal.`
      // At proposal time no card exists yet, so the stale-card wording above reads as "a review is pending".
      : `Team ${JSON.stringify(name)} already exists, so it can't be a new team. ${this.options.hasTeamAuthority(chief, name)
        ? "Leave it out of newTeams and use it as an existing team." : outsideDepartmentReason(chief, { section: name })} Nothing was proposed.`, 409);
    const allowed = (name?: string) => request.newTeams.includes(section(name)) || renameTargets.has(section(name)) || this.options.hasTeamAuthority(chief, name);
    const targets = new Set<string>();
    const projected = this.options.store.bots.map((bot) => ({
      id: bot.id, name: bot.name, section: renameMap.get(section(bot.section)) ?? section(bot.section),
      chiefOfStaff: bot.chiefOfStaff, hidden: bot.hidden, createdBy: bot.createdBy, reportsTo: bot.reportsTo,
    }));
    for (const operation of request.operations) {
      if (targets.has(operation.botId)) throw new TeamSetupError("A bot appears twice in the prepared setup");
      targets.add(operation.botId);
      const target = this.options.store.bot(operation.botId);
      if (operation.action === "create") {
        if (target) throw new TeamSetupError("A proposed bot already exists. Review a new proposal.", 409);
        if (!operation.fields.name?.trim() || !operation.fields.title?.trim() || !operation.fields.soul?.trim() || !operation.fields.modelSelection) throw new TeamSetupError("Each new bot needs a name, title, soul instructions, and exact model selection");
      } else {
        if (!target || target.hidden) throw new TeamSetupError("A target bot is outside this Chief's authorized team", 403);
        if (!this.options.hasTeamAuthority(chief, target.section)) throw new TeamSetupError(outsideDepartmentReason(chief, target), 403);
        if (teamSetupRevision(target, operation.fields) !== operation.expectedRevision) throw new TeamSetupError(`@${target.name} changed. This setup was cancelled; review a new proposal.`, 409);
        const sourceThreadId = immediate && target.id === chief.id ? request.threadId : undefined;
        if (this.options.targetBusy(target.id, sourceThreadId) && (confirming || target.id !== chief.id)) throw new TeamSetupError(`Stop @${target.name}'s work before changing its setup`, 409);
      }
      const fields = this.fields(operation.fields, target ?? undefined);
      if (fields.chiefOfStaff !== undefined && !chief.chiefOfStaff) throw new TeamSetupError(`Only the Chief of Staff changes who the Chief is; ${chief.name} doesn't.`, 403);
      const fallbackSection = target ? (renameMap.get(section(target.section)) ?? target.section) : (renameMap.get(section(chief.section)) ?? chief.section);
      const destination = section(fields.section ?? fallbackSection);
      if (renameMap.has(destination)) {
        throw new TeamSetupError(`Department ${JSON.stringify(destination)} is being renamed to ${JSON.stringify(renameMap.get(destination))} in this setup; use ${JSON.stringify(renameMap.get(destination))} instead`);
      }
      if (deleteSet.has(destination)) {
        throw new TeamSetupError(`Department ${JSON.stringify(destination)} is being deleted in this setup and cannot receive bots`);
      }
      if (confirming && target) {
        const renameFollow = renameMap.get(section(target.section)) === destination;
        this.options.validateChange?.(target, renameFollow ? { ...fields, section: section(target.section) } : fields);
      }
      if (!allowed(destination)) throw new TeamSetupError(outsideDepartmentReason(chief, { section: destination }), 403);
      if (!request.newTeams.includes(destination) && !renameTargets.has(destination) && !existingTeams.has(destination)) throw new TeamSetupError("The destination team no longer exists", 409);
      const next = { id: operation.botId, name: fields.name ?? target!.name, section: destination, chiefOfStaff: fields.chiefOfStaff ?? target?.chiefOfStaff, hidden: false,
        createdBy: target ? target.createdBy : botOwner(chief) ?? undefined, reportsTo: target?.reportsTo };
      const at = projected.findIndex((bot) => bot.id === operation.botId);
      if (at < 0) projected.push(next); else projected[at] = next;
    }
    validateEmptyDepartmentsAfterOps(deleteSet, projected, fail);
    const creating = request.operations.filter((op) => op.action === "create").length;
    if (this.options.store.bots.length + creating > this.options.maxBots) throw new TeamSetupError("This setup exceeds the workspace bot limit", 409);
    for (const name of request.newTeams) if (!request.operations.some((op) => section(op.fields.section) === name)) throw new TeamSetupError(`New team ${JSON.stringify(name)} needs a specialist in this setup`);
    for (const operation of request.operations) {
      const candidate = projected.find((bot) => bot.id === operation.botId)!;
      if (projected.some((bot) => bot.id !== candidate.id && !bot.hidden && bot.section === candidate.section && bot.name.trim().toLowerCase() === candidate.name.trim().toLowerCase())) throw new TeamSetupError(`@${candidate.name} already exists in that team`, 409);
      if (candidate.chiefOfStaff && projected.some((bot) => bot.id !== candidate.id && bot.chiefOfStaff && chiefScope(bot) === chiefScope(candidate))) throw new TeamSetupError("Each team can have one Chief. Include the current Chief's demotion in this plan.", 409);
    }
    if (request.deletion) {
      const target = this.options.store.bot(request.deletion.botId);
      if (!target || target.hidden || target.id === chief.id) throw new TeamSetupError("This deletion target is no longer an authorized teammate", 403);
      if (!this.options.hasTeamAuthority(chief, target.section)) throw new TeamSetupError(outsideDepartmentReason(chief, target), 403);
      if (target.defaultBot) throw new TeamSetupError(defaultBotRefusal(target.name), 409);
      if (teamSetupRevision(target) !== request.deletion.expectedRevision || this.options.targetBusy(target.id)) throw new TeamSetupError("The deletion target changed or is working. Review a new deletion proposal.", 409);
    }
  }

  private prepare(args: SetupArgs) {
    const parsed = planSchema.safeParse(args.plan);
    if (!parsed.success) throw new TeamSetupError(planProblem(parsed.error));
    if (!parsed.data.operations.length && !parsed.data.newTeams.length && !parsed.data.renameTeams.length &&
        !parsed.data.deleteEmptyTeams.length && !parsed.data.sectionOrder?.length) {
      throw new TeamSetupError("Include at least one bot operation or department change in this setup");
    }
    const chief = this.chief(args.botId);
    const renameMap = departmentRenameMap(parsed.data.renameTeams);
    const combined = new Map<string, typeof parsed.data.operations[number]>();
    for (const operation of parsed.data.operations) {
      const key = operation.action === "create" ? `create:${operation.key}` : `update:${operation.botId}`;
      const previous = combined.get(key);
      if (operation.fields.soul !== undefined && operation.fields.soulAppend !== undefined) throw new TeamSetupError("Use either soul or soulAppend for a bot, not both");
      // Repeated added rules for one bot all land, in order; any other repeated field keeps its last value.
      const soulAppend = [previous?.fields.soulAppend, operation.fields.soulAppend].filter(Boolean).join("\n\n") || undefined;
      combined.set(key, { ...operation, fields: { ...previous?.fields, ...operation.fields, soulAppend } });
    }
    const entries = [...combined.values()];
    if (entries.filter((operation) => operation.action === "create").length > MAX_NEW_BOTS) throw new TeamSetupError(`Review at most ${MAX_NEW_BOTS} new bots in one setup`);
    const operations: TeamSetupOperation[] = entries.map((operation) => {
      const target = operation.action === "update" ? this.options.store.bot(operation.botId) : undefined;
      const { soulAppend, ...requested } = operation.fields;
      if (soulAppend !== undefined) {
        if (operation.action === "create") throw new TeamSetupError("soulAppend only adds to an existing bot's instructions; give a new bot its full soul");
        if (requested.soul !== undefined) throw new TeamSetupError("Use either soul or soulAppend for a bot, not both");
        // A bot this Chief may not change is never read here; validate() refuses it.
        if (target && !target.hidden && this.options.hasTeamAuthority(chief, target.section)) {
          // Re-saving runs the whole text through redaction; never let an added rule rewrite what the bot already had.
          // Check the joined text: an added rule can complete a pattern that starts in the existing instructions.
          const kept = (target.soul ?? "").trimEnd();
          const joined = kept ? `${kept}\n\n${soulAppend}` : soulAppend;
          if (!redactSecretsInText(joined).startsWith(kept)) throw new TeamSetupError(`@${target.name}'s instructions hold credential-like text; change them with a full soul instead`);
          requested.soul = joined;
        }
      }
      const defaultSection = target
        ? (renameMap.get(section(target.section)) ?? target.section ?? "")
        : (renameMap.get(section(chief.section)) ?? chief.section ?? "");
      const fields = this.fields({ ...requested, section: requested.section ?? defaultSection }, target ?? undefined);
      return { action: operation.action, botId: operation.action === "create" ? newId() : operation.botId,
        ...(operation.action === "create" ? { threadId: newId() } : {}),
        fields,
        ...(target ? { expectedRevision: teamSetupRevision(target, fields) } : {}),
      };
    });
    const requesterScope: TeamSetupFields = {};
    for (const operation of operations) if (operation.botId === chief.id) Object.assign(requesterScope, operation.fields);
    const request: TeamSetupRequest = { version: 1, requestId: newId(), botId: args.botId, threadId: args.threadId,
      reason: redactSecretsInText(parsed.data.reason), createdAt: Date.now(), requesterRevision: teamSetupRevision(chief, requesterScope),
      newTeams: [...new Set(parsed.data.newTeams)],
      ...(parsed.data.renameTeams.length ? { renameTeams: parsed.data.renameTeams } : {}),
      ...(parsed.data.deleteEmptyTeams.length ? { deleteEmptyTeams: parsed.data.deleteEmptyTeams } : {}),
      ...(parsed.data.sectionOrder?.length ? { sectionOrder: parsed.data.sectionOrder } : {}),
      operations };
    this.validate(request, false);
    return request;
  }

  private prepareDeletion(args: DeletionArgs) {
    const chief = this.chief(args.botId);
    const target = this.options.store.bot(args.targetBotId);
    if (!target) throw new TeamSetupError("That bot no longer exists", 404);
    if (!args.reason.trim() || args.reason.length > 500) throw new TeamSetupError("A deletion reason of at most 500 characters is required");
    const request: TeamSetupRequest = { version: 1, requestId: newId(), botId: args.botId, threadId: args.threadId,
      reason: redactSecretsInText(args.reason), createdAt: Date.now(), requesterRevision: teamSetupRevision(chief), newTeams: [], operations: [],
      deletion: { botId: target.id, name: target.name, expectedRevision: teamSetupRevision(target) } };
    this.validate(request, false);
    return request;
  }

  propose(args: SetupArgs) { return this.card(this.prepare(args), args.from); }
  proposeDeletion(args: DeletionArgs) { return this.card(this.prepareDeletion(args), args.from); }

  async submit(args: SetupArgs & SubmitAuthority) { return this.submitted(this.prepare(args), args); }
  async submitDeletion(args: DeletionArgs & SubmitAuthority) { return this.submitted(this.prepareDeletion(args), args); }

  private async submitted(request: TeamSetupRequest, args: SubmitAuthority & { from?: RequestFrom }) {
    const refused = args.refusal?.(request);
    if (refused) throw new TeamSetupError(refused, 403);
    const grant = this.grant(request);
    if (grant) return { ...await this.applyImmediately(request, args.from, args.canCommit), appliedBy: grant };
    return { ...this.card(request, args.from), applied: false, state: "pending" as const };
  }

  private grant(request: TeamSetupRequest): DirectApply | null {
    const chief = this.options.store.bot(request.botId);
    const targets = [...request.operations.flatMap((operation) => operation.action === "update" ? [operation.botId] : []), ...(request.deletion ? [request.deletion.botId] : [])];
    if (!targets.every((id) => setupChangeCovered(chief, this.options.store.bot(id)))) return null;
    if (!departmentOpsCovered(chief, request, this.options.store.bots)) return null;
    return this.options.autoApply?.(request.botId, request.threadId) ?? null;
  }

  private cardData(request: TeamSetupRequest, immediate = false): OptionCardData {
    const permission = this.options.canPersist(request.botId, request.threadId);
    if (!permission.ok) throw new TeamSetupError(permission.error, permission.status);
    const chief = this.chief(request.botId);
    const lines = [`Why: ${request.reason}`];
    if (request.deletion) lines.push(`Delete @${request.deletion.name} (${request.deletion.botId}).`, "Permanently removes this bot, all its conversations, memory, instructions, skills, and any computer owned only by it. Generated project files and shared department computers remain. Active work or an unavailable provider can block deletion safely.");
    if (request.newTeams.length) {
      lines.push(`Create departments: ${request.newTeams.map((name) => JSON.stringify(name)).join(", ")}.`);
      if (!request.operations.some(op => op.botId === chief.id && op.fields.chiefOfStaff === false)) {
        lines.push(`Authorize @${chief.name} to coordinate and propose setup changes in these new departments.`);
      }
    }
    lines.push(...departmentCardLines(request, immediate));
    for (const operation of request.operations) {
      const current = this.options.store.bot(operation.botId);
      lines.push(`\n${operation.action === "create" ? "Create" : "Update"} @${operation.fields.name ?? current?.name} (${operation.action === "create" ? "new bot" : operation.botId})`);
      for (const [key, value] of Object.entries(operation.fields)) {
        if (key === "chiefOfStaff") {
          lines.push(`Chief of Staff: ${current?.chiefOfStaff ? "Yes" : "No"} → ${value ? "Yes" : "No"}.${value ? " May coordinate and configure bots in this department." : " Access to additional departments is removed."}`);
          continue;
        }
        if (key === "soul") {
          lines.push(...soulDiffLines(current?.soul ?? "", value as string));
        } else if (key === "modelSelection") {
          lines.push(`Default AI and model: ${current ? `${modelSelectionText(current.modelSelection)} → ` : ""}${modelSelectionText(value as ModelSelection)}`);
          if (current && typeof value === "object" && value !== null &&
              (value as ModelSelection).instanceId !== current.modelSelection.instanceId && this.options.driverCapabilities) {
            lines.push(...harnessCapabilityLines(
              this.options.driverCapabilities(current.modelSelection.instanceId),
              this.options.driverCapabilities((value as ModelSelection).instanceId),
            ));
          }
        } else if (key === "fallback") {
          const list = (entries?: Array<{ instanceId: string; model: string }> | null) => entries?.length ? entries.map((entry) => `${entry.instanceId}/${entry.model}`).join(", then ") : "none";
          lines.push(`Backup AIs, in order: ${current ? `${list(current.fallback)} → ` : ""}${list(value as Array<{ instanceId: string; model: string }>)}`);
        } else if (key === "mcpServers") {
          const list = (names?: string[] | null) => names == null ? "every enabled server" : names.length ? names.join(", ") : "none";
          lines.push(`MCP servers it can use: ${current ? `${list(current.mcpServers)} → ` : ""}${list(value as string[])}`);
        } else {
          const before = current ? (key === "section" ? current.section || "General" : String(current[key as keyof BotRecord] ?? "")) : undefined;
          const after = key === "section" ? (value as string) || "General" : String(value);
          lines.push(`${FIELD_LABELS[key] ?? key}: ${current ? `"${before}" → ` : ""}"${after}"`);
        }
      }
    }
    if (!request.deletion) {
      if (request.operations.length) lines.push("\nDefault models apply to groups and new threads. Every existing thread keeps its current model and permissions.");
      if (request.operations.some((operation) => operation.action === "create")) {
        const lookNamed = request.operations.some((operation) => operation.action === "create" && (operation.fields.mascotBody !== undefined || operation.fields.mascotExpression !== undefined));
        lines.push(`New bots stay owner-owned after creation: the same connected apps as @${chief.name}, the workspace's default access level, a private workspace by default, ${lookNamed ? "built-in look as named in this setup, custom picture unchanged" : "avatar untouched"}.`);
      }
      if (request.operations.length) lines.push(touchesMcp(request) ? "Other execution permissions are unchanged." : "Existing execution permissions are unchanged.");
    }
    if (!immediate) lines.push("After this decision the Chief continues once with the result.");
    const title = request.deletion ? `Delete @${request.deletion.name}?`
      : request.operations.length ? `Apply setup for ${request.operations.length} ${request.operations.length === 1 ? "bot" : "bots"}?`
      : "Apply department setup?";
    const detail = lines.join("\n");
    return {
      title, subtitle: detail, options: request.deletion ? ["Delete bot", "Cancel"] : ["Apply setup", "Cancel"], requestId: request.requestId,
      tool: request.deletion ? "delete_bot" : "set_up_team", teamSetupRequest: request,
    };
  }

  private card(request: TeamSetupRequest, from?: RequestFrom) {
    const card = this.cardData(request);
    const message = this.options.store.appendMessage(request.threadId, { role: "bot", kind: "options", ...(from ? { from } : {}), card });
    const { title, subtitle: detail } = card;
    return { requestId: request.requestId, messageId: message.id, title, summary: title, detail };
  }

  /** A setup that can be undone leaves each bot's picks beside its new list, where they count for nothing and removing a server, or choosing its bots again, still ends them. */
  private picksKept(request: TeamSetupRequest): McpPicks {
    return new Map(request.operations.flatMap((operation) => {
      const bot = operation.action === "update" && operation.fields.mcpServers !== undefined ? this.options.store.bot(operation.botId) : undefined;
      const listed = bot?.mcpServers?.filter((name) => this.options.selectedOnly?.(name)) ?? [];
      return bot ? [[bot.id, [...new Set([...bot.mcpOptIns ?? [], ...listed])]] as const] : [];
    }));
  }

  /** The servers an Undo gives a bot back: a selected-only one only while the bot is still picked for it. */
  private serversBack({ fields, mcpOptIns }: TeamSetupUndo["before"][number], bot: BotRecord): { fields: TeamSetupFields; picks: string[]; lost: string[] } {
    const picked = (name: string) => bot.mcpOptIns?.includes(name) === true;
    const back = (name: string) => picked(name) || !this.options.selectedOnly?.(name);
    const picks = mcpOptIns?.filter(picked) ?? [];
    if (!Array.isArray(fields.mcpServers)) return { fields, picks: mcpOptIns === undefined ? [...bot.mcpOptIns ?? []] : picks, lost: mcpOptIns?.filter((name) => !back(name)) ?? [] };
    const kept = (name: string) => back(name) || bot.mcpServers?.includes(name) === true;
    return { fields: { ...fields, mcpServers: fields.mcpServers.filter(kept) }, picks, lost: fields.mcpServers.filter((name) => !kept(name)) };
  }

  private applySetup(request: TeamSetupRequest, actor: HistoryActor, via: string, immediate = false, picks?: McpPicks): TeamSetupResult {
    const before = request.operations.flatMap((operation) => {
      const bot = operation.action === "update" ? this.options.store.bot(operation.botId) : undefined;
      return bot ? [{ id: bot.id, profile: profileSnapshot(bot) }] : [];
    });
    const chiefBefore = this.options.store.bot(request.botId);
    const chiefManagedBefore = new Set((chiefBefore?.managedSections ?? []).map(section));
    const chiefStaysChief = Boolean(chiefBefore?.chiefOfStaff) && !request.operations.some((op) => op.botId === request.botId && op.fields.chiefOfStaff === false);
    const departments = this.options.departments;
    const renameSources = new Set((request.renameTeams ?? []).map((entry) => entry.from));
    const managedBeforeRename = renameSources.size
      ? this.options.store.bots
          .filter((bot) => bot.managedSections?.some((name) => renameSources.has(section(name))))
          .map((bot) => ({ id: bot.id, managedSections: [...bot.managedSections!] }))
      : [];
    const ignoreBusyBotId = immediate ? request.botId : undefined;
    const appliedRenames = request.renameTeams?.length && departments
      ? applyDepartmentRenames(departments, request.renameTeams, ignoreBusyBotId)
      : [];
    let result: TeamSetupResult;
    try {
      result = this.options.store.applyTeamSetup(request, this.options.newBotApproval?.(), picks);
    } catch (error) {
      if (appliedRenames.length && departments) {
        rollbackDepartmentRenames(departments, appliedRenames, ignoreBusyBotId);
        for (const entry of managedBeforeRename) {
          try { this.options.store.patchBot(entry.id, { managedSections: entry.managedSections }); } catch { /* best-effort rollback */ }
        }
      }
      throw error;
    }
    const finalResult = hasDepartmentOps(request)
      ? this.finishDepartmentSteps(
          request,
          { ...result, ...(appliedRenames.length ? { renamedTeams: appliedRenames } : {}) },
          chiefManagedBefore,
          chiefStaysChief,
        )
      : result;
    for (const { id, profile } of before) {
      const bot = this.options.store.bot(id);
      if (bot) recordProfileChange(id, actor, via, profile, profileSnapshot(bot));
    }
    return finalResult;
  }

  /** Finishes post-bot department mutations with durable intermediate receipts so crashes can resume and throws preserve partial progress. */
  private finishDepartmentSteps(
    request: TeamSetupRequest,
    baseResult: TeamSetupResult,
    chiefManagedBefore: ReadonlySet<string> | undefined,
    chiefStaysChief: boolean,
  ): TeamSetupResult {
    const departments = this.options.departments;
    const appliedRenames = [...(baseResult.renamedTeams ?? [])];
    const appliedDeletes = [...(baseResult.deletedTeams ?? [])];
    const { error: _ignoredPriorError, ...cleanBase } = baseResult;
    const saveReceipt = (extra: { sectionOrder?: string[]; error?: string; incomplete?: true } = {}): TeamSetupResult => {
      const cumulative: TeamSetupResult = {
        ...cleanBase,
        ...(appliedRenames.length ? { renamedTeams: [...appliedRenames] } : {}),
        ...(appliedDeletes.length ? { deletedTeams: [...appliedDeletes] } : {}),
        ...(extra.sectionOrder?.length ? { sectionOrder: [...extra.sectionOrder] } : {}),
        ...(extra.error ? { error: extra.error } : {}),
      };
      try {
        this.options.store.patchBot(request.botId, {
          lastTeamSetupReceipt: { requestId: request.requestId, result: cumulative, ...(extra.incomplete ? { incomplete: true as const } : {}) },
        });
      } catch {
        // Best-effort receipt persistence; caller still receives the exact cumulative result.
      }
      return cumulative;
    };
    try {
      if (appliedRenames.length && chiefStaysChief) {
        const currentChief = this.options.store.bot(request.botId);
        if (currentChief) {
          const existing = new Set((currentChief.managedSections ?? []).map(section));
          const chiefMoved = request.operations.some((op) => op.botId === request.botId && op.fields.section !== undefined);
          const missing = appliedRenames
            .filter((entry) => !existing.has(entry.to) && (chiefManagedBefore ? chiefManagedBefore.has(entry.from) : (!chiefMoved && section(currentChief.section) !== entry.to)))
            .map((entry) => entry.to);
          if (missing.length) {
            this.options.store.patchBot(currentChief.id, { managedSections: [...new Set([...(currentChief.managedSections ?? []), ...missing])] });
          }
        }
      }
      if (request.deleteEmptyTeams?.length && departments) {
        for (const name of request.deleteEmptyTeams) {
          if (appliedDeletes.includes(name)) continue;
          if (!departments.sections().includes(name)) {
            appliedDeletes.push(name);
            saveReceipt({ incomplete: true });
            continue;
          }
          const error = departments.deleteEmptySection(name);
          if (error) throw new Error(error);
          appliedDeletes.push(name);
          saveReceipt({ incomplete: true });
        }
      }
      if (request.sectionOrder?.length && departments) {
        if (departments.reorderSections(request.sectionOrder) === null) throw new Error("Could not apply department order");
      }
      return saveReceipt({ sectionOrder: request.sectionOrder });
    } catch (error) {
      const detail = redactSecretsInText(error instanceof Error ? error.message : String(error));
      return saveReceipt({ error: `The changes were saved, but cleanup needs attention: ${detail}` });
    }
  }

  private settleInterruptedReceipt(request: TeamSetupRequest, baseResult: TeamSetupResult, warning: string): TeamSetupResult {
    const settled: TeamSetupResult = { ...baseResult, error: warning };
    try {
      this.options.store.patchBot(request.botId, { lastTeamSetupReceipt: { requestId: request.requestId, result: settled } });
    } catch {
      // Best-effort settlement; caller still receives the truthful partial warning.
    }
    return settled;
  }

  /** The deletion receipt can outlive a crash before the approval card is updated. */
  recordDeletionNotice(request: TeamSetupRequest, notice: string): void {
    const { store } = this.options;
    const receipt = store.bot(request.botId)?.lastTeamSetupReceipt;
    if (!request.deletion || receipt?.requestId !== request.requestId) return;
    try {
      store.patchBot(request.botId, { lastTeamSetupReceipt: { ...receipt, result: { ...receipt.result, error: notice } } });
    } catch {
      console.warn("team setup: could not save the deletion warning");
    }
  }

  private async apply(request: TeamSetupRequest, immediate = false, canCommit?: () => boolean): Promise<TeamSetupResult> {
    const receipt = this.options.store.bot(request.botId)?.lastTeamSetupReceipt;
    if (receipt?.requestId === request.requestId) {
      if (!receipt.incomplete) return receipt.result;
      return this.finishDepartmentSteps(request, receipt.result, undefined, Boolean(this.options.store.bot(request.botId)?.chiefOfStaff));
    }
    try {
      const revalidate = () => {
        // A still-Full conversation is not authority for an invocation that Stop or replacement revoked.
        if (immediate && canCommit && !canCommit()) throw new TeamSetupError("The requesting turn has expired; this setup was cancelled", 409);
        this.validate(request, true, immediate);
      };
      revalidate();
      if (!request.deletion) return this.applySetup(request, "bot", "team-setup", immediate, immediate ? this.picksKept(request) : undefined);
      const notice = await this.options.deleteBot(request.deletion.botId, revalidate, request);
      return {
        state: "applied", newTeams: [], ...(notice ? { error: notice } : {}),
        bots: [{ id: request.deletion.botId, name: request.deletion.name, action: "deleted" }],
      };
    } catch (error) {
      const saved = this.options.store.bot(request.botId)?.lastTeamSetupReceipt;
      const detail = redactSecretsInText(error instanceof Error ? error.message : String(error));
      return saved?.requestId === request.requestId
        ? { ...saved.result, error: `The changes were saved, but cleanup needs attention: ${detail}` }
        : { state: error instanceof TeamSetupError ? "cancelled" : "failed", bots: [], newTeams: [], error: detail };
    }
  }

  private async applyImmediately(request: TeamSetupRequest, from?: RequestFrom, canCommit?: () => boolean) {
    const card = this.cardData(request, true);
    const before = request.deletion ? undefined : this.undoBefore(request);
    const previousSections = !request.deletion && hasDepartmentOps(request) && this.options.departments
      ? [...this.options.departments.sections()]
      : undefined;
    const deletedSnapshotsBefore = !request.deletion && request.deleteEmptyTeams?.length && this.options.departments
      ? new Map(request.deleteEmptyTeams.flatMap((name) => {
          const snap = this.options.departments!.snapshotSection(name);
          return snap ? [[name, snap] as const] : [];
        }))
      : undefined;
    let result = await this.apply(request, true, canCommit);
    let undo: TeamSetupUndo | undefined;
    if (before && result.state === "applied") {
      let snapshotsSaved = true;
      if (result.deletedTeams?.length && this.options.departments) {
        const snapshots = result.deletedTeams.map((name) => deletedSnapshotsBefore?.get(name) ?? { name });
        try {
          this.options.departments.saveDeletedSnapshots(request.requestId, snapshots);
        } catch (error) {
          snapshotsSaved = false;
          console.warn(`[team-setup] Could not persist deleted department undo snapshot: ${(error as Error).message}`);
        }
      }
      if (snapshotsSaved) undo = this.undoRecord(request, result, before, previousSections);
    }
    const title = result.state === "applied" ? (request.deletion ? `Deleted @${request.deletion.name}` : "Team setup applied") : "Team setup not applied";
    let messageId: string | undefined;
    try {
      messageId = this.options.store.appendMessage(request.threadId, { role: "bot", kind: "options", ...(from ? { from } : {}), card: {
        ...card, title, options: [], ...(result.state === "applied" ? { answered: "allow" as const, autoApplied: true } : { expired: true }), held: result.error,
        teamSetupRequest: { ...request, result, resumed: true, ...(undo ? { undo } : {}) },
      } }).id;
    } catch (error) {
      if (undo?.deletedTeams?.length) {
        try { this.options.departments?.clearDeletedSnapshots(request.requestId); } catch { /* best-effort cleanup */ }
      }
      const detail = redactSecretsInText(error instanceof Error ? error.message : String(error));
      result = { ...result, error: [result.error, `The result could not be added to the conversation: ${detail}`].filter(Boolean).join(" ") };
    }
    return { requestId: request.requestId, messageId, title, summary: title, detail: card.subtitle, applied: result.state === "applied", state: result.state, result };
  }

  private undoBefore(request: TeamSetupRequest): TeamSetupUndo["before"] {
    const before: TeamSetupUndo["before"] = [];
    const deptTouched = new Set([...(request.renameTeams ?? []).map((entry) => entry.from), ...(request.deleteEmptyTeams ?? [])]);
    for (const operation of request.operations) {
      const bot = operation.action === "update" ? this.options.store.bot(operation.botId) : undefined;
      if (!bot) continue;
      const fields: Record<string, unknown> = {};
      for (const key of Object.keys(operation.fields) as Array<keyof TeamSetupFields>) {
        if (key === "cwd") continue;
        if (key === "fallback") fields.fallback = structuredClone(bot.fallback ?? []);
        else if (key === "mascotBody" || key === "mascotExpression") fields[key] = bot[key] ?? null;
        else fields[key] = key === "section" ? section(bot.section) : key === "chiefOfStaff" ? Boolean(bot.chiefOfStaff) : structuredClone(bot[key]) ?? "";
      }
      const teams = operation.fields.chiefOfStaff !== undefined ||
        (bot.id === request.botId && (request.newTeams.length > 0 || deptTouched.size > 0)) ||
        Boolean(bot.managedSections?.some((name) => deptTouched.has(section(name))));
      before.push({ botId: bot.id, fields, ...(teams ? { managedSections: bot.managedSections ? [...bot.managedSections] : null } : {}),
        ...(operation.fields.mcpServers !== undefined ? { mcpOptIns: bot.mcpOptIns ? [...bot.mcpOptIns] : null } : {}) });
    }
    const ensureManaged = (bot: BotRecord | null | undefined) => {
      if (!bot || before.some((entry) => entry.botId === bot.id)) return;
      before.push({ botId: bot.id, fields: {}, managedSections: bot.managedSections ? [...bot.managedSections] : null });
    };
    if (request.newTeams.length || deptTouched.size) ensureManaged(this.options.store.bot(request.botId));
    if (deptTouched.size) {
      for (const bot of this.options.store.bots) {
        if (bot.managedSections?.some((name) => deptTouched.has(section(name)))) ensureManaged(bot);
      }
    }
    return before;
  }

  private undoRecord(
    request: TeamSetupRequest,
    result: TeamSetupResult,
    before: TeamSetupUndo["before"],
    previousSections?: string[],
  ): TeamSetupUndo {
    const created = result.bots.filter((bot) => bot.action === "created").map((bot) => bot.id);
    const renamedTargets = new Set((result.renamedTeams ?? []).map((entry) => entry.to));
    const renamedMembers = renamedTargets.size
      ? this.options.store.bots.filter((bot) => renamedTargets.has(section(bot.section))).map((bot) => bot.id)
      : [];
    const revisions: Record<string, string> = {};
    const selections: Record<string, string> = {};
    const chosen = new Set([...created, ...before.flatMap((entry) => (entry.fields.mcpServers === undefined ? [] : [entry.botId]))]);
    for (const id of new Set([...created, ...before.map((entry) => entry.botId), ...renamedMembers])) {
      const bot = this.options.store.bot(id);
      if (!bot) continue;
      revisions[id] = teamSetupRevision(bot);
      if (chosen.has(id)) selections[id] = mcpSelectionRevision(bot);
    }
    const deptUndo = hasDepartmentOps(request) && this.options.departments ? {
      ...(result.renamedTeams?.length ? {
        renamedTeams: result.renamedTeams,
        renamedResourcesRevision: renamedResourcesRevision(result.renamedTeams, this.options.store.bots, this.options.departments, new Set(created)),
      } : {}),
      ...(result.deletedTeams?.length ? { deletedTeams: result.deletedTeams } : {}),
      ...(previousSections?.length ? { previousSections } : {}),
      sectionRevision: sectionOrderRevision(this.options.departments.sections()),
    } : {};
    return { created, before, revisions, selections, ...deptUndo };
  }

  /** Reverses a setup that applied on its own; changes nothing once a bot it touched changed since or a new bot was used. */
  async undo(args: { botId: string; threadId: string; requestId: string }): Promise<{ claimed: false } | { claimed: true; state: "already_undone" | "undone" }
    | { claimed: true; state: "invalid"; error: string; status: number; stale?: true }> {
    const message = this.options.store.messagesFor(args.threadId).find((item) => item.card?.requestId === args.requestId && item.card.teamSetupRequest);
    const card = message?.card, request = card?.teamSetupRequest;
    if (!message || !card || !request) return { claimed: false };
    if (card.undone) return { claimed: true, state: "already_undone" };
    const cannot = (error: string, status = 409) => ({ claimed: true as const, state: "invalid" as const, error, status });
    if ((request.version as number) !== 1) return cannot("This setup was saved by a different version of OpenMausBot and cannot be undone here.", 409);
    if (!card.autoApplied || card.answered !== "allow" || !request.undo) return cannot("This change can't be undone here.");
    if (request.botId !== args.botId || request.threadId !== args.threadId) return cannot("This setup belongs to another conversation", 403);
    const { created, before, revisions, selections } = request.undo;
    /** Left by an Undo that put the servers back and then could not note that it was done. */
    const serversAreBack = (bot: BotRecord) => before.some((entry) => {
      if (entry.botId !== bot.id || entry.fields.mcpServers === undefined) return false;
      const { fields, picks } = this.serversBack(entry, bot);
      return mcpSelectionRevision({ mcpServers: Array.isArray(fields.mcpServers) ? fields.mcpServers : undefined, mcpOptIns: picks }) === mcpSelectionRevision(bot);
    });
    const lookMoved = (id: string) => {
      const bot = this.options.store.bot(id);
      const applied = request.operations.find((operation) => operation.botId === id)?.fields;
      if (!bot || !applied) return false;
      return (applied.mascotBody !== undefined && (bot.mascotBody ?? null) !== applied.mascotBody)
        || (applied.mascotExpression !== undefined && (bot.mascotExpression ?? null) !== applied.mascotExpression);
    };
    const changed = (ids: string[]) => ids.some((id) => {
      const bot = this.options.store.bot(id);
      return !bot || teamSetupRevision(bot) !== revisions[id] || lookMoved(id) || (selections?.[id] !== undefined && mcpSelectionRevision(bot) !== selections[id] && !serversAreBack(bot)) || (created.includes(id) &&
        ((bot.tasks?.length ?? 1) > 1 || this.options.store.messagesFor(bot.threadId).some((line) => line.role === "user")));
    });
    const ids = Object.keys(revisions);
    if (changed(ids)) return { ...cannot(UNDO_STALE), stale: true };
    if (ids.some((id) => this.options.targetBusy(id))) return cannot("Wait for the bots this setup changed to finish their work, then undo.");
    const deptProblem = departmentUndoProblem(request.requestId, request.undo, this.options.departments, this.options.store.bots, (id) => this.options.targetBusy(id), UNDO_STALE);
    if (deptProblem) return { claimed: true, state: "invalid", ...deptProblem };
    const refusal = created.map((id) => this.options.deletionRefusal(id)).find((reason) => reason !== null);
    if (refusal) return cannot(refusal);
    if (this.undoing.has(request.requestId)) return cannot("This setup is already being undone.", 409);
    this.undoing.add(request.requestId);
    let liveCard = card;
    let liveRequest = request;
    const notBack: string[] = [];
    const remainingCreated = [...created];
    const remainingRevisions: Record<string, string> = { ...revisions };
    const persistUndoProgress = () => {
      const nextUndo: TeamSetupUndo = { ...liveRequest.undo!, created: [...remainingCreated], revisions: { ...remainingRevisions } };
      liveRequest = { ...liveRequest, undo: nextUndo };
      liveCard = { ...liveCard, teamSetupRequest: liveRequest };
      this.options.store.patchMessage(args.threadId, message.id, { card: liveCard });
    };
    try {
      for (const id of created) {
        await this.options.deleteBot(id, () => { if (changed([id])) throw new TeamSetupError(UNDO_STALE, 409); });
        const idx = remainingCreated.indexOf(id);
        if (idx >= 0) remainingCreated.splice(idx, 1);
        delete remainingRevisions[id];
        persistUndoProgress();
      }
      if (created.length) {
        const survivingIds = Object.keys(remainingRevisions);
        if (changed(survivingIds)) return { ...cannot(UNDO_STALE), stale: true };
        if (survivingIds.some((id) => this.options.targetBusy(id))) return cannot("Wait for the bots this setup changed to finish their work, then undo.");
        const postDeleteDeptProblem = departmentUndoProblem(request.requestId, liveRequest.undo!, this.options.departments, this.options.store.bots, (id) => this.options.targetBusy(id), UNDO_STALE);
        if (postDeleteDeptProblem) return { claimed: true, state: "invalid", ...postDeleteDeptProblem };
      }
      let restoredPausedDepartments: string[] = [];
      if (this.options.departments && (liveRequest.undo!.deletedTeams?.length || liveRequest.undo!.renamedTeams?.length)) {
        const renameTargets = new Set((liveRequest.undo!.renamedTeams ?? []).map((entry) => entry.to));
        const managedBeforeUndoRename = renameTargets.size
          ? this.options.store.bots
              .filter((bot) => bot.managedSections?.some((name) => renameTargets.has(section(name))))
              .map((bot) => ({ id: bot.id, managedSections: [...bot.managedSections!] }))
          : [];
        try {
          restoredPausedDepartments = undoDepartmentDeletesAndRenames(request.requestId, liveRequest.undo!, this.options.departments);
        } catch (error) {
          for (const entry of managedBeforeUndoRename) {
            try { this.options.store.patchBot(entry.id, { managedSections: entry.managedSections }); } catch { /* best-effort rollback */ }
          }
          throw error;
        }
      }
      const picks = new Map<string, readonly string[]>();
      const restore = before.filter((entry) => Object.keys(entry.fields).length).map((entry): TeamSetupOperation => {
        const bot = this.options.store.bot(entry.botId);
        if (!bot || entry.fields.mcpServers === undefined) return { action: "update", botId: entry.botId, fields: entry.fields };
        const back = this.serversBack(entry, bot);
        picks.set(bot.id, back.picks);
        if (back.lost.length) notBack.push(`@${entry.fields.name ?? bot.name} did not get ${back.lost.join(", ")} back: after this setup ${back.lost.length === 1 ? "that server was replaced or its" : "those servers were replaced or their"} bots were chosen again.`);
        return { action: "update", botId: entry.botId, fields: back.fields };
      });
      if (restore.length) {
        this.applySetup({ version: 1, requestId: newId(), botId: request.botId, threadId: request.threadId, reason: request.reason,
          createdAt: Date.now(), requesterRevision: request.requesterRevision, newTeams: [], operations: restore }, "user", "revert", false, picks);
        if (restoredPausedDepartments.length) this.options.departments?.reapplyDepartmentPauses?.(restoredPausedDepartments);
      }
      for (const entry of before) if (entry.managedSections !== undefined) this.options.store.patchBot(entry.botId, { managedSections: entry.managedSections ?? undefined });
      if (this.options.departments && hasDepartmentOps(request)) {
        for (const name of request.newTeams) {
          if (this.options.departments.sections().includes(name) &&
              !this.options.store.bots.some((bot) => section(bot.section) === name) &&
              !this.options.departments.groupsInSection(name).length &&
              !this.options.departments.hasTeamComputer(name)) {
            this.options.departments.deleteEmptySection(name);
          }
        }
        undoDepartmentOrder(liveRequest.undo!, this.options.departments);
      }
    } catch (error) {
      return cannot(redactSecretsInText(error instanceof Error ? error.message : String(error)).slice(0, 500));
    } finally {
      this.undoing.delete(request.requestId);
    }
    this.options.store.patchMessage(args.threadId, message.id, { card: { ...liveCard, undone: true, ...(notBack.length ? { held: notBack.join(" ") } : {}) } });
    if (liveRequest.undo?.deletedTeams?.length) {
      try { this.options.departments?.clearDeletedSnapshots(request.requestId); } catch { /* best-effort cleanup */ }
    }
    return { claimed: true, state: "undone" };
  }

  async resolve(args: { botId: string; threadId: string; requestId: string; behavior: string }) {
    const message = this.options.store.messagesFor(args.threadId).find((item) => item.card?.requestId === args.requestId && item.card.teamSetupRequest);
    const card = message?.card, request = card?.teamSetupRequest;
    if (!message || !card || !request) return null;
    if ((request.version as number) !== 1) throw new TeamSetupError("This setup was saved by a different version of OpenMausBot and cannot be applied here.", 409);
    if (request.botId !== args.botId || request.threadId !== args.threadId || request.requestId !== args.requestId) throw new TeamSetupError("This setup belongs to another conversation", 403);
    if (args.behavior !== "allow" && args.behavior !== "deny") throw new TeamSetupError("Confirm or cancel this setup", 400);
    // A card closed by Stop/dismiss must never resurrect its review or wake the stopped conversation.
    if (card.answered || card.dismissed || card.expired) {
      const result = request.result ?? { state: "cancelled" as const, bots: [], newTeams: [], error: "This setup card was closed" };
      return { result, request: { ...request, result }, messageId: message.id, duplicate: true };
    }
    if (this.resolving.has(request.requestId)) throw new TeamSetupError("This setup is already being applied", 409);
    this.resolving.add(request.requestId);
    try {
      const receipt = this.options.store.bot(request.botId)?.lastTeamSetupReceipt;
      let result: TeamSetupResult;
      if (receipt?.requestId === request.requestId) {
        if (!receipt.incomplete) result = receipt.result;
        else if (args.behavior === "deny") {
          result = this.settleInterruptedReceipt(request, receipt.result, "Part of this setup was already saved before interruption; remaining department steps were not applied.");
        } else {
          result = this.finishDepartmentSteps(request, receipt.result, undefined, Boolean(this.options.store.bot(request.botId)?.chiefOfStaff));
        }
      } else if (args.behavior === "deny") result = { state: "denied", bots: [], newTeams: [] };
      else result = await this.apply(request);
      const dead = result.state !== "applied" && result.state !== "denied";
      this.options.store.patchMessage(args.threadId, message.id, { card: { ...card, ...(dead ? { expired: true, options: [] } : { answered: result.state === "applied" ? "allow" : "deny" }), held: result.error, teamSetupRequest: { ...request, result } } });
      return { result, request: { ...request, result }, messageId: message.id, duplicate: false };
    } finally { this.resolving.delete(request.requestId); }
  }
}
