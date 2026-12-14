import { z } from "zod";

import type { AppConfig } from "../config.ts";
import { pluginCommands, pluginSkills, readPluginUpload, reviewPlugin, withoutPluginFiles } from "../plugin-folder.ts";
import { fetchSkillFromSource, skillImportToken } from "../skill-fetch.ts";
import { SKILL_FOLDER_LIMITS, type SkillFolderFile } from "../skill-folder.ts";
import { removeSkill, setSkillEnabled } from "../skills.ts";
import type { Store } from "../store.ts";
import type { TeamComputerRecord } from "../team-computers.ts";
import { listSkillDevices } from "../workspace-skills-devices.ts";
import {
  addLinkedSkillFolder,
  copyExternalSkillToWorkspace,
  createWorkspaceSkill,
  deletePlugin,
  deleteWorkspaceSkill,
  deleteWorkspaceSkillFile,
  duplicateWorkspaceSkill,
  installWorkspaceSkillFolder,
  isPluginInstalled,
  listWorkspaceSkillsSnapshot,
  readSkillItemFile,
  readWorkspaceIndex,
  removeLinkedSkillFolder,
  togglePluginForBot,
  updateLinkedSkillFolder,
  updateLinkedSkillOverride,
  updateWorkspaceSkill,
  writeWorkspaceSkillFile,
} from "../workspace-skills.ts";
import { ensureSkillFrontmatter, readSkillArchive, splitSkillArchive, splitUploadedSkillFiles } from "../workspace-skills-archive.ts";
import { githubAudience } from "./github-sign-in.ts";
import { PASS, type RouteHandler } from "./table.ts";

const scopeSchema = z.object({
  allBots: z.boolean().optional(),
  departments: z.array(z.string().max(120)).max(100).optional(),
  bots: z.array(z.string().max(120)).max(200).optional(),
  devices: z.array(z.string().max(160)).max(100).optional(),
});

const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;
const UPLOAD_BODY_MAX = base64Length(SKILL_FOLDER_LIMITS.bytes * 2) + 512 * 1024;
const SKILL_NAME_UNREADABLE = "That skill name is not valid percent-encoding.";
const PLUGIN_NAME_UNREADABLE = "That plugin name is not valid percent-encoding.";
/** A path segment's own value, or null when it is not valid percent-encoding: url.pathname keeps the escapes. */
function segmentName(segment: string): string | null {
  try { return decodeURIComponent(segment); } catch { return null; }
}

const uploadedFileSchema = z.object({
  path: z.string().min(1).max(SKILL_FOLDER_LIMITS.depth * 256),
  base64: z.string().max(base64Length(SKILL_FOLDER_LIMITS.fileBytes)),
  executable: z.boolean().optional(),
});

const PLUGIN_CHANGED = "The plugin changed after you reviewed it. Review it again.";

export interface WorkspaceSkillsRouteDeps {
  store: Pick<Store, "bots" | "bot">;
  team: boolean;
  localAvailable: boolean;
  cloudHome?: boolean;
  cfg?: AppConfig;
  teamComputers?: () => readonly TeamComputerRecord[];
  dataDir?: string;
}

