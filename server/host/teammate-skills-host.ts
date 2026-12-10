// A Chief of Staff turns named skills on or off for several of its teammates in one call. Each change passes the rules a
// bot's own switch does (skill-switch.ts) or updates a teammate's grant for an already-approved library skill, and they
// apply together or not at all: where the Chief's own skill changes apply directly, with one receipt and one Undo;
// otherwise on one card, approved only while every skill is still the one the card listed. Its record stays until Undo,
// which turns them back only while every skill is still as it was applied.
// The server's `teammateSkills` setting (config-switches.ts) can send every such change to the card, or refuse them.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import type { SkillRequestCardData, TeammateSkillChange } from "../../shared/skill-request.ts";
import type { OptionCardData } from "../../shared/wire.ts";
import { writeFileAtomic } from "../atomic.ts";
import { chiefLevel } from "../chief-level.ts";
import { TEAMMATE_SKILLS_OFF, type TeammateSkillsMode } from "../config-switches.ts";
import { appendDecision } from "../decision-log.ts";
import { UNDO_STALE, type DirectApply } from "../direct-apply.ts";
import { setupChangeCovered } from "../peer-roster.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import { skillContentSha256, skillSwitchStillMatches, skillSwitchTarget, type SwitchableSkill } from "../skill-switch.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import {
  applyTeammateLibrarySkill,
  checkTeammateLibrarySkill,
  isTeammateLibraryTarget,
  libraryChangeMoved,
  restoreTeammateLibrarySkill,
  type LibraryAppliedResult,
  type LibrarySkillState,
} from "./teammate-library-skills.ts";

export const TEAMMATE_SKILL_CHANGES_MAX = 40;

export interface TeammateSkillsHostDeps {
  store: Pick<Store, "bot" | "appendMessage" | "patchMessage" | "groupByThread"> & Partial<Pick<Store, "bots" | "patchBot" | "messagesFor">>;
  dataDir: string;
  persistence(botId: string, threadId: string, opensCard: boolean): { ok: true } | { ok: false; status: number; error: string };
  /** Why `fromId` may not change `targetId`'s skills, or null when it may. */
  refusal(fromId: string, targetId: string): string | null;
  skill(bot: BotRecord, name: string): SwitchableSkill | undefined;
  turn(botId: string, name: string, on: boolean, kind: SwitchableSkill["kind"] | undefined): object;
  noteSkillChange(botId: string, threadId: string): void;
  /** The server's `teammateSkills` setting, read on each call; absent means "apply". */
  mode?(): TeammateSkillsMode;
  libraryEnabled?(): boolean;
}

type Result = { status: number; body: Record<string, unknown> };
type Step = { botId: string; name: string; on: boolean; library?: boolean; restore?: LibrarySkillState };
type Checked = TeammateSkillChange & { contentSha256: string; library?: boolean };

const libraryStateSchema = z.object({ assigned: z.boolean(), optedOut: z.boolean() });
const audienceSchema = z.union([z.literal("everyone"), z.literal("admins"), z.object({ people: z.array(z.string()) })]);
const changeRecordSchema = z.object({
  botId: z.string(),
  name: z.string(),
  action: z.enum(["enable", "disable"]),
  contentSha256: z.string(),
  library: z.boolean().optional(),
  prior: libraryStateSchema.optional(),
  after: libraryStateSchema.optional(),
  priorAudience: audienceSchema.optional(),
});
const recordSchema = z.object({
  chiefId: z.string(),
  changes: z.array(changeRecordSchema),
});
type TeammateSkillsRecord = z.infer<typeof recordSchema>;
type ChangeRecord = TeammateSkillsRecord["changes"][number];

const steps = (changes: ReadonlyArray<Pick<ChangeRecord, "botId" | "name" | "action" | "library" | "prior">>, back = false): Step[] =>
  changes.map((change) => ({
    botId: change.botId,
    name: change.name,
    on: (change.action === "enable") !== back,
    ...(change.library ? { library: true } : {}),
    ...(back && change.library && change.prior ? { restore: change.prior } : {}),
  }));

const storedRecord = (
  chiefId: string,
  changes: ReadonlyArray<Pick<ChangeRecord, "botId" | "name" | "action" | "contentSha256" | "library">>,
  applied?: ReadonlyArray<LibraryAppliedResult | undefined>,
): TeammateSkillsRecord => ({
  chiefId,
  changes: changes.map((change, index) => {
    const state = applied?.[index];
    return {
      botId: change.botId,
      name: change.name,
      action: change.action,
      contentSha256: change.contentSha256,
      ...(change.library ? { library: true } : {}),
      ...(state ? { prior: state.prior, after: state.after } : {}),
      ...(state?.priorAudience !== undefined ? { priorAudience: state.priorAudience } : {}),
    };
  }),
});

