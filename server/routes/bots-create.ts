import { z } from "zod";

import type { BotCreateResponse, WireBot } from "../../shared/wire.ts";
import { freshLook, NEW_BOT_FINISH } from "../bot-look.ts";
import { LINK_PREFIX } from "../bot-link/protocol.ts";
import { validateBotCwd } from "../bot-cwd.ts";
import { parseBotProfilePatch } from "../bot-profile.ts";
import { parseVisibility } from "../bot-visibility.ts";
import type { createCloudRoutineAuthors } from "../cloud-lending.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import { recordMade } from "../cloud-copy-made.ts";
import type { ModelSelection } from "../contracts.ts";
import type { hostedModelPolicy } from "../hosted-models.ts";
import { MAX_MCP_SERVERS_TOTAL, mcpServerNameError } from "../mcp-registry.ts";
import { journalMemoryWrite } from "../memory-journal.ts";
import type { DepartmentBotDefaults } from "../../shared/departments.ts";
import { mergeBotCreationDefaults } from "../department-defaults.ts";
import { resolveBotCreationDefaults } from "../new-bot-defaults.ts";
import { PRESET_UNAVAILABLE_MESSAGE, applyPresetToBot, presetOffered, type OrgInstallStatus, type PresetStore } from "../presets.ts";
import { adminOnlyBotSetting, memberBotCreateViolation, type RequestAuth } from "../request-auth.ts";
import type { RoutineManager } from "../routines.ts";
import { installOrgSkill, installSkill, parseSkillMd, setSkillEnabled } from "../skills.ts";
import type { BotRecord, Store } from "../store.ts";
import type { TeamPeople } from "../team-people.ts";
import type { RuleRefusal } from "../team-rules.ts";
import { writeMemoryFile, writeMemoryTopic } from "../workspace.ts";
import { refusalBody, userError } from "../user-errors.ts";
import type { ServerErrorBody } from "../../shared/server-text.ts";
import { botLimitRefusal } from "../bot-limit.ts";
import { arrivalMark, personalTeam } from "../bot-moves.ts";
import { PASS, type RouteHandler } from "./table.ts";

export type ModelSelectionCheck = { ok: true; selection: ModelSelection } | ({ ok: false; status: number } & ServerErrorBody);

export interface BotCreateRouteDeps {
  store: Store;
  cfg: AppConfig;
  presetStore: Pick<PresetStore, "resolve">;
  orgInstallStatuses(): ReadonlyMap<string, OrgInstallStatus>;
  /** A hosted (company) workspace: Full access comes only from its policy. */
  hostedWorkspace: boolean;
  hostedFullAccessRefusal: string;
  desktopManaged: boolean;
  /** The place a new bot works on when neither its request nor the New bot defaults name one: on the desktop app,
   * This computer, where it can use the person's own files and apps; undefined (Auto) everywhere else. */
  newBotComputer?(selection: ModelSelection): "local" | undefined;
  maxWorkspaceBots: number;
  /** Whether this server's operator can raise that limit. */
  botLimitRaisable?: boolean;
  /** Whether this bot is paused: a Starter Cloud keeps only so many awake, and one made past them starts paused. */
  paused(botId: string): boolean;
  cloudOwnerKey: string | null;
  hostedModels: ReturnType<typeof hostedModelPolicy>;
  cloudRoutineAuthors: ReturnType<typeof createCloudRoutineAuthors> | null;
  routines(): RoutineManager | null;
  storedAvatarExists(avatarUrl: string): boolean;
  defaultSelection(): Promise<ModelSelection>;
  checkedModelSelection(raw: unknown, current?: { selection: ModelSelection; busy: boolean }, requireAvailableModel?: boolean): ModelSelectionCheck;
  cloudOwnerSession(auth: RequestAuth): boolean;
  wireBot(bot: BotRecord): WireBot;
  /** A Team Cloud: a new bot records who created it, and may name who it reports to. */
  team?: { name: string; people: Pick<TeamPeople, "has"> } | null;
  /** Starts writing personal answers for a new bot's setup card; never awaited. */
  personaliseSetupCard?(bot: BotRecord): void;
  /** Why the team's rules let this person make no bot, or null. */
  makeRefusal?(auth: RequestAuth): RuleRefusal | null;
  /** The Chief of Staff of a scope changed: these bots' flags did. */
  chiefChanged?(changed: readonly BotRecord[]): void;
  /** Optional per-department defaults inherited by newly created bots in that department. */
  departmentDefaults?(section: string): DepartmentBotDefaults | undefined;
  /** The request may make a bot that arrives by a move (`arriving`): the app's own main process on this computer, or My
   * Cloud's owner on My Cloud (index.ts cloudSendOwner); never on a team's Cloud. */
  movesIn?(auth: RequestAuth): boolean;
  /** Why a move makes no bot from that place here now, or null (bot-moves.ts arrivalRefusal). */
  arrivalRefusal?(teamId: string): string | null;
}

