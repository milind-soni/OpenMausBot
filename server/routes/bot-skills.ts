import { z } from "zod";

import { SKILL_FILE_MAX_BYTES } from "../../shared/skill-md.ts";
import type { SessionSlashCommand } from "../../shared/runtime-events.ts";
import type { SkillsLibrarySkillUsageWire } from "../../shared/skill-usage.ts";
import type { AppConfig } from "../config.ts";
import { purgeImportedSkill, readImportedSkills, removeImportedSkillForBot, setImportedSkillEnabled } from "../imported-skills.ts";
import { setNativeSkillEnabled } from "../native-skill-choices.ts";
import { botSkillTemplateSchema } from "../new-bot-defaults.ts";
import { fetchSkillFromSource, skillImportToken } from "../skill-fetch.ts";
import { readDepartmentSkills } from "../department-skills.ts";
import { assignmentsChanged, endChiefOverrides } from "../library-chief-choices.ts";
import { planSkillFolder, SKILL_FOLDER_LIMITS, skillImportSummary } from "../skill-folder.ts";
import { skillBurgerEnabled, workflowSkillListings } from "../skill-burger/store.ts";
import { installLibrarySkill, libraryGrantFor, listLibrarySkills, readLibrarySkillFile, readSkillLibraryIndex, setLibrarySkillDepartments, setLibrarySkillEveryBot, setLibrarySkillOptOut, setLibrarySkillReviewState, renameLibrarySkill, skillsLibraryEnabled, skillsLibraryRoot, unassignLibrarySkill } from "../skill-library.ts";
import { archiveOrphanSkillDir, listBotOrphanSkillDirs, reimportOrphanSkillDir, type OrphanSkillSummary } from "../skill-orphans.ts";
import {
  formatSkillScanWarning, installSkill, listBotSkillsWithOrigin, listSkills, listStagedSkillWrites, parseSkillMd, removeSkill,
  scanSkillText, setSkillEnabled,
  type SkillListing, type StagedSkillWrite,
} from "../skills.ts";
import { fromPairedDevice } from "../request-auth.ts";
import type { BotRecord, Store } from "../store.ts";
import { githubAudience } from "./github-sign-in.ts";
import { withAllBotsOffer } from "./skills-for-all-bots.ts";
import { renameSkillUsage, skillUsageFor } from "../skill-usage.ts";
import { PASS, type RouteHandler } from "./table.ts";

const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;
const LOCAL_FOLDER_BODY_MAX = base64Length(SKILL_FOLDER_LIMITS.bytes) + 512 * 1024;
const localFolderUpload = z.strictObject({
  files: z.array(z.strictObject({
    path: z.string().min(1).max(SKILL_FOLDER_LIMITS.depth * 256 - 1),
    base64: z.string().max(base64Length(SKILL_FOLDER_LIMITS.fileBytes)),
    executable: z.boolean(),
  })).max(SKILL_FOLDER_LIMITS.files),
});

export interface BotSessionCommandsSnapshot {
  instanceId: string;
  commands: SessionSlashCommand[];
}

export interface BotSkillsRouteDeps {
  store: Store;
  cfg: AppConfig;
  listBotSkills(bot: BotRecord, threadId?: string): SkillListing[];
  readBotSkillFile(bot: BotRecord, name: string): string | null;
  toggleWorkspaceSkill(bot: BotRecord, name: string, enabled: boolean): SkillListing | null;
  stagedSkillListing(staged: StagedSkillWrite): Omit<StagedSkillWrite, "files" | "baseSha256" | "baseAppliedStageId">;
  sessionCommands?(botId: string, threadId: string, instanceId?: string): BotSessionCommandsSnapshot | null;
  team: boolean;
}