const standInError = (bot: BotRecord) =>
  `lives on ${bot.home?.placeName || "another place"} and its skills can't be changed from here`;

export function createTeammateSkillsHost(deps: TeammateSkillsHostDeps) {
  const { store } = deps;
  const recordPath = (requestId: string) => join(deps.dataDir, "teammate-skills", `${requestId}.json`);
  const readRecord = (requestId: string): TeammateSkillsRecord | null => {
    try {
      const parsed = recordSchema.safeParse(JSON.parse(readFileSync(recordPath(requestId), "utf8")));
      return parsed.success ? parsed.data : null;
    } catch { return null; }
  };
  const writeRecord = (requestId: string, record: TeammateSkillsRecord) => {
    mkdirSync(dirname(recordPath(requestId)), { recursive: true, mode: 0o700 });
    writeFileAtomic(recordPath(requestId), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  };
  const dropRecord = (requestId: string) => rmSync(recordPath(requestId), { force: true });
  const botName = (id: string) => store.bot(id)?.name ?? id;
  const receiptStored = (threadId: string, requestId: string): boolean => {
    try {
      return store.messagesFor?.(threadId).some((message) => message.card?.requestId === requestId) === true;
    } catch {
      return false;
    }
  };

  /** One step's result; a write that throws (a full disk) comes back as an error, so the batch can still be put back. */
  const turnOne = (step: Step): { result: object; applied?: LibraryAppliedResult } => {
    const bot = store.bot(step.botId);
    if (!bot) return { result: { error: "that bot no longer exists" } };
    if (bot.home) return { result: { error: standInError(bot) } };
    try {
      if (step.library) {
        if (!store.patchBot) return { result: { error: "skills library updates are not available" } };
        const applied = step.restore
          ? restoreTeammateLibrarySkill(bot, step.name, step.restore, deps.dataDir, (id, patch) => store.patchBot!(id, patch))
          : applyTeammateLibrarySkill(bot, step.name, step.on, deps.dataDir, (id, patch) => store.patchBot!(id, patch));
        return "error" in applied ? { result: applied } : { result: { ok: true }, applied };
      }
      return { result: deps.turn(step.botId, step.name, step.on, deps.skill(bot, step.name)?.kind) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      return { result: { error: code ? `could not save the change (${code})` : "could not save the change" } };
    }
  };

  function rollbackTurned(entries: ReadonlyArray<{ step: Step; applied?: LibraryAppliedResult }>): string[] {
    return [...entries].reverse().flatMap(({ step: back, applied: prev }) => {
      const rollback: Step = back.library
        ? { botId: back.botId, name: back.name, on: !back.on, library: true, restore: prev?.prior ?? back.restore }
        : { botId: back.botId, name: back.name, on: !back.on };
      return "error" in turnOne(rollback).result ? [`${botName(back.botId)}, "${back.name}"`] : [];
    });
  }

  /** Turns every step, or, when one fails, turns back those already turned so nothing is changed. */
  function turnAll(all: readonly Step[]): { ok: true; applied: Array<LibraryAppliedResult | undefined> } | { error: string } {
    const turned: Array<{ step: Step; applied?: LibraryAppliedResult }> = [];
    for (const step of all) {
      const { result, applied } = turnOne(step);
      if ("error" in result) {
        const stuck = rollbackTurned(turned);
        const stillChanged = "dirty" in result && result.dirty === true ? [`${botName(step.botId)}, "${step.name}"`, ...stuck] : stuck;
        const failed = `${botName(step.botId)}, "${step.name}": ${String(result.error)}.`;
        if (!stillChanged.length) return { error: `${failed} Nothing was changed.` };
        return { error: `${failed} These could not be turned back and are still changed: ${stillChanged.join("; ")}.` };
      }
      turned.push({ step, applied });
    }
    return { ok: true, applied: turned.map((entry) => entry.applied) };
  }

  /** Every change the call asked for, checked; when any fails, every problem and nothing changed. */
  function checked(from: BotRecord, body: Record<string, unknown>): { changes: Checked[] } | Result {
    const asked = body.changes;
    if (!Array.isArray(asked) || !asked.length) return { status: 400, body: { error: "changes must list at least one { bot_id, skill_name, on }" } };
    if (asked.length > TEAMMATE_SKILL_CHANGES_MAX) return { status: 400, body: { error: `changes can list at most ${TEAMMATE_SKILL_CHANGES_MAX} skills in one call` } };
    const seen = new Set<string>();
    const problems: string[] = [];
    const changes: Checked[] = [];
    for (const [index, item] of asked.entries()) {
      const entry = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const botId = typeof entry.bot_id === "string" ? entry.bot_id.trim() : "";
      const name = typeof entry.skill_name === "string" ? entry.skill_name.trim() : "";
      if (!botId || !name || typeof entry.on !== "boolean") return { status: 400, body: { error: `changes[${index}] needs bot_id, skill_name and on (true or false)` } };
      const key = `${botId}\n${name}`;
      if (seen.has(key)) return { status: 400, body: { error: `changes lists "${name}" for ${botId} more than once` } };
      seen.add(key);
      const target = store.bot(botId);
      if (!target) { problems.push(`${botId}: no such bot; copy its id from list_bots`); continue; }
      if (target.home) { problems.push(`${target.name}: ${standInError(target)}`); continue; }
      if (target.id === from.id) { problems.push(`${target.name}: that is you; turn your own skills on or off with action enable or disable`); continue; }
      const refused = deps.refusal(from.id, target.id);
      if (refused) { problems.push(`${target.name}: ${refused}`); continue; }
      const action = entry.on ? "enable" as const : "disable" as const;
      const current = deps.skill(target, name);
      if (deps.libraryEnabled?.() && store.patchBot && isTeammateLibraryTarget(target, name, current, deps.dataDir)) {
        const libraryCheck = checkTeammateLibrarySkill({
          from, target, name, action, dataDir: deps.dataDir, bots: store.bots ?? [],
        });
        if ("error" in libraryCheck) { problems.push(`${target.name}: ${libraryCheck.error}`); continue; }
        changes.push({ botId: target.id, botName: target.name, name, action, contentSha256: libraryCheck.contentSha256, library: true });
        continue;
      }
      const switched = skillSwitchTarget(name, action, current);
      if ("error" in switched) { problems.push(`${target.name}: ${switched.error}`); continue; }
      changes.push({ botId: target.id, botName: target.name, name, action, contentSha256: switched.contentSha256 });
    }
    if (problems.length) return { status: 422, body: { error: `Nothing was changed. ${problems.join("; ")}` } };
    return { changes };
  }

  function appendCard(args: { requestId: string; from: BotRecord; threadId: string; changes: readonly Checked[]; applied: boolean }): string {
    const language = conversationLanguage(args.threadId);
    const count = args.changes.length;
    const teammates = args.changes.map(({ botId, botName, name, action }) => ({ botId, botName, name, action }));
    const preview = teammates.map((change) =>
      serverLine(language, change.action === "enable" ? "server.teammateSkills.on" : "server.teammateSkills.off", { bot: change.botName, name: change.name })).join("\n");
    const payload: SkillRequestCardData = {
      version: 1, requestId: args.requestId, botId: args.from.id, threadId: args.threadId, stagedId: `teammates-${args.requestId}`,
      action: teammates.every((change) => change.action === "disable") ? "disable" : "enable",
      name: [...new Set(teammates.map((change) => change.name))].join(", "), gist: "",
      preview, sha256: createHash("sha256").update(preview).digest("hex"), warnings: [], createdAt: Date.now(), teammates,
    };
    const title = serverLine(language, "server.teammateSkills.title", { count });
    const done = serverLine(language, "server.teammateSkills.done", { count });
    store.appendMessage(args.threadId, {
      role: "bot", kind: "options", from: { botId: args.from.id, name: args.from.name, color: args.from.color },
      card: {
        title, subtitle: serverLine(language, "server.teammateSkills.body"), options: args.applied ? [] : ["Apply", "Deny"],
        ...(args.applied ? { answered: "allow" as const, autoApplied: true, title: done } : {}),
        requestId: args.requestId, tool: "stage_skill", skillRequest: payload,
      },
    });
    return args.applied ? done : title;
  }

  function saveFailMessage(error: unknown, what: string, stuck: readonly string[]): string {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const failed = code ? `Could not save ${what} (${code}).` : `Could not save ${what}.`;
    return stuck.length
      ? `${failed} These could not be turned back and are still changed: ${stuck.join("; ")}.`
      : `${failed} Nothing was changed.`;
  }

  /** skill_manage action "teammates", from a Chief of Staff. */
  function stage(from: BotRecord, threadId: string, body: Record<string, unknown>, direct: DirectApply | null): Result {
    if (!chiefLevel(from)) return { status: 403, body: { error: "Only a Chief of Staff can change its teammates' skills. Turn your own on or off with action enable or disable." } };
    const mode = deps.mode?.() ?? "apply";
    if (mode === "off") return { status: 403, body: { error: TEAMMATE_SKILLS_OFF } };
    const asked = checked(from, body);
    if ("status" in asked) return asked;
    // In a room, always the card: words a teammate posted there must not change bots' skills by themselves. With the
    // server set to "ask", always the card too, at every approval level.
    const covered = asked.changes.every((change) => setupChangeCovered(from, store.bot(change.botId)));
    const applies = mode === "ask" || store.groupByThread(threadId) || !covered ? null : direct;
    const persistence = deps.persistence(from.id, threadId, !applies);
    if (!persistence.ok) return { status: persistence.status, body: { error: persistence.error } };
    const requestId = randomUUID();
    if (applies) {
      const planSteps = steps(asked.changes);
      const turned = turnAll(planSteps);
      if ("error" in turned) return { status: 422, body: { state: "failed", error: turned.error } };
      const rollbackApplied = () => rollbackTurned(planSteps.map((step, index) => ({ step, applied: turned.applied[index] })));
      let done = serverLine(conversationLanguage(threadId), "server.teammateSkills.done", { count: asked.changes.length });
      let saving = "the change";
      try {
        writeRecord(requestId, storedRecord(from.id, asked.changes, turned.applied));
        saving = "the card";
        done = appendCard({ requestId, from, threadId, changes: asked.changes, applied: true });
      } catch (error) {
        if (saving !== "the card" || !receiptStored(threadId, requestId)) {
          try { dropRecord(requestId); } catch {}
          return { status: 500, body: { state: "failed", error: saveFailMessage(error, saving, rollbackApplied()) } };
        }
      }
      try {
        appendDecision(deps.dataDir, { threadId, requestId, botId: from.id, botName: from.name, tool: "stage_skill", summary: done, decision: "auto-approved", source: applies });
      } catch {}
      deps.noteSkillChange(from.id, threadId);
      return { status: 201, body: { state: "applied", changes: asked.changes.length, summary: `${done}.` } };
    }
    writeRecord(requestId, storedRecord(from.id, asked.changes));
    let summary = serverLine(conversationLanguage(threadId), "server.teammateSkills.title", { count: asked.changes.length });
    try {
      summary = appendCard({ requestId, from, threadId, changes: asked.changes, applied: false });
    } catch (error) {
      if (!receiptStored(threadId, requestId)) {
        dropRecord(requestId);
        throw error;
      }
    }
    try {
      appendDecision(deps.dataDir, { threadId, requestId, botId: from.id, botName: from.name, tool: "stage_skill", summary, decision: "card-shown", source: "skill" });
    } catch {}
    return { status: 201, body: { state: "pending", changes: asked.changes.length, summary } };
  }

  /** The person's answer on the card: approval turns every listed skill, while each is still as the card showed it. */
  function resolve(args: { botId: string; botName?: string; threadId: string; requestId: string; behavior: "allow" | "deny" | "answer"; reviewedSha256?: string },
    messageId: string, card: OptionCardData, request: SkillRequestCardData):
    | { claimed: true; status: number; error: string }
    | { claimed: true; outcome: "allowed-once" | "rejected"; alreadySettled?: true } {
    if (card.answered || card.dismissed) return { claimed: true, outcome: card.answered === "allow" ? "allowed-once" : "rejected", alreadySettled: true };
    const decided = (decision: "user-approved" | "user-denied") => appendDecision(deps.dataDir, { threadId: args.threadId,
      requestId: args.requestId, botId: args.botId, botName: args.botName, tool: card.tool, summary: card.title ?? card.subtitle, decision, source: "user" });
    if (args.behavior !== "allow") {
      store.patchMessage(args.threadId, messageId, { card: { ...card, answered: "deny", dismissed: true, held: undefined } });
      dropRecord(request.requestId);
      decided("user-denied");
      return { claimed: true, outcome: "rejected" };
    }
    if (!request.sha256 || args.reviewedSha256 !== request.sha256) return { claimed: true, status: 409, error: "reviewedSha256 must match the changes shown on the approval card" };
    const record = request.requestId === args.requestId ? readRecord(request.requestId) : null;
    if (!record || record.chiefId !== args.botId) return { claimed: true, status: 422, error: "this approval card no longer matches its changes" };
    const from = store.bot(args.botId);
    const problems = record.changes.flatMap((change) => {
      const target = store.bot(change.botId);
      if (!target) return [`${change.botId}: that bot no longer exists`];
      if (target.home) return [`${target.name}: ${standInError(target)}`];
      const refused = deps.refusal(args.botId, target.id);
      if (refused) return [`${target.name}: ${refused}`];
      if (change.library) {
        if (!deps.libraryEnabled?.() || !store.patchBot || !from) {
          return [`${target.name}: the skills library is no longer available`];
        }
        if (!isTeammateLibraryTarget(target, change.name, deps.skill(target, change.name), deps.dataDir)) {
          return [`${target.name}: skill "${change.name}" changed after this card was shown; ask the bot to propose it again`];
        }
        const checkedLib = checkTeammateLibrarySkill({
          from, target, name: change.name, action: change.action, dataDir: deps.dataDir, bots: store.bots ?? [],
        });
        if ("error" in checkedLib) return [`${target.name}: ${checkedLib.error}`];
        if (checkedLib.contentSha256 !== change.contentSha256) {
          return [`${target.name}: skill "${change.name}" changed after this card was shown; ask the bot to propose it again`];
        }
        return [];
      }
      const still = skillSwitchStillMatches(change.name, change.action, deps.skill(target, change.name), change.contentSha256);
      return "error" in still ? [`${target.name}: ${still.error}`] : [];
    });
    const planSteps = steps(record.changes);
    const turned = problems.length ? { error: `Nothing was changed. ${problems.join("; ")}` } : turnAll(planSteps);
    if ("error" in turned) {
      store.patchMessage(args.threadId, messageId, { card: { ...card, held: turned.error } });
      return { claimed: true, status: 422, error: turned.error };
    }
    const rollbackApplied = () => rollbackTurned(planSteps.map((step, index) => ({ step, applied: turned.applied[index] })));
    try {
      writeRecord(request.requestId, storedRecord(record.chiefId, record.changes, turned.applied));
    } catch (error) {
      const msg = saveFailMessage(error, "the change", rollbackApplied());
      try { store.patchMessage(args.threadId, messageId, { card: { ...card, held: msg } }); } catch {}
      return { claimed: true, status: 500, error: msg };
    }
    const done = serverLine(conversationLanguage(args.threadId), "server.teammateSkills.done", { count: record.changes.length });
    try {
      store.patchMessage(args.threadId, messageId, { card: { ...card, answered: "allow", held: undefined, title: done } });
    } catch (error) {
      const msg = saveFailMessage(error, "the card", rollbackApplied());
      try { writeRecord(request.requestId, record); } catch {}
      return { claimed: true, status: 500, error: msg };
    }
    deps.noteSkillChange(args.botId, args.threadId);
    decided("user-approved");
    return { claimed: true, outcome: "allowed-once" };
  }

  /** Turns every listed skill back, or none: refuses, changing nothing, once any of them moved on since. */
  function undo(botId: string, threadId: string, message: Message, request: SkillRequestCardData):
    | { claimed: true; state: "undone" }
    | { claimed: true; state: "invalid"; error: string; status: number; stale?: true } {
    const record = readRecord(request.requestId);
    const changes = record?.chiefId === botId ? record.changes : [];
    const refused = changes.flatMap((change) => {
      const why = deps.refusal(botId, change.botId);
      return why ? [`${botName(change.botId)}: ${why}`] : [];
    });
    if (refused.length) return { claimed: true, state: "invalid", error: `Nothing was changed. ${[...new Set(refused)].join("; ")}`, status: 403 };
    const moved = changes.some((change) => {
      const target = store.bot(change.botId);
      if (!target || target.home) return true;
      if (change.library) {
        return !deps.libraryEnabled?.() || !store.patchBot || !change.prior
          || libraryChangeMoved({
            from: store.bot(botId) ?? undefined,
            bot: target,
            name: change.name,
            action: change.action,
            expectedSha256: change.contentSha256,
            expectedPrior: change.prior,
            expectedAfter: change.after,
            priorAudience: change.priorAudience,
            dataDir: deps.dataDir,
            bots: store.bots ?? [],
          });
      }
      const current = deps.skill(target, change.name);
      return !current || current.kind === "fixed" || current.enabled !== (change.action === "enable") || current.text === null
        || skillContentSha256({ kind: current.kind, text: current.text }) !== change.contentSha256;
    });
    if (!changes.length || moved) return { claimed: true, state: "invalid", error: UNDO_STALE, status: 409, stale: true };
    const undone = turnAll(steps(changes, true));
    if ("error" in undone) return { claimed: true, state: "invalid", error: undone.error, status: 409 };
    dropRecord(request.requestId);
    if (message.card) store.patchMessage(threadId, message.id, { card: { ...message.card, undone: true } });
    deps.noteSkillChange(botId, threadId);
    return { claimed: true, state: "undone" };
  }

  return { stage, resolve, undo };
}
