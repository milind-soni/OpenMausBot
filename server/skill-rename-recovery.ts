import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { isSkillName } from "../shared/skill-md.ts";

const nameSchema = z.string().refine(isSkillName);
const MAX_RECOVERY_BYTES = 16 * 1024 * 1024;
const botIdSchema = z.string().min(1).max(256).regex(/^[\w-]+$/);
const referenceSchema = z.object({
  file: z.enum(["pending-assignments.json", "shared-assignments.json", "share-notes.json", "skill-burger-savers.json", "department-skills.json", "library-opt-out.json"]),
  botId: botIdSchema.optional(),
  before: z.string().max(MAX_RECOVERY_BYTES).nullable(),
  after: z.string().max(MAX_RECOVERY_BYTES).nullable(),
}).strict().refine((file) => (file.file === "library-opt-out.json") === (file.botId !== undefined));
const recoverySchema = z.object({
  version: z.literal(1),
  from: nameSchema,
  to: nameSchema,
  beforeIdentity: z.string().max(MAX_RECOVERY_BYTES),
  afterIdentity: z.string().max(MAX_RECOVERY_BYTES),
  references: z.array(referenceSchema).max(100_000),
  assignments: z.array(z.object({
    id: botIdSchema,
    createdAt: z.number().finite().optional(),
    before: z.array(z.string().max(256)).max(100_000),
    after: z.array(z.string().max(256)).max(100_000),
  }).strict()).max(100_000),
}).strict().refine((record) => record.from !== record.to
  && new Set(record.assignments.map((bot) => bot.id)).size === record.assignments.length
  && new Set(record.references.map((file) => `${file.botId ?? ""}/${file.file}`)).size === record.references.length
  && record.assignments.every((bot) => bot.before.includes(record.from)
    && JSON.stringify(bot.after) === JSON.stringify([...new Set(bot.before.map((name) => name === record.from ? record.to : name))].sort())));

export type SkillRenameRecovery = z.infer<typeof recoverySchema>;
export type RenameRecoveryBot = { id: string; createdAt?: number; assignedSkills?: string[] };

function recoveryPath(root: string): string {
  return join(root, "rename-recovery", "intent.json");
}

function checkPath(root: string, path: string): void {
  const base = resolve(root);
  const parts = relative(base, resolve(path)).split(sep);
  if (parts.some((part) => !part || part === "..") || resolve(path) === base) throw new Error("unsafe rename recovery path");
  let current = base;
  for (const part of ["", ...parts]) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || (current === resolve(path) ? !stat.isFile() : !stat.isDirectory())) {
        throw new Error("unsafe rename recovery path");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export function skillRenameRecoveryPending(root: string): boolean {
  try {
    checkPath(root, recoveryPath(root));
    lstatSync(recoveryPath(root));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export function writeSkillRenameRecovery(root: string, record: SkillRenameRecovery): void {
  recoverySchema.parse(record);
  checkPath(root, recoveryPath(root));
  if (skillRenameRecoveryPending(root)) throw new Error("an earlier skill rename needs recovery");
  const text = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(text) > MAX_RECOVERY_BYTES) throw new Error("skill rename recovery record is too large");
  mkdirSync(dirname(recoveryPath(root)), { recursive: true, mode: 0o700 });
  writeFileAtomic(recoveryPath(root), text, { mode: 0o600 });
}

function referencePath(root: string, dataDir: string, file: SkillRenameRecovery["references"][number]): string {
  const base = file.botId === undefined ? root : dataDir;
  const path = file.botId === undefined ? join(root, file.file) : join(dataDir, "skill-state", file.botId, file.file);
  checkPath(base, path);
  return path;
}

function readOptional(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function sameAssignments(current: readonly string[] | undefined, saved: readonly string[]): boolean {
  return JSON.stringify(current ?? []) === JSON.stringify(saved);
}

export function replaySkillRenameRecovery(input: {
  root: string;
  dataDir: string;
  bots?: readonly RenameRecoveryBot[];
  patchAssigned?: (botId: string, assignedSkills: string[]) => void;
  committedSide(record: SkillRenameRecovery): "before" | "after";
}): { recovered: boolean } | { error: string; saved?: true } {
  const { root, dataDir } = input;
  if (!skillRenameRecoveryPending(root)) return { recovered: false };
  let saved = false;
  try {
    checkPath(root, recoveryPath(root));
    if (lstatSync(recoveryPath(root)).size > MAX_RECOVERY_BYTES) throw new Error("skill rename recovery record is too large");
    const record = recoverySchema.parse(JSON.parse(readFileSync(recoveryPath(root), "utf8")));
    const side = input.committedSide(record);
    const files = record.references.map((file) => {
      const path = referencePath(root, dataDir, file);
      const current = readOptional(path);
      if (current !== file.before && current !== file.after) throw new Error("rename references changed since the recovery record");
      return { path, text: file[side], current };
    });
    if (record.assignments.length && (!input.bots || !input.patchAssigned)) throw new Error("bot assignments are required to recover the rename");
    const assignments = record.assignments.flatMap((change) => {
      const bot = input.bots?.find((candidate) => candidate.id === change.id);
      if (!bot) return [];
      if (bot.createdAt !== change.createdAt) throw new Error("bot identity changed since the recovery record");
      if (!sameAssignments(bot.assignedSkills, change.before) && !sameAssignments(bot.assignedSkills, change.after)) {
        throw new Error("bot assignments changed since the recovery record");
      }
      return [{ id: bot.id, names: change[side] }];
    });
    for (const file of files) {
      if (file.current === file.text) continue;
      if (file.text === null) rmSync(file.path, { force: true });
      else {
        mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
        writeFileAtomic(file.path, file.text, { mode: 0o600 });
      }
    }
    for (const change of assignments) input.patchAssigned!(change.id, [...change.names]);
    saved = true;
    rmSync(recoveryPath(root));
    return { recovered: true };
  } catch (error) {
    return { error: `skill rename recovery is unresolved: ${error instanceof Error ? error.message : String(error)}`, ...(saved ? { saved: true } : {}) };
  }
}
