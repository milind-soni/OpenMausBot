// Consent-gated full-folder, scope, archive and rollback changes for skills outside the learned-skill fast path.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import type { SkillRequestCardData } from "../../shared/skill-request.ts";
import type { OptionCardData } from "../../shared/wire.ts";
import { writeFileAtomic } from "../atomic.ts";
import { appendDecision } from "../decision-log.ts";
import type { DirectApply } from "../direct-apply.ts";
import { parseSkillManageReferences, skillMdDiff, skillRequestData, skillRequestDigestsMatch } from "../skill-request-card.ts";
import { prepareSkillWrite, skillFolderSideSha256, stagedSkillReferencesSha256, type StagedSkillFile } from "../skill-folder-files.ts";
import { readSkillLibraryIndex, skillsLibraryRoot } from "../skill-library.ts";
import { listSkills } from "../skills.ts";
import {
  applyCatalogSnapshot, catalogSnapshotDigest, catalogTargetKey, previousCatalogSnapshot, readCatalogRevision, readCatalogSnapshotFor,
  listCatalogRevisions, recordCatalogRevision, type CatalogBots, type CatalogKind, type CatalogSnapshot, type CatalogTarget,
} from "../skill-catalog-store.ts";
import type { BotRecord, Store } from "../store.ts";
import { readWorkspaceIndex } from "../workspace-skills.ts";
import { normalizeSkillScope, type SkillScope } from "../../shared/workspace-skills.ts";

type CatalogOperation = "update" | "sync" | "scope" | "rollback" | "archive";

interface CatalogRequestRecord {
  version: 1;
  requestId: string;
  botId: string;
  threadId: string;
  target: CatalogTarget;
  operation: CatalogOperation;
  before: CatalogSnapshot | null;
  proposed: CatalogSnapshot | null;
  beforeDigest: string;
  afterDigest: string;
  gist: string;
  source: string;
  warnings: string[];
  diff?: string;
  scope?: SkillRequestCardData["scope"];
  appliedRevision?: string;
}

interface CardCopy {
  title: string;
  option: string;
  done: string;
}

const COPY: Record<CatalogOperation, CardCopy> = {
  update: { title: "Update skill", option: "Apply", done: "Skill updated" },
  sync: { title: "Sync skill folder", option: "Sync", done: "Skill folder synced" },
  scope: { title: "Change skill scope", option: "Apply", done: "Skill scope changed" },
  rollback: { title: "Roll back skill", option: "Roll back", done: "Skill rolled back" },
  archive: { title: "Archive skill", option: "Archive", done: "Skill archived" },
};

function skillMdOf(snapshot: CatalogSnapshot | null): string {
  const file = snapshot?.files.find((one) => one.path === "SKILL.md");
  return file && file.encoding !== "base64" ? file.content : "";
}

function scopeOf(snapshot: CatalogSnapshot | null): SkillRequestCardData["scope"] | undefined {
  if (!snapshot) return undefined;
  const scope = snapshot.scope ?? (snapshot.library ? normalizeSkillScope({
    allBots: snapshot.library.everyBot,
    departments: snapshot.library.departments,
    bots: snapshot.library.assignments,
  }) : undefined);
  return scope ? { ...scope, ...(snapshot.library && !snapshot.library.everyBot && snapshot.library.assignments.length === 1 ? { isPrivate: true } : {}) } : undefined;
}

function previousOf(before: CatalogSnapshot | null): SkillRequestCardData["previous"] | undefined {
  if (!before) return undefined;
  const skillMd = skillMdOf(before);
  const side = before.files.filter((file) => file.path !== "SKILL.md");
  const scope = scopeOf(before);
  return {
    preview: skillMd,
    source: before.source,
    ...(side.length ? { references: side } : {}),
    ...(skillFolderSideSha256(before.files) ? { filesSha256: skillFolderSideSha256(before.files)! } : {}),
    ...(scope ? { scope } : {}),
  };
}