const arrivingSchema = z.object({ team: z.object({ id: z.string().regex(/^[\w-]{1,128}$/u).refine(personalTeam), name: z.string().trim().min(1).max(80) }) }).strict();

const OWN_ID = /^[\w-]{8,128}$/;

/** A bot sent from the person's other computer keeps its id and its conversation's, so later sends and Bring newer
 * chats find it. Only ids in the server's own form, and only while nothing here uses them, compared as the roster compares
 * them: exact case, and case-insensitively too. A bot whose id differs from one here only by case could otherwise be
 * brought in beside it, and every id a teammate writes would then be ambiguous between the two. */
export function keptBotIds(body: Record<string, unknown>, store: Pick<Store, "bot" | "botByThread" | "groupByThread"> & { bots: ReadonlyArray<Pick<BotRecord, "id">> }): { id?: string; threadId?: string } | { error: string } {
  const { id, threadId } = body;
  if (id === undefined && threadId === undefined) return {};
  if (typeof id !== "string" || !OWN_ID.test(id) || (threadId !== undefined && (typeof threadId !== "string" || !OWN_ID.test(threadId)))) {
    return { error: "id and threadId must be ids of letters, digits, - and _ (8 to 128)" };
  }
  // This place admits no id shaped like another place's address (`link-<place key>-<id there>`): everything that settles
  // an address reads such an id as a bot elsewhere, so no bot here may carry one. In any case, as this route compares
  // ids case-insensitively too.
  if (id.toLowerCase().startsWith(LINK_PREFIX)) {
    return { error: `id must not begin with "${LINK_PREFIX}": that is how a bot in another place is addressed here` };
  }
  if (store.bot(id) || store.botByThread(id) || store.groupByThread(id)) return { error: "a bot with this id already exists here" };
  const folded = id.toLowerCase();
  if (store.bots.some(bot => bot.id.toLowerCase() === folded)) return { error: "a bot with this id already exists here" };
  if (threadId !== undefined && (threadId === id || store.bot(threadId) || store.botByThread(threadId) || store.groupByThread(threadId))) {
    return { error: "this conversation id is already used here" };
  }
  return { id, ...(threadId === undefined ? {} : { threadId }) };
}

/** The fields a request to make a bot asks for itself. The New bot defaults it may take are the host owner's choice. */
function askedSettings(body: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, threadId: _threadId, useDefaults: _useDefaults, settings, ...asked } = body;
  return { ...(settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {}), ...asked };
}

