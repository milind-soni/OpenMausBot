import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import { skillCalls, skillCommandTurnText } from "../../shared/skill-command.ts";
import { isSkillSwitchAction, type SkillRequestCardData, type SkillShareRecord } from "../../shared/skill-request.ts";
import { allowsTool } from "../../shared/tool-scope.ts";
import { audienceWithin, narrowestAudience, intersectAudience } from "../bot-visibility.ts";
import { audienceOf, type DepartmentBot } from "../department-access.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import { appendDecision } from "../decision-log.ts";
import { UNDO_STALE, type DirectApply } from "../direct-apply.ts";
import {
  importedSkillListings, importedSkillsFor, importedSkillsPrompt, listedImportedSkills, nativeSkillFolders, readImportedSkillFile,
  readImportedSkills, type ImportedSkillView, type SkillTurnEngine,
} from "../imported-skills.ts";
import { isNativeSkillEnabled } from "../native-skill-choices.ts";
import { nativeSkillListing, nativeSkills, projectSkillListing, projectSkills, projectSkillsPrompt, readNativeSkillFile, type NativeSkill } from "../native-skills.ts";
import { redactSecretsInText } from "../redact.ts";
import { readSectionContext } from "../section-context.ts";
import { LEARN_SOURCE_PREFIX } from "../skill-learn.ts";
import { readDepartmentSkills } from "../department-skills.ts";
import { assignmentsChanged, endChiefOverrides, libraryChiefChoices } from "../library-chief-choices.ts";
import { libraryGrantFor, librarySkillFilePath, listLibrarySkills, readLibrarySkillFile, readSkillLibraryIndex, renameLibrarySkill, skillsLibraryEnabled, skillsLibraryRoot } from "../skill-library.ts";
import { findWorkflowSkill, skillBurgerEnabled, workflowSkillsPrompt } from "../skill-burger/store.ts";
import { librarySkillFiles, ownSkillFiles, type StoredSkillFiles } from "../skill-side-files.ts";
import {
  conversationAssignedSkills,
  prepareShareNote,
  shareLearnedSkill,
  shareLearnedSkillsMode,
  SHARED_REVISION_CHARS,
  sharedSkillEditable,
  undoSharedLearnedSkill,
  updateSharedLearnedSkill,
  type ShareBot,
} from "../skill-share.ts";
import { modelInvocableSkills } from "../skill-model-invocation.ts";
import { enabledSkillFiles, listSkills, readSkillFile, resolveBotSkills, type SkillListing } from "../skills.ts";
import { skillsSystemPrompt } from "../skills-index.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import { claudeUserSkillsEnabled, codexUserSkillsEnabled, settingsTurnFields } from "../turn-settings.ts";
import { typedWords } from "../typed-sends.ts";
import {
  readWorkspaceSkillForBot, toggleWorkspaceSkillForBot, workspaceSkillDir, workspaceSkillListingsForBot, workspaceSkillsForBot, workspaceSkillsPrompt,
  type WorkspaceSkillBot,
} from "../workspace-skills.ts";
import { supportsWorkspaceFiles, TASK_WORKSPACES_DIR } from "../workspace.ts";

type ReceiptArgs = {
  botId: string;
  threadId: string;
  applied?: boolean;
  previous?: SkillRequestCardData["previous"];
  shared?: SkillShareRecord;
  staged: {
    id: string;
    action: "create" | "update" | "rename";
    name: string;
    from?: string;
    gist: string;
    source: string;
    files: Array<{ path: string; content: string }>;
    sha256: string;
    warnings: string[];
  };
};


/** A burger's inputs and the values it was saved with, so a run takes this request's values and says when it reuses one. */
function burgerInputs(workflow: { args: Record<string, { default?: unknown }> }): string {
  const args = Object.entries(workflow.args).slice(0, 8);
  return args.length ? ` Its inputs: ${args.map(([arg, value]) => `${arg}${value.default === undefined ? "" : ` (saved: ${JSON.stringify(value.default).slice(0, 80)})`}`).join(", ")}; a run without one uses the saved value.` : "";
}
export interface SkillsLibraryHostDeps {
  store: Store;
  cfg: AppConfig;
  appendSkillRequestCard(args: ReceiptArgs): { requestId: string; summary: string };
  /** An engine instance's saved config and environment: they decide which skill folders it loads by itself. */
  engineConfig?(instanceId: string): { config?: unknown; environment?: Record<string, string> } | undefined;
  /** The engine instance a bot's new turns run on, for listings made outside a turn. */
  instanceOf?(instanceId: string): TurnInstance | undefined;
  /** A configured Local VM workspace for the Skills page, without starting or reserving a VM. */
  projectVmWorkspace?(bot: BotRecord, threadId: string): string | undefined;
  /** The computers and clouds a bot runs on by default, which device-scoped workspace skills follow. */
  skillDeviceIds?(bot: BotRecord): string[];
  /** False for a folder on a drive macOS would ask about first: a listing never reads it until a turn has asked. */
  driveReady?(folder: string): boolean;
}

/** The engine instance a turn runs on. */
type TurnInstance = { instanceId: string; driverKind: string };