export function createSkillCatalogHost(deps: {
  store: Pick<Store, "bot" | "bots" | "appendMessage" | "patchMessage" | "messagesFor" | "groupByThread" | "patchBot">;
  dataDir: string;
  libraryEnabled(): boolean;
  visible(bot: BotRecord, name: string): boolean;
  noteSkillChange(botId: string, threadId: string): void;
}) {
  const { store, dataDir } = deps;
  const requestPath = (requestId: string) => join(dataDir, "skill-catalog", "requests", `${requestId}.json`);
  const bots: CatalogBots = {
    ids: () => store.bots.map((bot) => bot.id),
    assigned: (botId) => [...(store.bot(botId)?.assignedSkills ?? [])],
    patchAssigned: (botId, assigned) => store.patchBot(botId, { assignedSkills: assigned }),
  };

  function writeRecord(record: CatalogRequestRecord): void {
    mkdirSync(join(dataDir, "skill-catalog", "requests"), { recursive: true, mode: 0o700 });
    writeFileAtomic(requestPath(record.requestId), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }

  function readRecord(requestId: string): CatalogRequestRecord | null {
    try {
      const parsed = JSON.parse(readFileSync(requestPath(requestId), "utf8")) as CatalogRequestRecord;
      return parsed?.version === 1 && parsed.requestId === requestId
        ? { ...parsed, target: { ...parsed.target, dataDir } }
        : null;
    } catch {
      return null;
    }
  }

  function targetFor(bot: BotRecord, name: string, operation: CatalogOperation): CatalogTarget | null | { error: string } {
    const own = listSkills(bot.id).find((skill) => skill.name === name);
    if (own) {
      if (operation === "update" || operation === "sync") {
        if (own.source.startsWith("learn:")) return null;
        return { kind: "bot", botId: bot.id, name, dataDir };
      }
      if (own.allBots) return { error: `skill "${name}" is shared with all your bots; use its all-bots delete/update instead of archiving one copy` };
      return { kind: "bot", botId: bot.id, name, dataDir };
    }
    if (readWorkspaceIndex(dataDir)[name]) return { kind: "workspace", name, dataDir };
    if (deps.libraryEnabled() && readSkillLibraryIndex(skillsLibraryRoot(dataDir))[name]) {
      if (!deps.visible(bot, name)) return { error: `no skill named "${name}" is available to this bot` };
      return { kind: "library", name, dataDir };
    }
    if (operation === "rollback") {
      const candidates: CatalogTarget[] = [
        { kind: "workspace", name, dataDir },
        { kind: "library", name, dataDir },
        { kind: "bot", botId: bot.id, name, dataDir },
      ];
      const recovered = candidates.find((candidate) => listCatalogRevisions(dataDir, catalogTargetKey(candidate)).length > 0);
      if (recovered) return recovered;
    }
    return null;
  }

  function proposedUpdate(
    before: CatalogSnapshot,
    body: Record<string, unknown>,
    name: string,
  ): { snapshot: CatalogSnapshot; diff?: string } | { error: string } {
    const skillMd = typeof body.skill_md === "string" ? body.skill_md : "";
    if (!skillMd.trim()) return { error: "skill_manage update needs skill_md or a SKILL.md file" };
    const parsed = parseSkillManageReferences(body.files ?? body.references);
    if ("error" in parsed) return parsed;
    const files = new Map(before.files.filter((file) => file.path !== "SKILL.md").map((file) => [file.path, file] as const));
    if (body.replace_files !== true) {
      for (const file of parsed) {
        if (file.path === "SKILL.md") continue;
        if (!file.encoding && !file.executable && !file.content.trim()) files.delete(file.path);
        else files.set(file.path, file);
      }
    } else {
      for (const file of parsed) if (file.path !== "SKILL.md") files.set(file.path, file);
    }
    const prepared = prepareSkillWrite([
      { path: "SKILL.md", content: skillMd },
      ...[...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    ]);
    if ("error" in prepared) return prepared;
    if (prepared.parsed.name !== name) return { error: `updated SKILL.md name must remain "${name}"` };
    return {
      snapshot: {
        ...before,
        files: prepared.files,
        description: prepared.parsed.description,
        warnings: prepared.warnings,
      },
      diff: skillMdDiff(skillMdOf(before), prepared.skillMd),
    };
  }

  function proposedScope(
    target: CatalogTarget,
    bot: BotRecord,
    before: CatalogSnapshot,
    body: Record<string, unknown>,
  ): { snapshot: CatalogSnapshot } | { error: string } {
    if (target.kind === "bot") return { error: "scope changes apply to workspace and shared library skills; use all_bots when creating a skill for every bot" };
    if (target.kind === "workspace") {
      const current = before.scope ?? normalizeSkillScope({ allBots: true, departments: [], bots: [] });
      const narrowed = body.departments !== undefined || body.bots !== undefined || body.devices !== undefined;
      const next: SkillScope = body.is_private === true
        ? normalizeSkillScope({ allBots: false, departments: [], bots: [bot.id] })
        : normalizeSkillScope({
            allBots: body.all_bots === undefined ? (narrowed ? false : current.allBots) : body.all_bots === true,
            departments: Array.isArray(body.departments) ? body.departments.filter((one): one is string => typeof one === "string") : current.departments,
            bots: Array.isArray(body.bots) ? body.bots.filter((one): one is string => typeof one === "string") : current.bots,
            ...(Array.isArray(body.devices) || current.devices ? {
              devices: Array.isArray(body.devices) ? body.devices.filter((one): one is string => typeof one === "string") : current.devices ?? [],
            } : {}),
          });
      return { snapshot: { ...before, scope: next } };
    }
    if (Array.isArray(body.devices) && body.devices.length) return { error: "devices apply to workspace skills, not shared library skills" };
    const current = before.library;
    if (!current) return { error: "the library skill could not be read" };
    const listedBots = Array.isArray(body.bots) ? body.bots.filter((one): one is string => typeof one === "string") : current.assignments;
    const unknown = listedBots.filter((id) => !store.bot(id));
    if (unknown.length) return { error: `no bot with id ${unknown.map((id) => JSON.stringify(id)).join(", ")}` };
    const narrowed = body.departments !== undefined || body.bots !== undefined;
    const everyBot = body.is_private === true ? false : body.all_bots === undefined ? (narrowed ? false : current.everyBot) : body.all_bots === true;
    const departments = body.is_private === true
      ? []
      : Array.isArray(body.departments) ? [...new Set(body.departments.filter((one): one is string => typeof one === "string").map((one) => one.trim()).filter(Boolean))].sort() : current.departments;
    const assignments = body.is_private === true ? [bot.id] : [...new Set(listedBots)].sort();
    const library = { ...current, everyBot, departments, assignments };
    return { snapshot: { ...before, library, scope: normalizeSkillScope({ allBots: everyBot, departments, bots: assignments }) } };
  }

  function appendCard(args: {
    requestId: string;
    bot: BotRecord;
    threadId: string;
    name: string;
    operation: CatalogOperation;
    before: CatalogSnapshot | null;
    proposed: CatalogSnapshot | null;
    gist: string;
    warnings: string[];
    diff?: string;
    scope?: SkillRequestCardData["scope"];
    applied?: { revisionId: string };
    kind: CatalogKind;
  }): { payload: SkillRequestCardData; summary: string } {
    const snapshot = args.proposed ?? args.before ?? { files: [], source: "", description: "", warnings: [], enabled: true };
    const copy = COPY[args.operation];
    const files = sessionCardFiles(args);
    const skillMd = skillMdOf(args.proposed ?? args.before);
    const staged = {
      id: `catalog-${args.requestId}`,
      action: args.operation === "archive" ? "delete" as const : "update" as const,
      name: args.name,
      gist: args.gist,
      source: snapshot.source,
      files,
      sha256: createHash("sha256").update(skillMd).digest("hex"),
      referencesSha256: stagedSkillReferencesSha256(files),
      filesSha256: skillFolderSideSha256(files),
      warnings: args.warnings,
    };
    const payload = skillRequestData({
      botId: args.bot.id,
      threadId: args.threadId,
      requestId: args.requestId,
      staged,
      diff: args.diff,
      scope: args.scope,
      catalog: {
        operation: args.operation,
        kind: args.kind,
        ...(args.applied ? { revision: args.applied.revisionId } : {}),
      },
    });
    const previous = previousOf(args.before);
    if (previous) payload.previous = previous;
    const requestId = args.requestId;
    const title = args.applied ? `${copy.done}: ${args.name}` : `${copy.title} "${args.name}"?`;
    store.appendMessage(args.threadId, {
      role: "bot",
      kind: "options",
      from: { botId: args.bot.id, name: args.bot.name, color: args.bot.color },
      card: {
        title,
        subtitle: args.gist || copy.title,
        options: args.applied ? [] : [copy.option, "Deny"],
        ...(args.applied ? { answered: "allow" as const, autoApplied: true, title } : {}),
        requestId,
        tool: "stage_skill",
        skillRequest: payload,
      },
    });
    return { payload, summary: title };
  }

  function sessionCardFiles(args: { proposed: CatalogSnapshot | null; before: CatalogSnapshot | null }): StagedSkillFile[] {
    const chosen = args.proposed ?? args.before;
    return chosen ? chosen.files : [];
  }

  async function stage(
    from: BotRecord,
    threadId: string,
    body: Record<string, unknown>,
    direct: DirectApply | null,
  ): Promise<{ status: number; body: Record<string, unknown> } | null> {
    const action = body.action;
    const operation: CatalogOperation | null =
      action === "sync" || body.replace_files === true && action === "update" ? "sync"
        : action === "update" ? "update"
          : action === "scope" ? "scope"
            : action === "archive" ? "archive"
              : action === "rollback" ? "rollback"
                : null;
    if (!operation) return null;
    const name = typeof body.skill_name === "string" ? body.skill_name.trim() : "";
    if (!name) return { status: 400, body: { error: `skill_name is required when action is ${operation}` } };
    const resolved = targetFor(from, name, operation);
    if (resolved && "error" in resolved) return { status: 422, body: { error: resolved.error } };
    if (!resolved) {
      if (operation === "update" || operation === "sync") return null;
      return { status: 422, body: { error: `no skill named "${name}"` } };
    }
    if (!deps.visible(from, name) && resolved.kind !== "bot" && operation !== "rollback") {
      return { status: 422, body: { error: `no skill named "${name}" is available to this bot; refresh skills_list first` } };
    }
    const before = readCatalogSnapshotFor(resolved, bots);
    if (!before && operation !== "rollback") return { status: 422, body: { error: `could not read skill "${name}"` } };
    let proposed: CatalogSnapshot | null;
    let diff: string | undefined;
    if (operation === "update" || operation === "sync") {
      const change = proposedUpdate(before!, body, name);
      if ("error" in change) return { status: 422, body: { error: change.error } };
      proposed = change.snapshot;
      diff = change.diff;
    } else if (operation === "scope") {
      const change = proposedScope(resolved, from, before!, body);
      if ("error" in change) return { status: 422, body: { error: change.error } };
      proposed = change.snapshot;
    } else if (operation === "archive") {
      proposed = null;
    } else {
      const targetKey = catalogTargetKey(resolved);
      let chosen = typeof body.revision === "string" && body.revision.trim()
        ? readCatalogRevision(dataDir, targetKey, body.revision)
        : previousCatalogSnapshot(dataDir, targetKey, before);
      if (!chosen) return { status: 422, body: { error: `no earlier revision is available for "${name}"` } };
      if (!chosen.snapshot) {
        const parent = chosen.parent ? readCatalogRevision(dataDir, targetKey, chosen.parent) : null;
        chosen = parent ?? chosen;
      }
      if (!chosen.snapshot) return { status: 422, body: { error: `revision ${chosen.id} holds no skill files` } };
      proposed = chosen.snapshot;
      diff = skillMdDiff(skillMdOf(before), skillMdOf(proposed));
    }
    const gist = typeof body.gist === "string" && body.gist.trim()
      ? body.gist.trim().slice(0, 240)
      : operation === "archive" ? `Archive ${name}` : operation === "rollback" ? `Roll back ${name}` : operation === "scope" ? `Change who can use ${name}` : operation === "sync" ? `Sync all files in ${name}` : before?.description ?? name;
    const warnings = (proposed ?? before)?.warnings ?? [];
    const scope = scopeOf(proposed) ?? scopeOf(before);
    const requestId = randomUUID();
    const baseRecord: CatalogRequestRecord = {
      version: 1, requestId, botId: from.id, threadId, target: resolved, operation, before, proposed,
      beforeDigest: catalogSnapshotDigest(before), afterDigest: catalogSnapshotDigest(proposed),
      gist, source: before?.source ?? "", warnings, ...(diff ? { diff } : {}), ...(scope ? { scope } : {}),
    };
    if (direct) {
      const applied = applyCatalogSnapshot(resolved, proposed, bots);
      if ("error" in applied) return { status: 422, body: { state: "failed", error: applied.error } };
      const revision = recordCatalogRevision(dataDir, catalogTargetKey(resolved), before, proposed);
      const record = { ...baseRecord, appliedRevision: revision.id };
      writeRecord(record);
      const card = appendCard({ requestId, bot: from, threadId, name, operation, before, proposed, gist, warnings, ...(diff ? { diff } : {}), ...(scope ? { scope } : {}), applied: { revisionId: revision.id }, kind: resolved.kind });
      appendDecision(dataDir, { threadId, requestId, botId: from.id, botName: from.name, tool: "stage_skill", summary: card.summary, decision: "auto-approved", source: direct });
      deps.noteSkillChange(from.id, threadId);
      return { status: 201, body: { state: "applied", name, action: operation === "archive" ? "delete" : "update", catalog: operation, revision: revision.id, warnings, summary: card.summary, ...(diff ? { diff } : {}) } };
    }
    writeRecord(baseRecord);
    let card: { payload: SkillRequestCardData; summary: string };
    try {
      card = appendCard({ requestId, bot: from, threadId, name, operation, before, proposed, gist, warnings, ...(diff ? { diff } : {}), ...(scope ? { scope } : {}), kind: resolved.kind });
    } catch (error) {
      rmSync(requestPath(requestId), { force: true });
      throw error;
    }
    appendDecision(dataDir, { threadId, requestId, botId: from.id, botName: from.name, tool: "stage_skill", summary: card.summary, decision: "card-shown", source: "skill" });
    return { status: 201, body: { state: "pending", name, action: operation === "archive" ? "delete" : "update", catalog: operation, warnings, summary: card.summary, ...(diff ? { diff } : {}) } };
  }

  function resolve(
    args: { botId: string; botName?: string; threadId: string; requestId: string; behavior: "allow" | "deny" | "answer"; reviewedSha256?: string },
    messageId: string,
    card: OptionCardData,
    request: SkillRequestCardData,
  ): { claimed: true; status: number; error: string } | { claimed: true; outcome: "allowed-once" | "rejected"; alreadySettled?: true } {
    if (card.answered || card.dismissed) return { claimed: true, outcome: card.answered === "allow" ? "allowed-once" : "rejected", alreadySettled: true };
    const record = readRecord(args.requestId);
    if (!record) return { claimed: true, status: 409, error: "this skill change is no longer pending" };
    if (record.botId !== args.botId || record.threadId !== args.threadId) {
      return { claimed: true, status: 409, error: "this skill change belongs to a different conversation" };
    }
    const decided = (decision: "user-approved" | "user-denied") => appendDecision(dataDir, {
      threadId: args.threadId, requestId: args.requestId, botId: args.botId, botName: args.botName, tool: card.tool,
      summary: card.subtitle, decision, source: "user",
    });
    if (args.behavior !== "allow") {
      store.patchMessage(args.threadId, messageId, { card: { ...card, answered: "deny", dismissed: true, held: undefined } });
      rmSync(requestPath(args.requestId), { force: true });
      decided("user-denied");
      return { claimed: true, outcome: "rejected" };
    }
    if (!request.sha256 || args.reviewedSha256 !== request.sha256 || !skillRequestDigestsMatch(request)) {
      return { claimed: true, status: 409, error: "reviewedSha256 must match the complete skill folder shown on the approval card" };
    }
    if (record.appliedRevision) {
      store.patchMessage(args.threadId, messageId, { card: { ...card, answered: "allow", held: undefined } });
      return { claimed: true, outcome: "allowed-once", alreadySettled: true };
    }
    const current = readCatalogSnapshotFor(record.target, bots);
    if (catalogSnapshotDigest(current) !== record.beforeDigest) {
      store.patchMessage(args.threadId, messageId, { card: { ...card, held: "The skill changed after this proposal was shown. Ask the bot to propose it again." } });
      return { claimed: true, status: 409, error: "the skill changed after this proposal was shown" };
    }
    const applied = applyCatalogSnapshot(record.target, record.proposed, bots);
    if ("error" in applied) {
      store.patchMessage(args.threadId, messageId, { card: { ...card, held: applied.error } });
      return { claimed: true, status: 422, error: applied.error };
    }
    const revision = recordCatalogRevision(dataDir, catalogTargetKey(record.target), record.before, record.proposed);
    writeRecord({ ...record, appliedRevision: revision.id });
    store.patchMessage(args.threadId, messageId, {
      card: { ...card, answered: "allow", held: undefined, skillRequest: request.catalog ? { ...request, catalog: { ...request.catalog, revision: revision.id } } : request },
    });
    decided("user-approved");
    deps.noteSkillChange(args.botId, args.threadId);
    return { claimed: true, outcome: "allowed-once" };
  }

  function undo(botId: string, threadId: string, messageId: string, request: SkillRequestCardData): { claimed: true; state: "already_undone" | "undone" } | { claimed: true; state: "invalid"; error: string; status: number; stale?: true } {
    const record = readRecord(request.requestId);
    if (!record?.appliedRevision) return { claimed: true, state: "invalid", error: "This change can't be undone here.", status: 409 };
    if (record.botId !== botId || record.threadId !== threadId) {
      return { claimed: true, state: "invalid", error: "This change belongs to a different conversation.", status: 409 };
    }
    const current = readCatalogSnapshotFor(record.target, bots);
    if (catalogSnapshotDigest(current) !== record.afterDigest) {
      return { claimed: true, state: "invalid", error: "The skill changed after this update, so it cannot be undone.", status: 409, stale: true };
    }
    const restored = applyCatalogSnapshot(record.target, record.before, bots);
    if ("error" in restored) return { claimed: true, state: "invalid", error: restored.error, status: 409 };
    recordCatalogRevision(dataDir, catalogTargetKey(record.target), current, record.before);
    const card = store.messagesFor(threadId).find((row) => row.id === messageId)?.card;
    if (card) store.patchMessage(threadId, messageId, { card: { ...card, undone: true } });
    deps.noteSkillChange(botId, threadId);
    return { claimed: true, state: "undone" };
  }

  return { stage, resolve, undo };
}