export function createBotCreateRoutes(deps: BotCreateRouteDeps): RouteHandler {
  const {
    store, cfg, presetStore, orgInstallStatuses,
    hostedWorkspace: HOSTED_WORKSPACE, hostedFullAccessRefusal: HOSTED_FULL_ACCESS_REFUSAL, desktopManaged: DESKTOP_MANAGED,
    maxWorkspaceBots: MAX_WORKSPACE_BOTS, cloudOwnerKey: CLOUD_OWNER_KEY,
    hostedModels, cloudRoutineAuthors,
    storedAvatarExists, defaultSelection, checkedModelSelection, cloudOwnerSession, wireBot,
  } = deps;
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const routines = deps.routines();
    if (method === "POST" && path === "/api/bots") {
      let body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "bot must be a JSON object" });
      }
      const refused = deps.makeRefusal?.(auth);
      if (refused) return json(res, 403, refused);
      // A bot arriving by a move (bot-moves.ts) is made held, hidden and taking no turn, so it is never live here beside
      // the place it comes from, not even until the move holds it.
      const { arriving: askedArrival, copied: askedCopy, ...unmarked } = body as Record<string, unknown>;
      body = unmarked;
      // A bot a copy makes (Copy to My Cloud) starts archived and asking before it acts, never wider than the computer's,
      // until the copy fills it; what it was made with is kept for that copy (cloud-copy-made.ts).
      const copied = askedCopy === true && auth.kind === "session" && auth.scopes.includes("admin");
      if (copied) {
        const settings = unmarked.settings && typeof unmarked.settings === "object" && !Array.isArray(unmarked.settings) ? unmarked.settings : {};
        body = { ...unmarked, useDefaults: false, settings: { ...settings, approvalMode: "ask" } };
      }
      let arriving: z.infer<typeof arrivingSchema> | null = null;
      if (askedArrival !== undefined) {
        if (!deps.movesIn?.(auth)) return json(res, 403, { error: "forbidden: only a move makes a bot that arrives" });
        const parsed = arrivingSchema.safeParse(askedArrival);
        if (!parsed.success || typeof unmarked.id !== "string") return json(res, 400, { error: "send arriving: { team: { id, name } } with the bot's own id" });
        const refusal = deps.arrivalRefusal?.(parsed.data.team.id);
        if (refusal) return json(res, 409, { error: refusal });
        arriving = parsed.data;
        // It brings its own settings; nothing of this place's New bot defaults (a routine, say) is added to it.
        body = { ...unmarked, useDefaults: false };
      }
      if (req.headers["x-openmausbot-companion"] === "1") {
        const field = adminOnlyBotSetting(askedSettings(body));
        if (field) {
          return json(res, 403, { error: `forbidden: a paired device may say who a new bot is and how it looks, not "${field}"; set that on the host computer` });
        }
      }
      if (auth.kind === "session" && !auth.scopes.includes("admin")) {
        if (!deps.team || auth.session.membershipAuthority !== "team" || !auth.session.email) return json(res, 403, userError("serverError.auth.lacksScope", { scope: "admin" }));
        const field = memberBotCreateViolation(body);
        if (field) return json(res, 403, { error: `forbidden: "${field}" is an admin's to set` });
        // The saved New bot defaults are an admin's choices, some of them an admin's alone to make.
        body = { ...body, useDefaults: false };
      }
      const kept = keptBotIds(body, store);
      if ("error" in kept) return json(res, kept.error.includes("already") ? 409 : 400, { error: kept.error });
      const { id: _id, threadId: _threadId, ...rest } = body;
      body = rest;
      const requestedSection = typeof body.section === "string" ? body.section.trim() : "";
      const effectiveDefaults = mergeBotCreationDefaults(cfg.newBotDefaults, requestedSection ? deps.departmentDefaults?.(requestedSection) : undefined);
      const template = resolveBotCreationDefaults(effectiveDefaults, body);
      const settings = template.profile;
      if (body.preset !== undefined && (typeof body.preset !== "string" || !/^[\w-]{1,64}$/.test(body.preset))) {
        return json(res, 400, { error: "preset must be a preset id from New bot" });
      }
      const resolvedPreset = typeof body.preset === "string" ? presetStore.resolve(body.preset) : null;
      const preset = resolvedPreset && presetOffered(resolvedPreset.row, orgInstallStatuses()) ? resolvedPreset : null;
      if (body.preset !== undefined && !preset) return json(res, 404, { error: PRESET_UNAVAILABLE_MESSAGE });
      body = { ...body, ...settings, name: settings.name };
      // Custom comes only through the desktop's private channel.
      if (settings.approvalMode === "custom") {
        return json(res, 403, { error: "Custom approval requires the desktop permission flow. Use the bot creation dialog or choose another level for API creation." });
      }
      if (settings.approvalMode === "full" && HOSTED_WORKSPACE) return json(res, 403, { error: HOSTED_FULL_ACCESS_REFUSAL });
      if (settings.computer === "local" && settings.approvalMode === "auto" && body.acknowledgeLocalAuto !== true) {
        return json(res, 400, { error: "Auto mode on this computer requires confirming the warning first (acknowledgeLocalAuto)" });
      }
      if (settings.avatarUrl && !storedAvatarExists(settings.avatarUrl)) {
        return json(res, 400, { error: "avatarUrl must reference an existing stored image" });
      }
      if (settings.browserProfile && settings.browserProfile !== "guest" && !(cfg.browserProfiles ?? []).some(profile => profile.id === settings.browserProfile)) {
        return json(res, 400, { error: "browserProfile must name an existing browser profile" });
      }
      if (settings.mcpServers?.some(name => mcpServerNameError(name) !== null) || (settings.mcpServers?.length ?? 0) > MAX_MCP_SERVERS_TOTAL) {
        return json(res, 400, { error: "Invalid MCP server selection" });
      }
      if (settings.managedSections?.length) {
        if (!settings.chiefOfStaff || settings.managedSections.some(name => name !== "" && !store.sections.includes(name))) {
          return json(res, 400, userError("serverError.department.chiefOnlyExtra"));
        }
        if (body.acknowledgePeerScope !== true) return json(res, 400, userError("serverError.department.confirmExtra"));
        if (auth.kind === "loopback" && !DESKTOP_MANAGED && store.bots.some(bot => bot.busy)) {
          return json(res, 409, { error: "Stop running bots before granting access to another department" });
        }
      }
      const checkedCwd = validateBotCwd(settings.cwd ?? null);
      if (!checkedCwd.ok) return json(res, 400, { error: checkedCwd.error });
      if (body.requireAvailableModel !== undefined && typeof body.requireAvailableModel !== "boolean") {
        return json(res, 400, { error: "requireAvailableModel must be true or false" });
      }
      if (body.requireAvailableModel === true && body.modelSelection === undefined) {
        return json(res, 400, { error: "requireAvailableModel requires modelSelection" });
      }
      const profileInput = Object.fromEntries(
        ["name", "title", "description"]
          .filter((key) => body[key] !== undefined)
          .map((key) => [key, body[key]]),
      );
      const profile = parseBotProfilePatch(profileInput, true);
      if (!profile.ok) return json(res, 400, { error: profile.error });
      let section: string | undefined;
      if (body.section !== undefined && body.section !== null) {
        if (typeof body.section !== "string") return json(res, 400, { error: "section must be a string" });
        section = body.section.trim() || undefined;
        if (section && section.length > 60) {
          return json(res, 400, { error: "section must be at most 60 characters" });
        }
      }
      const creator = auth.kind === "session" && auth.session.membershipAuthority === "team" ? auth.session.email : undefined;
      let reportsTo: string | undefined;
      if (body.reportsTo !== undefined && body.reportsTo !== null) {
        if (!deps.team) return json(res, 400, userError("serverError.owner.teamOnly"));
        if (typeof body.reportsTo !== "string" || !body.reportsTo.trim()) return json(res, 400, { error: "reportsTo must be an email" });
        const email = body.reportsTo.trim().toLowerCase();
        if (email !== creator?.toLowerCase() && !deps.team.people.has(email)) return json(res, 400, userError("serverError.owner.choose", { team: deps.team.name }));
        reportsTo = email;
      }
      let selection: ModelSelection;
      if (body.modelSelection === undefined) {
        selection = await defaultSelection();
      } else {
        let checked = checkedModelSelection(body.modelSelection, undefined, body.requireAvailableModel === true);
        if (!checked.ok && body.requireAvailableModel === true) {
          // The app sends back the default it was offered, which can name a model its engine stands another in for.
          const asIs = checkedModelSelection(body.modelSelection), offered = asIs.ok ? await defaultSelection() : undefined;
          if (asIs.ok && asIs.selection.instanceId === offered?.instanceId && asIs.selection.model === offered.model) checked = asIs;
        }
        if (!checked.ok) return json(res, checked.status, refusalBody(checked));
        selection = checked.selection;
      }
      if (hostedModels && !hostedModels.allows(selection)) return json(res, 400, { error: hostedModels.error() });
      // The capacity check sits beside the synchronous write, after every await.
      if (store.bots.length >= MAX_WORKSPACE_BOTS) {
        return json(res, 409, { error: botLimitRefusal(MAX_WORKSPACE_BOTS, deps.botLimitRaisable) });
      }
      // Apply the audience before creation can announce the bot to members.
      const created = body.visibility === undefined ? null : parseVisibility(body.visibility);
      if (created && !created.ok) return json(res, 400, { error: created.error });
      // Checked again beside the synchronous write: an await above let another request take the same id.
      if (kept.id && "error" in keptBotIds(kept, store)) return json(res, 409, { error: "a bot with this id already exists here" });
      // A bot moved in from another computer keeps its own look; a new one named no look starts in a fresh one, and one named no finish starts Matte.
      const look = kept.id || settings.color || settings.mascotBody ? undefined : freshLook(store.bots);
      const bot = store.createBot({ ...profile.patch, soul: settings.soul, section, modelSelection: selection,
        toolScope: settings.toolScope ?? undefined, color: settings.color ?? look?.color, mascotBody: settings.mascotBody ?? look?.mascotBody,
        mascotMaterial: kept.id || settings.mascotMaterial !== undefined ? undefined : NEW_BOT_FINISH,
        ...(deps.team && creator ? { createdBy: creator } : {}), ...(reportsTo ? { reportsTo } : {}),
        ...(created?.ok ? { visibility: created.visibility } : {}) }, { ...(kept.id ? { ...kept, seedMessages: false } : {}), settle: (made) => {
        const { chiefOfStaff: _chief, managedSections: _managed, toolScope: _toolScope, ...ordinary } = settings;
        store.patchBot(made.id, {
          // Store creation completed the workspace defaults (effort included): the rest of the template must not undo them.
          ...ordinary, name: made.name, section, modelSelection: made.modelSelection,
          mascotExpression: ordinary.mascotExpression ?? undefined,
          avatarUrl: ordinary.avatarUrl || undefined,
          // Auto with Approve for me stays Auto: This computer with it needs the warning only the bot's Settings shows.
          computer: ordinary.computer ?? (ordinary.computer === undefined && ordinary.approvalMode !== "auto" ? deps.newBotComputer?.(selection) : undefined), cwd: checkedCwd.cwd ?? undefined,
          mcpServers: ordinary.mcpServers ?? undefined,
          browserProfile: ordinary.browserProfile || undefined,
          voiceNoteEveryReply: ordinary.voiceNoteEveryReply ?? undefined,
          autoApprove: ordinary.approvalMode === "auto",
          ...(arriving ? { movedTo: arrivalMark(arriving.team, Date.now()), hidden: true } : {}),
          ...(copied ? { hidden: true } : {}),
        } as Partial<BotRecord>);
      } });
      const createdRoutines: Array<{ id: string; enabled: boolean }> = [];
      try {
        const presetSkills = new Set(preset?.preset.skills ?? []);
        const presetNotes = new Set(Object.keys(preset?.preset.seed?.memory ?? {}));
        for (const [file, text] of Object.entries(template.memory)) {
          if (presetNotes.has(file)) continue;
          journalMemoryWrite(bot.id, file, text, { actor: "person", via: "api" });
        }
        if (preset) {
          applyPresetToBot(bot.id, preset, {
            store,
            skills: { install: installSkill, setEnabled: setSkillEnabled, installOrg: installOrgSkill },
            memory: { writeIndex: writeMemoryFile, writeTopic: writeMemoryTopic },
          });
        }
        for (const skill of template.skills) {
          if (presetSkills.has(skill.name)) continue;
          const parsed = parseSkillMd(skill.text);
          if ("error" in parsed || parsed.name !== skill.name) throw Object.assign(new Error("Skill name does not match its contents"), { status: 400 });
          const installed = installSkill(bot.id, skill.source, [{ path: "SKILL.md", content: skill.text }]);
          if ("error" in installed) throw Object.assign(new Error(installed.error), { status: 422 });
          if (skill.enabled) {
            const enabled = setSkillEnabled(bot.id, skill.name, true);
            if ("error" in enabled) throw Object.assign(new Error(enabled.error), { status: 422 });
          }
        }
        // On a Cloud home only the owner's devices create bots: its routines are theirs.
        const ownersRoutines = CLOUD_OWNER_KEY && auth.kind === "session" && cloudOwnerSession(auth) ? CLOUD_OWNER_KEY : null;
        for (const routine of template.routines) {
          const created = routines!.create({ ...routine, botId: bot.id, enabled: false });
          createdRoutines.push({ id: created.id, enabled: routine.enabled !== false });
          if (ownersRoutines) cloudRoutineAuthors?.wrote(created.id, ownersRoutines);
        }
      } catch (error) {
        for (const routine of createdRoutines) routines!.remove(routine.id);
        store.deleteBot(bot.id);
        throw error;
      }
      // Creation is complete: activation errors must not invite a duplicate retry or delete a bot whose routine may have run.
      const warnings: string[] = [];
      if (copied) { try { recordMade(DATA_DIR, store.bot(bot.id) ?? bot); } catch { warnings.push("Bot created; what it was made with was not kept."); } }
      if (settings.chiefOfStaff) {
        try {
          store.patchBot(bot.id, { managedSections: settings.managedSections ?? [] });
          deps.chiefChanged?.(store.setChiefOfStaff(bot.id) ?? []);
        } catch {
          warnings.push("Bot created; review its Chief of Staff setting before delegating work.");
        }
      }
      for (const routine of createdRoutines) if (routine.enabled) {
        try { routines!.update(routine.id, { enabled: true }); }
        catch { warnings.push(`Bot created; routine ${routine.id} could not be activated.`); }
      }
      deps.personaliseSetupCard?.(bot);
      return json(res, 201, {
        ...(warnings.length ? { warnings } : {}), ...(deps.paused(bot.id) ? { paused: true } : {}),
        bot: {
          ...wireBot(bot),
          messages: store.messagesFor(bot.threadId),
          activeLeafId: store.activeLeaf(bot.threadId),
        },
      } satisfies BotCreateResponse<ReturnType<typeof store.messagesFor>[number]>);
    }
    return PASS;
  };
}