type UndoResult =
  | { claimed: true; state: "undone" }
  | { claimed: true; state: "invalid"; error: string; status: number; stale?: true };

/** `after` records the note as delivered only once the provider accepted the dispatch. */
export interface TurnShareNote {
  text: string;
  after<T>(dispatch: Promise<T>): Promise<T>;
}

const NO_TURN_NOTE: TurnShareNote = { text: "", after: (dispatch) => dispatch };

export function createSkillsLibraryHost(deps: SkillsLibraryHostDeps) {
  const { store, cfg } = deps;
  const mode = () => shareLearnedSkillsMode(cfg);
  const wsBot = (bot: BotRecord): WorkspaceSkillBot => ({ id: bot.id, section: bot.section, deviceIds: deps.skillDeviceIds?.(bot) ?? [] });

  /** The department a bot is in can change while a turn holds an older record. */
  const liveBot = (bot: BotRecord): BotRecord => store.bot(bot.id) ?? bot;
  /** The bot's own skills, and its library skills while the library is on; an imported skill of the same name yields. */
  const ownSkills = (bot: BotRecord) =>
    skillsLibraryEnabled(cfg) ? resolveBotSkills(liveBot(bot), liveAssigned(bot)) : listSkills(bot.id);
  const hasLibrarySkill = (bot: BotRecord, name: string): boolean => {
    const grant = libraryGrantFor(liveBot(bot), liveAssigned(bot));
    return listLibrarySkills().some((skill) => skill.name === name && grant(skill) !== null);
  };
  /** What the bot is for, as its settings and its department's shared instructions say: what its skills from this
   * computer are picked by. */
  const aboutBot = (bot: BotRecord): string => {
    const live = store.bot(bot.id) ?? bot;
    return [live.name, live.description, live.soul, live.section, readSectionContext(live.section)?.text].filter(Boolean).join("\n");
  };
  const mutedAssignments = (bot: BotRecord, assigned: readonly string[] | undefined) => {
    if (!assigned?.length) return [];
    const choices = libraryChiefChoices(bot.id);
    return assigned.filter(name => choices.get(name) === "off");
  };
  const listBotSkills = (bot: BotRecord, threadId = bot.threadId, includeVm = true): SkillListing[] => {
    const own = ownSkills(bot);
    const ownNames = new Set(own.map((skill) => skill.name));
    const workspace = workspaceSkillListingsForBot(wsBot(bot), ownNames);
    const wsNames = new Set([...ownNames, ...workspace.map((skill) => skill.name),
      ...mutedAssignments(bot, skillsLibraryEnabled(cfg) ? liveAssigned(bot) : undefined)]);
    const listed = [...own, ...workspace, ...importedSkillListings(bot.id, wsNames, aboutBot(bot))];
    const names = new Set(listed.map((skill) => skill.name));
    const natives = nativesFor(bot, threadId).filter((skill) => !names.has(skill.name));
    for (const skill of natives) names.add(skill.name);
    const project = (includeVm ? projectForListing(bot, threadId) : projectFor(bot, threadId)).filter((skill) => !names.has(skill.name));
    return [
      ...listed, ...natives.map((skill) => nativeSkillListing(skill, isNativeSkillEnabled(bot.id, skill.name))),
      ...project.map(projectSkillListing),
    ];
  };
  const readBotSkillFile = (bot: BotRecord, name: string): string | null => {
    const own = readSkillFile(bot.id, name);
    if (own !== null) return own;
    // Private wins collisions: a private skill that no longer verifies must not fall through to a same-named shared one.
    if (listSkills(bot.id).some((skill) => skill.name === name)) return null;
    // The library fallback is by assignment only, never by name alone.
    if (skillsLibraryEnabled(cfg) && hasLibrarySkill(bot, name)) return readLibrarySkillFile(name);
    const workspaceText = readWorkspaceSkillForBot(wsBot(bot), name);
    if (workspaceText !== null) return workspaceText;
    if (skillsLibraryEnabled(cfg) && mutedAssignments(bot, liveAssigned(bot)).includes(name)) return null;
    if (readImportedSkills()[name]) return readImportedSkillFile(name);
    const native = nativesFor(bot).find((skill) => skill.name === name) ?? projectForListing(bot, bot.threadId).find((skill) => skill.name === name);
    return native ? readNativeSkillFile(native) : null;
  };
  /** The files beside the SKILL.md readBotSkillFile reads, from the same copy: none for a skill shared from this
   * computer, null when they changed since they came in. */
  const readBotSkillFiles = (bot: BotRecord, name: string): StoredSkillFiles => {
    if (readSkillFile(bot.id, name) !== null) return ownSkillFiles(bot.id, name);
    if (listSkills(bot.id).some((skill) => skill.name === name)) return null;
    if (skillsLibraryEnabled(cfg) && hasLibrarySkill(bot, name)) return librarySkillFiles(name);
    return [];
  };

  const shareBotsNow = (): ShareBot[] =>
    store.bots.map((bot) => ({ id: bot.id, name: bot.name, section: bot.section, assignedSkills: bot.assignedSkills, visibility: audienceOf(bot) }));
  const patchAssigned = (botId: string, assignedSkills: string[]) => {
    endChiefOverrides(botId, assignmentsChanged(store.bot(botId)?.assignedSkills, assignedSkills));
    store.patchBot(botId, { assignedSkills });
  };
  /** The bot's audience, narrowed to the room's (its bots and its floor) when the conversation is a room. */
  const sourceAudience = (bot: DepartmentBot, threadId?: string): unknown => {
    const room = threadId ? store.groupByThread(threadId) : undefined;
    if (!room) return audienceOf(bot);
    const members = room.memberIds.flatMap((id) => {
      const member = store.bot(id);
      return member ? [audienceOf(member)] : [];
    });
    return intersectAudience(audienceOf(bot), narrowestAudience([room.audienceFloor, ...members]));
  };
  const conversationStartedAt = (threadId: string): number | undefined => store.messagesFor(threadId)[0]?.at;
  // The bot record predates awaited setup work; an assignment PUT in that window must still reach this prompt.
  // An empty list, not undefined, while the library is on: every-bot skills still reach a bot with no assignments.
  const liveAssigned = (bot: BotRecord) => store.bot(bot.id)?.assignedSkills ?? bot.assignedSkills ?? [];
  const conversationSkills = (bot: BotRecord, threadId: string): string[] | undefined =>
    skillsLibraryEnabled(cfg) ? conversationAssignedSkills(bot.id, liveAssigned(bot), conversationStartedAt(threadId)) : undefined;
  // Antigravity reads only the skill files staged here, and a typed `/name` quotes its file even when
  // disable-model-invocation hides it from the model, so gated skills stay in this list.
  const turnSkillFiles = (bot: BotRecord, threadId: string, instance?: TurnInstance): string[] => {
    const assigned = skillsLibraryEnabled(cfg) ? liveAssigned(bot) : undefined;
    const resolved = resolveBotSkills(liveBot(bot), assigned);
    const names = resolved.filter((skill) => skill.enabled).map((skill) => skill.name);
    const ws = workspaceSkillsForBot(wsBot(bot), new Set(resolved.map((skill) => skill.name)));
    return [...new Set([...enabledSkillFiles(liveBot(bot), names, assigned).values(),
      ...ws.map((skill) => skill.file),
      ...importsFor(bot, conversationSkills(bot, threadId), instance).map((skill) => skill.file),
      ...importsFor(bot, assigned, instance).map((skill) => skill.file)])];
  };

  /** The folders of the bot's enabled library and workspace skills: the box hides the data folder, so these go back read-only. */
  const skillReadRoots = (bot: BotRecord): { skillReadRoots?: string[] } => {
    const assigned = skillsLibraryEnabled(cfg) ? liveAssigned(bot) : undefined;
    const resolved = resolveBotSkills(liveBot(bot), assigned);
    const roots = new Set<string>();
    if (skillsLibraryEnabled(cfg)) {
      const library = join(skillsLibraryRoot(), "skills");
      const names = resolved.filter((skill) => skill.enabled).map((skill) => skill.name);
      for (const folder of [...enabledSkillFiles(liveBot(bot), names, assigned).values()].map(dirname)) {
        if (dirname(folder) === library) roots.add(folder);
      }
    }
    // Only skills stored by Skill Finder: a linked folder can be a shared directory (a bare script's folder is its parent),
    // and mounting that would show the bot everything else in it.
    for (const skill of workspaceSkillsForBot(wsBot(bot), new Set(resolved.map((skill) => skill.name)))) {
      if (skill.folder === workspaceSkillDir(skill.name)) roots.add(skill.folder);
    }
    const list = [...roots].sort();
    return list.length ? { skillReadRoots: list } : {};
  };

  const engineOf = (instance: TurnInstance | undefined): SkillTurnEngine | undefined => {
    if (!instance) return undefined;
    const saved = deps.engineConfig?.(instance.instanceId);
    return {
      driverKind: instance.driverKind,
      ...(saved?.config !== undefined ? { config: saved.config } : {}),
      ...(saved?.environment ? { environment: saved.environment } : {}),
    };
  };
  /** This computer's skills for one turn: after the bot's own and library skills (`assigned`), less what the turn's
   * engine already loads from the same folder. */
  const importsFor = (bot: BotRecord, assigned: readonly string[] | undefined, instance: TurnInstance | undefined): ImportedSkillView[] =>
    importedSkillsFor(bot.id, new Set([...resolveBotSkills(liveBot(bot), assigned).map((skill) => skill.name), ...mutedAssignments(bot, assigned)]),
      nativeSkillFolders(engineOf(instance), {
        claudeUserSkills: claudeUserSkillsEnabled(cfg),
        codexUserSkills: codexUserSkillsEnabled(cfg),
      }));
  /** The ones of those the turn's prompt lists and links into its task folder; it searches for the rest. */
  const listedImports = (bot: BotRecord, available: readonly ImportedSkillView[]) => listedImportedSkills(bot.id, available, aboutBot(bot));

  /** The folder a thread's turns run in, as `store.pinTaskCwd` pins it on its first turn: its own task folder for a
   * conversation that keeps a private one, none for a task that already resumes a session, since moving it breaks the
   * resume. */
  const threadFolder = (bot: BotRecord, threadId: string, privateOnly = false): string | null => {
    const task = store.taskByThread(bot.id, threadId);
    const ready = (folder: string | null) => (folder && deps.driveReady?.(folder) === false ? null : folder);
    if (task?.cwd !== undefined) return ready(task.cwd);
    const own = join(TASK_WORKSPACES_DIR, bot.id, threadId);
    if (privateOnly) return own;
    if (task && Object.keys(task.resumeCursors ?? {}).length > 0) return null;
    return ready(bot.cwd ?? own);
  };
  /** Outside a turn, what the bot's main conversation would load. */
  const nativesFor = (bot: BotRecord, threadId = bot.threadId, instance = deps.instanceOf?.(bot.modelSelection.instanceId), cwd?: string | null) => {
    const engine = engineOf(instance);
    return engine ? nativeSkills(engine, {
      claudeUserSkills: claudeUserSkillsEnabled(cfg),
      codexUserSkills: codexUserSkillsEnabled(cfg),
      cwd: cwd === undefined ? threadFolder(bot, threadId) : cwd,
    }) : [];
  };

  /** What the project a turn works in ships for any agent; none for an engine that cannot read files. `cwd` undefined:
   * the thread's own folder. */
  const vmExecAllowed = (bot: BotRecord) => allowsTool(bot.toolScope, { kind: "mcp", server: "agents", name: "vm_exec" });
  const projectFor = (bot: BotRecord, threadId: string, cwd?: string | null, instance = deps.instanceOf?.(bot.modelSelection.instanceId), vmWorkspace?: string): NativeSkill[] => {
    const engine = engineOf(instance);
    if (!engine || (!supportsWorkspaceFiles(engine.driverKind) && (!vmWorkspace || !vmExecAllowed(bot)))) return [];
    const folder = cwd === undefined ? threadFolder(bot, threadId) : cwd;
    return folder ? projectSkills(engine, { cwd: folder, dataDir: DATA_DIR, vmWorkspace }) : [];
  };
  const projectForListing = (bot: BotRecord, threadId: string): NativeSkill[] => {
    const instance = deps.instanceOf?.(bot.modelSelection.instanceId);
    const vmWorkspace = instance && !supportsWorkspaceFiles(instance.driverKind) ? deps.projectVmWorkspace?.(bot, threadId) : undefined;
    return projectFor(bot, threadId, undefined, instance, vmWorkspace);
  };
  /** The project's skills a turn's prompt and `/` menu use, found by themselves as Claude Code finds `.claude/skills`: none
   * of a name the bot already has or its engine loads by itself. */
  const projectInUse = (bot: BotRecord, threadId: string, cwd: string | null | undefined, instance: TurnInstance | undefined, assigned: readonly string[] | undefined): NativeSkill[] => {
    const folder = cwd === undefined ? threadFolder(bot, threadId) : cwd;
    const names = new Set([
      ...resolveBotSkills(liveBot(bot), assigned).map((skill) => skill.name), ...Object.keys(readImportedSkills()),
      ...nativesFor(bot, threadId, instance, folder).map((skill) => skill.name),
    ]);
    return projectFor(bot, threadId, folder, instance).filter((skill) => !names.has(skill.name));
  };

  const editable = (botId: string, name: string): boolean =>
    mode() !== "off" && sharedSkillEditable(botId, store.bot(botId)?.assignedSkills, name);

  function summaryLine(share: SkillShareRecord): string {
    const mates = share.assigned.map((bot) => bot.name);
    const skipped = share.skipped.map((bot) => `${bot.name} (${bot.reason})`);
    return [
      mates.length ? `Shared with ${mates.join(", ")}.` : "No teammate needed it assigned.",
      skipped.length ? `Not shared with ${skipped.join(", ")}.` : "",
    ].filter(Boolean).join(" ");
  }

  function shareFromBot(
    botId: string,
    name: string,
    receipt?: { threadId: string; messageId: string; expectSha256?: string },
  ): SkillShareRecord | { error: string; stale?: true } {
    const bots = shareBotsNow();
    const author = bots.find((bot) => bot.id === botId);
    if (!author) return { error: "unknown bot" };
    const shared = shareLearnedSkill({
      author, bots, name, patchAssigned,
      audience: sourceAudience(author, receipt?.threadId),
      ...(receipt?.expectSha256 ? { expectSha256: receipt.expectSha256 } : {}),
    });
    if (receipt && !("stale" in shared)) {
      const message = store.messagesFor(receipt.threadId).find((candidate) => candidate.id === receipt.messageId);
      const card = message?.card;
      const request = card?.skillRequest;
      if (card && request) {
        const { shareError: _shareError, ...rest } = request;
        store.patchMessage(receipt.threadId, receipt.messageId, {
          card: { ...card, skillRequest: "error" in shared ? { ...request, shareError: shared.error } : { ...rest, shared } },
        });
      }
    }
    return shared;
  }

  function applySharedUpdate(
    from: BotRecord,
    threadId: string,
    change: { name: string; skillMd: string; gist?: string; expectSha256: string | undefined },
    direct: DirectApply,
  ): { name: string; summary: string; shared: string } | { error: string } {
    const bots = shareBotsNow();
    const self = bots.find((bot) => bot.id === from.id);
    if (!self) return { error: "unknown bot" };
    if (!change.expectSha256) {
      return { error: `skill "${change.name}" is shared with your team: call skills_list, read the skill, and pass the revision it lists as base_revision` };
    }
    const updated = updateSharedLearnedSkill({
      bot: self,
      bots,
      name: change.name,
      skillMd: change.skillMd,
      expectSha256: change.expectSha256,
      patchAssigned,
      assignOnward: mode() === "auto",
      audience: sourceAudience(self, threadId),
    });
    if ("error" in updated) return updated;
    const gist = redactSecretsInText(change.gist ?? "").replace(/\s+/g, " ").trim().slice(0, 240) || updated.description.slice(0, 240);
    const receipt = deps.appendSkillRequestCard({
      botId: from.id,
      threadId,
      applied: true,
      previous: { preview: updated.previous.skillMd, source: updated.previous.source },
      shared: updated.share,
      staged: {
        id: randomUUID(),
        action: "update",
        name: change.name,
        gist,
        source: updated.previous.source,
        files: [{ path: "SKILL.md", content: updated.content }],
        sha256: updated.sha256,
        warnings: updated.warnings,
      },
    });
    appendDecision(DATA_DIR, { threadId, requestId: receipt.requestId, botId: from.id, botName: from.name,
      tool: "stage_skill", summary: receipt.summary, decision: "auto-approved", source: direct });
    return { name: change.name, summary: `Shared skill ${change.name} updated.`, shared: summaryLine(updated.share) };
  }

  function applySharedRename(
    from: BotRecord,
    threadId: string,
    change: { name: string; to: string; baseRevision: string | undefined },
    direct: DirectApply,
  ): { name: string; from: string; summary: string } | { error: string } {
    if (!direct) return { error: "this conversation cannot rename a shared team skill" };
    const bots = shareBotsNow();
    const self = bots.find((bot) => bot.id === from.id);
    const entry = readSkillLibraryIndex()[change.name];
    if (!self || !entry || !self.assignedSkills?.includes(change.name)) return { error: `no shared skill named "${change.name}"` };
    if (!entry.source.startsWith(LEARN_SOURCE_PREFIX)) return { error: `skill "${change.name}" was imported — it cannot be renamed from here` };
    if (entry.reviewState !== "approved") return { error: `the library's "${change.name}" is switched off` };
    const audience = sourceAudience(self, threadId);
    const departments = readDepartmentSkills(skillsLibraryRoot());
    const wider = bots.filter((other) => other.id !== self.id
      && libraryGrantFor(other, other.assignedSkills ?? [], { departments })(entry) !== null
      && !audienceWithin(other.visibility, audience));
    if (wider.length) {
      return { error: `skill "${change.name}" is also on for ${wider.map((other) => other.name).join(", ")}, which more people can see than can see this conversation — it is not renamed from here` };
    }
    const read = change.baseRevision?.trim().toLowerCase() ?? "";
    if (read.length < SHARED_REVISION_CHARS || !entry.sha256.startsWith(read)) {
      return { error: `skill "${change.name}" changed since it was read — read it again first` };
    }
    if (readLibrarySkillFile(change.name) === null) return { error: "stored SKILL.md changed after review — restore or remove it before proposing a rename" };
    const renamed = renameLibrarySkill({
      from: change.name,
      to: change.to,
      expectSha256: entry.sha256,
      bots: store.bots,
      botsLoaded: !store.botsUnreadable,
      patchAssigned,
    });
    if ("stale" in renamed) return { error: `skill "${change.name}" changed since it was read — read it again first` };
    if ("error" in renamed) return renamed;
    const preview = readLibrarySkillFile(change.to) ?? "";
    const gist = redactSecretsInText(change.to).replace(/\s+/g, " ").trim().slice(0, 240);
    const receipt = deps.appendSkillRequestCard({
      botId: from.id,
      threadId,
      applied: true,
      staged: {
        id: randomUUID(),
        action: "rename",
        name: change.to,
        from: change.name,
        gist,
        source: entry.source,
        files: [{ path: "SKILL.md", content: preview }],
        sha256: renamed.sha256,
        warnings: renamed.warnings,
      },
    });
    appendDecision(DATA_DIR, { threadId, requestId: receipt.requestId, botId: from.id, botName: from.name,
      tool: "stage_skill", summary: receipt.summary, decision: "auto-approved", source: direct });
    return { name: change.to, from: change.name, summary: `Renamed skill ${change.name} to ${change.to}.` };
  }

  return {
    listBotSkills,

    /** Switches a workspace or linked-folder skill on or off for one bot; null when the bot does not have it. */
    toggleWorkspaceSkill(bot: BotRecord, name: string, enabled: boolean): SkillListing | null {
      return toggleWorkspaceSkillForBot(wsBot(bot), name, enabled);
    },
    readBotSkillFile,
    readBotSkillFiles,

    mode,

    conversationStartedAt,

    conversationSkills,

    /** A turn's skills index, or the preview's without a thread: the bot's own and library skills, then the ones from
     * this computer, then the ones the project in `cwd` ships, each with a budget of its own. */
    vmProjectIndex(bot: BotRecord, threadId: string, instance: TurnInstance, vmWorkspace?: string, cwd?: string | null): string {
      return vmWorkspace ? projectSkillsPrompt(projectFor(bot, threadId, cwd, instance, vmWorkspace), vmWorkspace) : "";
    },

    skillsIndex(bot: BotRecord, threadId: string | undefined, instance?: TurnInstance, cwd?: string | null): string {
      const assigned = threadId === undefined ? (skillsLibraryEnabled(cfg) ? bot.assignedSkills ?? [] : undefined) : conversationSkills(bot, threadId);
      const resolvedNames = new Set(resolveBotSkills(liveBot(bot), assigned).map((skill) => skill.name));
      const ws = workspaceSkillsForBot(wsBot(bot), resolvedNames);
      const available = modelInvocableSkills(importsFor(bot, assigned, instance)).filter((skill) => !ws.some((one) => one.name === skill.name));
      const listed = listedImports(bot, available);
      const thread = threadId ?? bot.threadId;
      const project = thread ? projectInUse(bot, thread, cwd, instance, assigned) : [];
      return skillsSystemPrompt(liveBot(bot), assigned, threadId === undefined ? undefined : conversationStartedAt(threadId)) +
        workspaceSkillsPrompt(modelInvocableSkills(ws)) +
        importedSkillsPrompt(listed, available.length - listed.length) + projectSkillsPrompt(project) +
        (skillsLibraryEnabled(cfg) || !skillBurgerEnabled(cfg) ? "" : workflowSkillsPrompt(bot.id, undefined, new Set(listSkills(bot.id).map((skill) => skill.name)))); // with the library on, saved workflows are every-bot library skills already
    },

    /** The imported skills a turn links into its task folder: the same ones its index lists, so an engine that loads
     * skill folders by itself sees no more than the prompt does. */
    turnImports(bot: BotRecord, threadId: string, instance?: TurnInstance): ImportedSkillView[] {
      const assigned = conversationSkills(bot, threadId);
      const ws = workspaceSkillsForBot(wsBot(bot), new Set(resolveBotSkills(liveBot(bot), assigned).map((skill) => skill.name)));
      const imported = listedImports(bot, modelInvocableSkills(importsFor(bot, assigned, instance))).filter((skill) => !ws.some((one) => one.name === skill.name));
      return [...modelInvocableSkills(ws), ...imported];
    },

    turnSkillFiles,

    /** `cwd`: the turn's folder, whose project skills win over the person's own of the same name. */
    turnSettings(bot: BotRecord, threadId: string, instance: TurnInstance, restrictsMcp: boolean, cwd?: string) {
      return {
        ...settingsTurnFields(cfg, DATA_DIR, restrictsMcp, undefined, cwd),
        ...(instance.driverKind === "antigravityAgent" ? { skillFiles: turnSkillFiles(bot, threadId, instance) } : skillReadRoots(bot)),
      };
    },

    /** Each `/name` called for one of the bot's own, library or imported skills, one its engine loads by itself, or one its
     * project ships. `lines` are the turn's own lines when it is a person's turn: only words they typed can call a skill
     * past the start of the text. `privateOnly`: the conversation keeps a private folder, as `store.pinTaskCwd` is told. */
    expandSkillCommand(bot: BotRecord, threadId: string, text: string, instance?: TurnInstance, lines: ReadonlyArray<{ sendId?: string; text?: string }> = [], ownStart = false, privateOnly = false): string {
      const typed = typedWords(threadId, lines);
      const mentioned = skillCalls(text, typed, ownStart);
      if (!mentioned.length) return text;
      const assigned = skillsLibraryEnabled(cfg) ? liveAssigned(bot) : undefined;
      const files = enabledSkillFiles(liveBot(bot), mentioned, assigned);
      const add = (skills: readonly ImportedSkillView[]) => {
        for (const skill of skills) if (mentioned.includes(skill.name) && !files.has(skill.name)) files.set(skill.name, skill.file);
      };
      if (files.size < mentioned.length) add(workspaceSkillsForBot(wsBot(bot), new Set()));
      if (files.size < mentioned.length) add(importsFor(bot, assigned, instance));
      const engine = files.size < mentioned.length ? engineOf(instance ?? deps.instanceOf?.(bot.modelSelection.instanceId)) : undefined;
      const cwd = engine ? threadFolder(bot, threadId, privateOnly) : null;
      if (files.size < mentioned.length) {
        // A skill switched off on the Skills page stays off, even when the engine holds one of the same name.
        const switched = new Set([...resolveBotSkills(liveBot(bot), assigned), ...importedSkillListings(bot.id, new Set())]
          .filter((skill) => !skill.enabled).map((skill) => skill.name));
        add(nativesFor(bot, threadId, instance, cwd).filter((skill) => !switched.has(skill.name) && isNativeSkillEnabled(bot.id, skill.name)));
      }
      if (files.size < mentioned.length) add(projectInUse(bot, threadId, cwd, instance, assigned).filter((skill) => !skill.modelOnly));
      // A Skill Burger runs exactly with run_workflow, from any bot.
      const burgers = !skillBurgerEnabled(cfg) ? [] : mentioned.flatMap((name) => { const found = !files.has(name) && findWorkflowSkill(bot.id, name); return found ? [{ name, found }] : []; });
      for (const { name } of burgers) if (!files.has(name)) files.set(name, librarySkillFilePath(name));
      const expanded = skillCommandTurnText(text, files, typed, ownStart);
      return burgers.length ? `${expanded}\n\n${burgers.map(({ name, found }) => `/${name} is a saved Skill Burger: run it with the run_workflow tool (name "${name}"), filling its args from the request, rather than by hand.${burgerInputs(found.workflow)}`).join(" ")}` : expanded;
    },

    shareNote(bot: BotRecord, threadId: string, enabled: boolean): TurnShareNote {
      if (!enabled || !skillsLibraryEnabled(cfg)) return NO_TURN_NOTE;
      try {
        const note = prepareShareNote(bot.id, threadId, liveAssigned(bot), conversationStartedAt(threadId), listSkills(bot.id).map((skill) => skill.name));
        if (!note.text) return NO_TURN_NOTE;
        return { text: note.text, after: (dispatch) => dispatch.then((value) => { if (!(value as { slashCommand?: boolean } | null)?.slashCommand) commitNote(note.commit); return value; }) };
      } catch (error) {
        console.warn(`[skills-library] could not prepare the shared-skill note: ${errorText(error)}`);
        return NO_TURN_NOTE;
      }
    },

    reviewSkills<T extends { name: string }>(botId: string, own: T[]): Array<T | {
      name: string; description: string; editable: boolean; enabled: boolean; sha256: string; body?: string | null;
    }> {
      const bot = store.bot(botId);
      if (mode() === "off" || !bot) return own;
      const ownNames = new Set(own.map((skill) => skill.name));
      const shared = resolveBotSkills(bot, bot.assignedSkills ?? [])
        .filter((skill) => !ownNames.has(skill.name))
        .map((skill) => {
          const canEdit = editable(botId, skill.name);
          return { name: skill.name, description: skill.description, editable: canEdit, enabled: skill.enabled, sha256: skill.sha256,
            ...(canEdit ? { body: readLibrarySkillFile(skill.name) } : {}) };
        });
      return [...own, ...shared];
    },

    sharedSha: (botId: string, name: string): string | null =>
      editable(botId, name) ? readSkillLibraryIndex()[name]?.sha256 ?? null : null,

    editable,

    applyReviewUpdate(bot: BotRecord, threadId: string, change: { name: string; skillMd: string; gist: string; baseSha256?: string }, direct: DirectApply):
      { ok: true } | { ok: false; error: string } {
      const updated = applySharedUpdate(bot, threadId, {
        name: change.name, skillMd: change.skillMd, gist: change.gist || undefined, expectSha256: change.baseSha256,
      }, direct);
      return "error" in updated ? { ok: false, error: updated.error } : { ok: true };
    },

    harnessUpdate(from: BotRecord, threadId: string, name: string, skillMd: string, gist: unknown, baseRevision: unknown, direct: DirectApply | null):
      [status: number, body: Record<string, unknown>] {
      if (!direct) return [422, { state: "failed", error: "this conversation cannot update a shared team skill" }];
      const updated = applySharedUpdate(from, threadId, {
        name, skillMd, gist: typeof gist === "string" ? gist : undefined, expectSha256: typeof baseRevision === "string" ? baseRevision : undefined,
      }, direct);
      if ("error" in updated) return [422, { state: "failed", error: updated.error }];
      return [201, { state: "applied", name: updated.name, action: "update", summary: updated.summary, shared: updated.shared }];
    },

    harnessRename(from: BotRecord, threadId: string, name: string, to: string, baseRevision: unknown, direct: DirectApply | null):
      [status: number, body: Record<string, unknown>] {
      if (!direct) return [422, { state: "failed", error: "this conversation cannot rename a shared team skill" }];
      const renamed = applySharedRename(from, threadId, { name, to, baseRevision: typeof baseRevision === "string" ? baseRevision : undefined }, direct);
      if ("error" in renamed) return [422, { state: "failed", error: renamed.error }];
      return [201, { state: "applied", name: renamed.name, action: "rename", summary: renamed.summary }];
    },

    harnessListing(botId: string, skills: SkillListing[]): Array<SkillListing & { revision?: string }> {
      const listed = modelInvocableSkills(skills);
      if (mode() === "off") return listed;
      return listed.map((skill) => !skill.editable && editable(botId, skill.name)
        ? { ...skill, editable: true, revision: skill.sha256.slice(0, SHARED_REVISION_CHARS) }
        : skill);
    },

    /** A settlement still pending keeps its stage bound to the private copy, so it waits for the receipt's Share button. */
    afterOwnApply<T extends { settlementPending?: boolean }>(botId: string, threadId: string, staged: { id: string; name: string }, applied: T):
      T & { shared?: string; shareError?: string } {
      if (mode() !== "auto" || applied.settlementPending) return applied;
      const receipt = store.messagesFor(threadId).findLast((message) => message.card?.skillRequest?.stagedId === staged.id);
      const shared = shareFromBot(botId, staged.name, receipt ? { threadId, messageId: receipt.id } : undefined);
      return "error" in shared ? { ...applied, shareError: shared.error } : { ...applied, shared: summaryLine(shared) };
    },

    shareFromReceipt(threadId: string, requestId: string):
      | { ok: true; shared: SkillShareRecord }
      | { ok: false; status: number; error: string } {
      if (mode() === "off") return { ok: false, status: 404, error: "sharing learned skills is not enabled" };
      const message = store.messagesFor(threadId).find((candidate) => candidate.card?.requestId === requestId);
      const card = message?.card;
      const request = card?.skillRequest;
      if (!message || !card || !request) return { ok: false, status: 404, error: "this skill is no longer in the conversation" };
      if (!card.autoApplied || card.answered !== "allow" || card.undone || isSkillSwitchAction(request.action)) {
        return { ok: false, status: 409, error: "only a new or updated skill that applied and was not undone can be shared" };
      }
      if (request.shared) return { ok: true, shared: request.shared };
      const botId = message.from?.botId ?? store.botByThread(threadId)?.id;
      if (!botId || botId !== request.botId) return { ok: false, status: 403, error: "this skill belongs to a different bot" };
      const shared = shareFromBot(botId, request.name, { threadId, messageId: message.id, expectSha256: request.sha256 });
      if ("stale" in shared) return { ok: false, status: 409, error: shared.error };
      return "error" in shared ? { ok: false, status: 422, error: shared.error } : { ok: true, shared };
    },

    shareFromBot,

    undoReceipt(botId: string, threadId: string, message: Message, request: SkillRequestCardData & { action: "create" | "update"; shared: SkillShareRecord }): UndoResult {
      const undone = undoSharedLearnedSkill({
        authorId: botId,
        name: request.name,
        action: request.action,
        share: request.shared,
        ...(request.previous ? { previous: { skillMd: request.previous.preview, source: request.previous.source } } : {}),
        bots: shareBotsNow(),
        patchAssigned,
      });
      if ("stale" in undone) return { claimed: true, state: "invalid", error: UNDO_STALE, status: 409, stale: true };
      if ("error" in undone) return { claimed: true, state: "invalid", error: undone.error, status: 409 };
      if (message.card) store.patchMessage(threadId, message.id, { card: { ...message.card, undone: true } });
      return { claimed: true, state: "undone" };
    },

    undoRename(botId: string, threadId: string, message: Message, request: SkillRequestCardData & { action: "rename" }): UndoResult {
      if (!request.from) return { claimed: true, state: "invalid", error: "This change can't be undone here.", status: 409 };
      const entry = readSkillLibraryIndex()[request.name];
      if (!entry || entry.sha256 !== request.sha256 || readLibrarySkillFile(request.name) === null) {
        return { claimed: true, state: "invalid", error: UNDO_STALE, status: 409, stale: true };
      }
      const bots = shareBotsNow();
      const self = bots.find((bot) => bot.id === botId);
      if (!self) return { claimed: true, state: "invalid", error: `no shared skill named "${request.name}"`, status: 409 };
      // The forward rename refuses a wider audience, so its undo must too: neither may move a skill other people see.
      const audience = sourceAudience(self, threadId);
      const departments = readDepartmentSkills(skillsLibraryRoot());
      const wider = bots.filter((other) => other.id !== self.id
        && libraryGrantFor(other, other.assignedSkills ?? [], { departments })(entry) !== null
        && !audienceWithin(other.visibility, audience));
      if (wider.length) {
        return { claimed: true, state: "invalid", status: 409, error: `skill "${request.name}" is also on for ${wider.map((other) => other.name).join(", ")}, which more people can see than can see this conversation — it is not renamed from here` };
      }
      const renamed = renameLibrarySkill({
        from: request.name,
        to: request.from,
        expectSha256: request.sha256,
        bots: store.bots,
        botsLoaded: !store.botsUnreadable,
        patchAssigned,
      });
      if ("stale" in renamed) return { claimed: true, state: "invalid", error: UNDO_STALE, status: 409, stale: true };
      if ("error" in renamed) return { claimed: true, state: "invalid", error: renamed.error, status: 409 };
      if (message.card) store.patchMessage(threadId, message.id, { card: { ...message.card, undone: true } });
      return { claimed: true, state: "undone" };
    },
  };
}

export type SkillsLibraryHost = ReturnType<typeof createSkillsLibraryHost>;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function commitNote(commit: () => void): void {
  try {
    commit();
  } catch (error) {
    console.warn(`[skills-library] could not record the shared-skill note: ${errorText(error)}`);
  }
}