export function createWorkspaceSkillsRoutes(deps: WorkspaceSkillsRouteDeps): RouteHandler {
  const { store, team, localAvailable, cloudHome, cfg, teamComputers, dataDir } = deps;

  return async ({ req, res, url, path, method, json, readBody, auth }) => {
    if (!path.startsWith("/api/workspace-skills")) return PASS;

    if (path === "/api/workspace-skills" && method === "GET") {
      let teamList: readonly TeamComputerRecord[] = [];
      try { teamList = teamComputers?.() ?? []; } catch {}
      const devices = listSkillDevices(store.bots, { cfg, localAvailable, cloudHome, teamComputers: teamList });
      return json(res, 200, listWorkspaceSkillsSnapshot(store.bots, { dataDir, localAvailable, devices }));
    }

    if (path === "/api/workspace-skills/create" && method === "POST") {
      const parsed = z.object({
        name: z.string().min(1).max(64),
        description: z.string().max(1024).optional(),
        instructions: z.string().max(SKILL_FOLDER_LIMITS.fileBytes).optional(),
        scope: scopeSchema.optional(),
      }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Provide a valid skill name." });
      const created = createWorkspaceSkill({ ...parsed.data, dataDir });
      if ("error" in created) return json(res, 422, { error: created.error });
      return json(res, 201, { skill: created });
    }

    if (path === "/api/workspace-skills/import" && method === "POST") {
      const parsed = z.object({
        source: z.string().max(2000).optional(),
        text: z.string().max(SKILL_FOLDER_LIMITS.fileBytes).optional(),
        filename: z.string().max(260).optional(),
        archiveBase64: z.string().max(base64Length(SKILL_FOLDER_LIMITS.bytes * 2)).optional(),
        files: z.array(uploadedFileSchema).max(SKILL_FOLDER_LIMITS.files * 4).optional(),
        scope: scopeSchema.optional(),
        /** The digest of the plugin review the person accepted. */
        pluginDigest: z.string().max(64).optional(),
      }).safeParse(await readBody(req, UPLOAD_BODY_MAX));
      if (!parsed.success) return json(res, 400, { error: "Invalid import payload." });

      const { source, text, filename, archiveBase64, files, scope, pluginDigest } = parsed.data;

      const installAll = (
        skills: readonly (Pick<Parameters<typeof installWorkspaceSkillFolder>[0], "files" | "source" | "sourceKind" | "plugin"> & { label?: string })[],
        noneMessage: string,
      ) => {
        const installed = [];
        const errors: string[] = [];
        for (const { label, ...skill } of skills) {
          const result = installWorkspaceSkillFolder({ ...skill, scope, autoEnableClean: true, renameOnCollision: true, dataDir });
          if ("error" in result) errors.push(label ? `${label}: ${result.error}` : result.error);
          else installed.push(result);
        }
        if (!installed.length) return json(res, 422, { error: errors.join("; ") || noneMessage });
        return json(res, 201, { skills: installed, errors });
      };

      // Nothing of a plugin is stored until a person accepted its review, and then only the files they reviewed.
      const answerPlugin = (entries: readonly SkillFolderFile[]): boolean => {
        const plugin = readPluginUpload(entries);
        if (!plugin) {
          if (pluginDigest === undefined) return false;
          json(res, 409, { error: PLUGIN_CHANGED });
          return true;
        }
        if ("error" in plugin) {
          json(res, 422, { error: plugin.error });
          return true;
        }
        const { name, version } = plugin.manifest;
        const alreadyAdded = isPluginInstalled(name, dataDir);
        const taken = new Set(Object.keys(readWorkspaceIndex(dataDir)));
        if (pluginDigest === undefined) {
          // An app from before plugins shows only `errors`.
          json(res, 200, { skills: [], errors: ["This is a plugin. Review it before adding it."], plugin: reviewPlugin(plugin, alreadyAdded, taken) });
          return true;
        }
        if (pluginDigest !== plugin.digest) {
          json(res, 409, { error: PLUGIN_CHANGED });
          return true;
        }
        if (alreadyAdded) {
          json(res, 409, { error: "This plugin is already added. Remove it first." });
          return true;
        }
        const commands = pluginCommands(plugin, taken).filter((command) => !command.error);
        installAll([...commands, ...pluginSkills(plugin)].map((skill) => ({
          files: skill.files,
          source: version ? `${name} ${version}` : name,
          sourceKind: "local",
          plugin: { name, ...(version ? { version } : {}) },
          label: skill.label,
        })), "This plugin has no skills to add.");
        return true;
      };

      if (source?.trim()) {
        const fetched = await fetchSkillFromSource(source.trim(), fetch, undefined, () => skillImportToken(githubAudience(auth, team)));
        if ("error" in fetched) return json(res, 422, { error: fetched.error });
        return installAll(fetched.skills.map((skill) => ({ files: skill.files, source: skill.source, sourceKind: "github" })), "No skills could be imported.");
      }

      if (archiveBase64) {
        const bytes = Buffer.from(archiveBase64, "base64");
        const entries = readSkillArchive(bytes, filename);
        if ("error" in entries) return json(res, 422, { error: entries.error });
        if (answerPlugin(entries)) return;
        const extracted = splitSkillArchive(withoutPluginFiles(entries), filename);
        if ("error" in extracted) return json(res, 422, { error: extracted.error });
        return installAll(extracted.map((bundle) => ({ files: bundle.files, source: filename || "Archive", sourceKind: "local" })), "No skills found in archive.");
      }

      if (files?.length) {
        const folderEntries: SkillFolderFile[] = [];
        for (const entry of files) {
          const content = Buffer.from(entry.base64, "base64");
          folderEntries.push({
            path: entry.path,
            content,
            executable: entry.executable === true,
          });
        }
        if (answerPlugin(folderEntries)) return;
        const split = splitUploadedSkillFiles(withoutPluginFiles(folderEntries));
        if ("error" in split) return json(res, 422, { error: split.error });
        return installAll(split.map((bundle) => ({ files: bundle.files, source: "Local folder", sourceKind: "local" })), "No valid skills found.");
      }

      if (text?.trim()) {
        const wrapped = ensureSkillFrontmatter(text, filename || "new-skill");
        const installed = installWorkspaceSkillFolder({
          source: filename || "Pasted skill",
          sourceKind: "local",
          files: [{ path: "SKILL.md", content: wrapped, executable: false }],
          scope,
          autoEnableClean: true,
          renameOnCollision: true,
          dataDir,
        });
        if ("error" in installed) return json(res, 422, { error: installed.error });
        return json(res, 201, { skills: [installed], errors: [] });
      }

      return json(res, 400, { error: "Provide a link, files, archive, or SKILL.md contents to import." });
    }

    if (path === "/api/workspace-skills/copy-external" && method === "POST") {
      const parsed = z.object({
        sourceId: z.string().min(1).max(260),
        scope: scopeSchema,
        move: z.boolean().optional(),
      }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Invalid copy request." });
      const copied = copyExternalSkillToWorkspace(parsed.data.sourceId, parsed.data.scope, { dataDir });
      if ("error" in copied) return json(res, 422, { error: copied.error });
      if (parsed.data.move && parsed.data.sourceId.startsWith("bot:")) {
        const [, botId, name] = parsed.data.sourceId.split(":");
        if (botId && name) removeSkill(botId, name);
      }
      return json(res, 201, { skill: copied });
    }

    if (path === "/api/workspace-skills/linked-folders" && method === "POST") {
      if (!localAvailable) return json(res, 403, { error: "Linking local folders is only available on this computer." });
      const parsed = z.object({
        path: z.string().min(1).max(2000),
        scope: scopeSchema.optional(),
      }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Provide a folder path." });
      const added = addLinkedSkillFolder(parsed.data.path, parsed.data.scope, dataDir);
      if ("error" in added) return json(res, 422, { error: added.error });
      return json(res, 201, { folder: added });
    }

    let m = path.match(/^\/api\/workspace-skills\/linked-folders\/([^/]+)$/);
    if (m) {
      const id = segmentName(m[1]!);
      if (id === null) return json(res, 400, { error: SKILL_NAME_UNREADABLE });
      if (method === "PATCH") {
        const parsed = z.object({
          scope: scopeSchema.optional(),
          label: z.string().min(1).max(80).optional(),
        }).safeParse(await readBody(req));
        if (!parsed.success) return json(res, 400, { error: "Invalid linked folder update." });
        const updated = updateLinkedSkillFolder(id, parsed.data, dataDir);
        if ("error" in updated) return json(res, 404, { error: updated.error });
        return json(res, 200, { folder: updated });
      }
      if (method === "DELETE") {
        const removed = removeLinkedSkillFolder(id, dataDir);
        if ("error" in removed) return json(res, 404, { error: removed.error });
        return json(res, 200, { ok: true });
      }
    }

    m = path.match(/^\/api\/workspace-skills\/plugins\/([^/]+)$/);
    if (m) {
      const name = segmentName(m[1]!);
      if (name === null) return json(res, 400, { error: PLUGIN_NAME_UNREADABLE });
      if (method === "PATCH") {
        const parsed = z.object({ botId: z.string().min(1), enabled: z.boolean() }).safeParse(await readBody(req));
        if (!parsed.success) return json(res, 400, { error: "Invalid plugin update." });
        if (!store.bot(parsed.data.botId)) return json(res, 404, { error: "No such bot." });
        if (!togglePluginForBot(name, parsed.data.botId, parsed.data.enabled, dataDir)) return json(res, 404, { error: "No such plugin." });
        return json(res, 200, { ok: true });
      }
      if (method === "DELETE") {
        if (!deletePlugin(name, dataDir)) return json(res, 404, { error: "No such plugin." });
        return json(res, 200, { ok: true });
      }
    }

    m = path.match(/^\/api\/workspace-skills\/item\/([^/]+)\/file$/);
    if (m) {
      const id = segmentName(m[1]!);
      if (id === null) return json(res, 400, { error: SKILL_NAME_UNREADABLE });
      if (method === "GET") {
        const filePath = url.searchParams.get("path") || "SKILL.md";
        const content = readSkillItemFile(id, filePath, { dataDir });
        if (content === null) return json(res, 404, { error: "File not found." });
        return json(res, 200, { path: filePath, content });
      }
      if (method === "PUT") {
        if (!id.startsWith("ws:")) return json(res, 403, { error: "Only workspace skills can be edited in place." });
        const parsed = z.object({
          path: z.string().min(1).max(260),
          content: z.string().max(SKILL_FOLDER_LIMITS.fileBytes),
        }).safeParse(await readBody(req));
        if (!parsed.success) return json(res, 400, { error: "Invalid file update." });
        const updated = writeWorkspaceSkillFile(id.slice(3), parsed.data.path, parsed.data.content, dataDir);
        if ("error" in updated) return json(res, 422, { error: updated.error });
        return json(res, 200, { skill: updated });
      }
      if (method === "DELETE") {
        if (!id.startsWith("ws:")) return json(res, 403, { error: "Only workspace skill files can be deleted." });
        const filePath = url.searchParams.get("path") || "";
        const updated = deleteWorkspaceSkillFile(id.slice(3), filePath, dataDir);
        if ("error" in updated) return json(res, 422, { error: updated.error });
        return json(res, 200, { skill: updated });
      }
    }

    m = path.match(/^\/api\/workspace-skills\/item\/([^/]+)\/duplicate$/);
    if (m && method === "POST") {
      const id = segmentName(m[1]!);
      if (id === null) return json(res, 400, { error: SKILL_NAME_UNREADABLE });
      const parsed = z.object({ scope: scopeSchema.optional() }).safeParse(await readBody(req).catch(() => ({})));
      const targetScope = parsed.success ? parsed.data.scope : undefined;
      if (id.startsWith("ws:")) {
        const copy = duplicateWorkspaceSkill(id.slice(3), targetScope, dataDir);
        if ("error" in copy) return json(res, 422, { error: copy.error });
        return json(res, 201, { skill: copy });
      }
      const copy = copyExternalSkillToWorkspace(id, targetScope ?? { allBots: true, departments: [], bots: [] }, { dataDir });
      if ("error" in copy) return json(res, 422, { error: copy.error });
      return json(res, 201, { skill: copy });
    }

    m = path.match(/^\/api\/workspace-skills\/item\/([^/]+)$/);
    if (m) {
      const id = segmentName(m[1]!);
      if (id === null) return json(res, 400, { error: SKILL_NAME_UNREADABLE });
      if (method === "PATCH") {
        const parsed = z.object({
          scope: scopeSchema.optional(),
          enabled: z.boolean().optional(),
          rename: z.string().min(1).max(64).optional(),
          botToggle: z.object({ botId: z.string().min(1), enabled: z.boolean() }).optional(),
        }).safeParse(await readBody(req));
        if (!parsed.success) return json(res, 400, { error: "Invalid skill update." });

        if (id.startsWith("ws:")) {
          const updated = updateWorkspaceSkill(id.slice(3), parsed.data, dataDir);
          if ("error" in updated) return json(res, 422, { error: updated.error });
          return json(res, 200, { skill: updated });
        }
        if (id.startsWith("linked:")) {
          updateLinkedSkillOverride(id, { enabled: parsed.data.enabled, botToggle: parsed.data.botToggle }, dataDir);
          return json(res, 200, { ok: true });
        }
        if (id.startsWith("bot:")) {
          const [, botId, name] = id.split(":");
          if (!botId || !name || !store.bot(botId)) return json(res, 404, { error: "No such bot skill." });
          if (parsed.data.enabled !== undefined) {
            const resToggle = setSkillEnabled(botId, name, parsed.data.enabled);
            if ("error" in resToggle) return json(res, 422, { error: resToggle.error });
          }
          if (parsed.data.botToggle) {
            const resToggle = setSkillEnabled(botId, name, parsed.data.botToggle.enabled);
            if ("error" in resToggle) return json(res, 422, { error: resToggle.error });
          }
          return json(res, 200, { ok: true });
        }
        return json(res, 403, { error: "Read-only skill cannot be modified in place. Copy it to the workspace first." });
      }

      if (method === "DELETE") {
        if (id.startsWith("ws:")) {
          const removed = deleteWorkspaceSkill(id.slice(3), dataDir);
          if ("error" in removed) return json(res, 404, { error: removed.error });
          return json(res, 200, { ok: true });
        }
        if (id.startsWith("bot:")) {
          const [, botId, name] = id.split(":");
          if (!botId || !name) return json(res, 404, { error: "No such bot skill." });
          const removed = removeSkill(botId, name);
          if ("error" in removed) return json(res, 404, { error: removed.error });
          return json(res, 200, { ok: true });
        }
        return json(res, 403, { error: "External skills on disk are read-only and cannot be deleted from here." });
      }
    }

    return PASS;
  };
}