export function createBotSkillsRoutes(deps: BotSkillsRouteDeps): RouteHandler {
  const { store, cfg, listBotSkills, readBotSkillFile, toggleWorkspaceSkill, stagedSkillListing, team } = deps;
  return async ({ req, res, url, path, method, json, readBody, auth }) => {
    if (method === "GET" && path === "/api/skills") {
      return json(res, 404, { error: "Use GET /api/bots/<bot-id>/skills to list a bot's skills." });
    }
    let m: RegExpMatchArray | null = null;
    // Imports land DISABLED: a person enables one after reading SKILL.md and its scan warnings.
    m = path.match(/^\/api\/bots\/([\w-]+)\/skill-template$/);
    if (m && method === "POST") {
      if (!store.bot(m[1])) return json(res, 404, { error: "no such bot" });
      const checked = botSkillTemplateSchema.safeParse(await readBody(req));
      if (!checked.success) return json(res, 400, { error: checked.error.message });
      const input = checked.data;
      const parsed = parseSkillMd(input.text);
      if ("error" in parsed || parsed.name !== input.name) return json(res, 400, { error: "Skill name does not match its contents" });
      const installed = installSkill(m[1], input.source, [{ path: "SKILL.md", content: input.text }]);
      if ("error" in installed) return json(res, 422, { error: installed.error });
      if (input.enabled) {
        const enabled = setSkillEnabled(m[1], input.name, true);
        if ("error" in enabled) return json(res, 422, { error: enabled.error });
      }
      return json(res, 201, { installed });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/skills$/);
    if (m && method === "GET") {
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      // The thread names a folder on disk: only one of this bot's own threads may pick it.
      const asked = url.searchParams.get("threadId");
      const askedInstanceId = url.searchParams.get("instanceId") || undefined;
      const ownsThread = Boolean(asked && (asked === bot.threadId || store.taskByThread(bot.id, asked)));
      const threadId = asked && store.taskByThread(bot.id, asked) ? asked : bot.threadId;
      const orphans: OrphanSkillSummary[] = listBotOrphanSkillDirs(bot.id)
        .map(({ name, hasSkillMd, fileCount, unsafe }) => ({ name, hasSkillMd, fileCount, unsafe }));
      const sessionCommands = ownsThread && deps.sessionCommands ? deps.sessionCommands(bot.id, asked!, askedInstanceId) : null;
      const sessionFields = sessionCommands
        ? { sessionCommands: sessionCommands.commands, sessionCommandsInstanceId: sessionCommands.instanceId }
        : {};
      if (skillsLibraryEnabled(cfg)) {
        const { skills, library } = listBotSkillsWithOrigin(bot, bot.assignedSkills);
        const names = new Set(skills.map((skill) => skill.name));
        return json(res, 200, {
          skills: withAllBotsOffer(bot, auth, [...skills, ...listBotSkills(bot, threadId).filter((skill) => !names.has(skill.name))]),
          library,
          assignedSkills: store.bot(m[1])!.assignedSkills,
          staged: listStagedSkillWrites(m[1]).map(stagedSkillListing),
          ...(orphans.length ? { orphans } : {}),
          ...sessionFields,
        });
      }
      const skills = listBotSkills(bot, threadId);
      // Only a chat's `/` list names its thread. The settings lists don't, and couldn't switch a burger off for this bot.
      const burgers = asked && skillBurgerEnabled(cfg) ? workflowSkillListings(bot.id, new Set(skills.filter((skill) => skill.enabled).map((skill) => skill.name))) : [];
      return json(res, 200, {
        skills: [...withAllBotsOffer(bot, auth, skills), ...burgers],
        staged: listStagedSkillWrites(m[1]).map(stagedSkillListing),
        ...(orphans.length ? { orphans } : {}),
        ...sessionFields,
      });
    }
    if (m && method === "POST") {
      if (!store.bot(m[1])) return json(res, 404, { error: "no such bot" });
      if (url.searchParams.get("from") === "folder") {
        // Files with their execute bits, beyond the links and written commands the phone adds.
        if (fromPairedDevice(req, auth)) return json(res, 403, { error: "Add a skill folder on your computer." });
        const body = localFolderUpload.safeParse(await readBody(req, LOCAL_FOLDER_BODY_MAX));
        if (!body.success) return json(res, 400, { error: "Expected the contents of one skill folder" });
        let bytes = 0;
        const entries = [];
        for (const { path, base64, executable } of body.data.files) {
          const content = Buffer.from(base64, "base64");
          if (content.toString("base64") !== base64) return json(res, 400, { error: "Invalid skill file encoding" });
          bytes += content.length;
          if (content.length > SKILL_FOLDER_LIMITS.fileBytes || bytes > SKILL_FOLDER_LIMITS.bytes) {
            return json(res, 413, { error: "The skill folder is too large" });
          }
          entries.push({ path, content, executable, kind: "file" as const, size: content.length });
        }
        const installed = installSkill(m[1], "Local folder", entries);
        if ("error" in installed) return json(res, 422, { error: installed.error });
        const { take, skipped } = planSkillFolder(entries);
        return json(res, 201, { installed: [installed], imported: [skillImportSummary(installed.name, take, skipped)], errors: [] });
      }
      const parsed = z.object({ source: z.string().min(1).max(2000) }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "source must be a GitHub or skills.sh URL, or owner/repo" });
      const fetched = await fetchSkillFromSource(parsed.data.source, fetch, undefined, () => skillImportToken(githubAudience(auth, team)));
      if ("error" in fetched) return json(res, 422, { error: fetched.error });
      const results = fetched.skills.map((skill) => ({ skill, result: installSkill(m![1]!, skill.source, skill.files, skill.github) }));
      const errors = results.flatMap(({ result }) => ("error" in result ? [result.error] : []));
      const done = results.flatMap(({ skill, result }) => ("error" in result ? [] : [{ skill, installed: result }]));
      if (!done.length) return json(res, 422, { error: errors.join("; ") || "nothing importable found" });
      const imported = done.map(({ skill, installed }) => skillImportSummary(installed.name, skill.files, skill.skipped));
      return json(res, 201, { installed: done.map(({ installed }) => installed), imported, errors });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/skills\/([a-z0-9-]+)$/);
    if (m && method === "GET") {
      const bot = store.bot(m[1]);
      const text = bot ? readBotSkillFile(bot, m[2]!) : null;
      if (text === null) return json(res, 404, { error: "no such skill" });
      return json(res, 200, { text });
    }
    if (m && method === "PATCH") {
      const parsed = z.object({ enabled: z.boolean() }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "enabled must be true or false" });
      const bot = store.bot(m[1]);
      const shown = bot ? listBotSkills(bot).find((skill) => skill.name === m![2]) : undefined;
      if (bot && shown && "workspaceId" in shown) {
        const toggled = toggleWorkspaceSkill(bot, m[2]!, parsed.data.enabled);
        if (toggled) return json(res, 200, { skill: toggled });
      }
      // A skill from this computer, listed or removed from this bot, that none of its own or library skills shadows.
      if (bot && (shown ? (shown as { origin?: string }).origin === "imported" : Boolean(readImportedSkills()[m![2]!]))) {
        const result = setImportedSkillEnabled(bot.id, m[2]!, parsed.data.enabled);
        if ("error" in result) return json(res, 409, { error: result.error });
        return json(res, 200, { skill: result });
      }
      if (bot && listBotSkills(bot).some((skill) => skill.name === m![2] && "origin" in skill && skill.origin === "native")) {
        const result = setNativeSkillEnabled(bot.id, m[2]!, parsed.data.enabled);
        if ("error" in result) return json(res, 409, { error: result.error });
        const skill = listBotSkills(bot).find((entry) => entry.name === m![2]);
        if (!skill) return json(res, 404, { error: "no such skill" });
        return json(res, 200, { skill });
      }
      const result = setSkillEnabled(m[1]!, m[2]!, parsed.data.enabled);
      if ("error" in result) return json(res, 404, { error: result.error });
      return json(res, 200, { skill: result });
    }
    if (m && method === "DELETE") {
      const bot = store.bot(m[1]!);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const name = m[2]!;
      const removed = removeSkill(bot.id, name);
      if (!("error" in removed)) return json(res, 200, { ok: true });
      if (listSkills(bot.id).some((skill) => skill.name === name)) return json(res, 409, { error: removed.error });
      if (skillsLibraryEnabled(cfg)) {
        const unassigned = unassignLibrarySkill(bot, name, bot.assignedSkills);
        if ("unassigned" in unassigned) {
          if ("assignedSkills" in unassigned) store.patchBot(bot.id, { assignedSkills: unassigned.assignedSkills });
          return json(res, 200, { ok: true });
        }
      }
      const origin = (listBotSkills(bot).find((skill) => skill.name === name) as { origin?: string } | undefined)?.origin;
      if (origin === "imported") {
        const scope = url.searchParams.get("scope");
        if (scope !== null && scope !== "bot" && scope !== "all-bots") return json(res, 400, { error: "scope must be bot or all-bots" });
        if (scope === "all-bots") {
          const purged = purgeImportedSkill(name);
          if ("error" in purged) return json(res, 409, { error: purged.error });
          removeImportedSkillForBot(bot.id, name);
          return json(res, 200, { ok: true, scope: "all-bots", sourceFilesTouched: false });
        }
        const removedForBot = removeImportedSkillForBot(bot.id, name);
        if ("error" in removedForBot) return json(res, 404, { error: removedForBot.error });
        return json(res, 200, { ok: true, scope: "bot", sourceFilesTouched: false });
      }
      if (origin === "native") return json(res, 404, { error: `"${name}" comes from this bot's engine and can't be removed here.` });
      return json(res, 404, { error: removed.error });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/skills\/orphans\/([a-z0-9-]+)\/recover$/);
    if (m && method === "POST") {
      if (!store.bot(m[1]!)) return json(res, 404, { error: "no such bot" });
      if (auth.kind !== "loopback" || auth.trust === "service" || fromPairedDevice(req, auth)) {
        return json(res, 403, { error: "Recover orphaned skill folders on your computer." });
      }
      const parsed = z.strictObject({ action: z.enum(["archive", "reimport-disabled"]) }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: 'action must be "archive" or "reimport-disabled"' });
      if (parsed.data.action === "archive") {
        const result = archiveOrphanSkillDir(m[1]!, m[2]!);
        if ("error" in result) return json(res, result.notFound ? 404 : 422, { error: result.error });
        return json(res, 200, { ok: true, archived: true, ...("unlinkedSymlink" in result ? { unlinkedSymlink: true } : {}) });
      }
      const result = reimportOrphanSkillDir(m[1]!, m[2]!);
      if ("error" in result) return json(res, result.notFound ? 404 : 422, { error: result.error });
      return json(res, 201, { ok: true, skill: result.skill, skipped: result.skipped, archivedOriginal: result.archivedOriginal });
    }

    m = path.match(/^\/api\/skills-library$/);
    if (m && method === "GET") {
      if (!skillsLibraryEnabled(cfg)) return json(res, 404, { error: "skills library is not enabled" });
      const index = readSkillLibraryIndex();
      const usage = skillUsageFor();
      const departments = readDepartmentSkills(skillsLibraryRoot());
      const grants = store.bots.map((bot) => ({ bot, grant: libraryGrantFor(bot, bot.assignedSkills ?? [], { departments }) }));
      const skills: SkillsLibrarySkillUsageWire[] = listLibrarySkills()
        .map((listing): SkillsLibrarySkillUsageWire => ({
          name: listing.name,
          description: listing.description,
          source: listing.source,
          enabled: listing.enabled,
          everyBot: index[listing.name]?.everyBot === true,
          departments: departments.withSkill(listing.name),
          tags: listing.tags ?? [],
          version: index[listing.name]?.package?.release ?? index[listing.name]?.version ?? null,
          importedAt: listing.importedAt,
          ...(listing.license ? { license: listing.license } : {}),
          ...(listing.compatibility ? { compatibility: listing.compatibility } : {}),
          warnings: listing.warnings,
          assignedBots: grants
            .filter(({ grant }) => grant(listing) !== null)
            .map(({ bot }) => ({ id: bot.id, name: bot.name })),
          ...(usage[listing.name] ? { usage: usage[listing.name] } : {}),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return json(res, 200, { skills });
    }
    if (m && method === "POST") {
      if (!skillsLibraryEnabled(cfg)) return json(res, 404, { error: "skills library is not enabled" });
      const parsed = z.object({ text: z.string().min(1) }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "text must be the SKILL.md contents to import" });
      if (Buffer.byteLength(parsed.data.text, "utf8") > SKILL_FILE_MAX_BYTES) {
        return json(res, 422, { error: `SKILL.md is larger than ${SKILL_FILE_MAX_BYTES / 1024}KB` });
      }
      const skill = parseSkillMd(parsed.data.text);
      if ("error" in skill) return json(res, 400, { error: skill.error });
      const installed = installLibrarySkill({
        name: skill.name,
        instructions: parsed.data.text,
        source: "local-import",
        license: skill.license,
        compatibility: skill.compatibility,
        tags: skill.tags,
        warnings: scanSkillText(parsed.data.text).map((code) => formatSkillScanWarning(code)),
        reviewState: "disabled",
      });
      if ("error" in installed) return json(res, 422, { error: installed.error });
      return json(res, 201, { skill: installed });
    }
    m = path.match(/^\/api\/skills-library\/([a-z0-9-]+)$/);
    if (m && method === "GET") {
      if (!skillsLibraryEnabled(cfg)) return json(res, 404, { error: "skills library is not enabled" });
      const text = readLibrarySkillFile(m[1]!);
      if (text === null) return json(res, 404, { error: "no such skill" });
      return json(res, 200, { text });
    }
    if (m && method === "PATCH") {
      if (!skillsLibraryEnabled(cfg)) return json(res, 404, { error: "skills library is not enabled" });
      const parsed = z.object({
        enabled: z.boolean().optional(),
        everyBot: z.boolean().optional(),
        departments: z.array(z.string().min(1).max(60)).max(200).optional(),
        rename: z.string().min(1).max(64).optional(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      }).safeParse(await readBody(req));
      const oneOf = "send exactly one of enabled, everyBot, departments or rename";
      if (!parsed.success) return json(res, 400, { error: oneOf });
      const body = parsed.data;
      const set = [body.enabled !== undefined, body.everyBot !== undefined, body.departments !== undefined, body.rename !== undefined];
      if (set.filter(Boolean).length !== 1) return json(res, 400, { error: oneOf });
      if (body.departments !== undefined) {
        const given = setLibrarySkillDepartments(m[1]!, body.departments);
        if ("absent" in given) return json(res, 404, { error: `no library skill named "${m[1]}"` });
        if ("error" in given) return json(res, 422, { error: given.error });
        return json(res, 200, given);
      }
      if (body.rename !== undefined) {
        if (!body.sha256) return json(res, 400, { error: "sha256 is required to rename a library skill" });
        const renamed = renameLibrarySkill({
          from: m[1]!,
          to: body.rename,
          expectSha256: body.sha256,
          bots: store.bots,
          botsLoaded: !store.botsUnreadable,
          patchAssigned: (botId, assignedSkills) => store.patchBot(botId, { assignedSkills }),
        });
        if ("stale" in renamed) return json(res, 409, { error: "the skill changed since it was read — read it again first" });
        if ("error" in renamed) return json(res, 422, { error: renamed.error });
        renameSkillUsage(m[1]!, renamed.name);
        return json(res, 200, { skill: renamed });
      }
      const result = body.enabled !== undefined
        ? setLibrarySkillReviewState(m[1]!, body.enabled ? "approved" : "disabled")
        : setLibrarySkillEveryBot(m[1]!, body.everyBot!);
      if ("error" in result) return json(res, 404, { error: result.error });
      return json(res, 200, { skill: result });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/skills-library$/);
    if (m && method === "PUT") {
      if (!skillsLibraryEnabled(cfg)) return json(res, 404, { error: "skills library is not enabled" });
      if (!store.bot(m[1])) return json(res, 404, { error: "no such bot" });
      const parsed = z.object({ skills: z.array(z.string().min(1).max(64)).max(200) }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "skills must be a list of skill names" });
      const index = readSkillLibraryIndex();
      const names = [...new Set(parsed.data.skills)];
      const unknown = names.filter((name) => !index[name]);
      if (unknown.length) return json(res, 422, { error: "not in the library: " + unknown.join(", ") });
      // The settings send the whole list for one skill. The same list again is the person adding back a skill the Chief turned off.
      const changed = assignmentsChanged(store.bot(m[1]!)!.assignedSkills, names);
      endChiefOverrides(m[1]!, changed.length ? changed : names);
      for (const name of names) setLibrarySkillOptOut(m[1]!, name, false);
      store.patchBot(m[1]!, { assignedSkills: names });
      return json(res, 200, { assignedSkills: names });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/skills-library\/([a-z0-9-]+)$/);
    if (m && method === "DELETE") {
      if (!skillsLibraryEnabled(cfg)) return json(res, 404, { error: "skills library is not enabled" });
      const bot = store.bot(m[1]!);
      if (!bot) return json(res, 404, { error: "no such bot" });
      const unassigned = unassignLibrarySkill(bot, m[2]!, bot.assignedSkills);
      if ("absent" in unassigned) return json(res, 404, { error: "this bot does not have that library skill" });
      if ("assignedSkills" in unassigned) store.patchBot(bot.id, { assignedSkills: unassigned.assignedSkills });
      return json(res, 200, { ok: true });
    }
    return PASS;
  };
}
