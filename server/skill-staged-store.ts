import { z } from "zod";

import { isSkillName } from "../shared/skill-md.ts";
import type { StagedSkillFile } from "./skill-folder-files.ts";

export type StagedSkillAction = "create" | "update";

export interface StagedSkillWrite {
  id: string;
  action: StagedSkillAction;
  name: string;
  gist: string;
  source: string;
  files: StagedSkillFile[];
  sha256: string;
  referencesSha256?: string;
  filesSha256?: string;
  warnings: string[];
  skippedFiles: string[];
  createdAt: string;
  /** Updates fail closed if the live skill changed after the proposal was staged. */
  baseSha256?: string;
  baseFilesSha256?: string;
  baseAppliedStageId?: string;
}

export interface StagedStore {
  writes: Record<string, StagedSkillWrite>;
}

const stagedSkillWriteSchema = z.object({
  id: z.string(),
  action: z.enum(["create", "update"]),
  name: z.string().refine(isSkillName),
  gist: z.string(),
  source: z.string(),
  files: z.array(z.object({
    path: z.string(),
    content: z.string(),
    encoding: z.literal("base64").optional(),
    executable: z.boolean().optional(),
  })),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  referencesSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  filesSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  warnings: z.array(z.string()),
  skippedFiles: z.array(z.string()),
  createdAt: z.string(),
  baseSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  baseFilesSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  baseAppliedStageId: z.string().optional(),
}).superRefine((entry, ctx) => {
  if (entry.action === "update" && !entry.baseSha256) {
    ctx.addIssue({ code: "custom", message: "updated skills require their reviewed base revision" });
  }
});

export const stagedStoreSchema = z.object({ writes: z.record(z.string(), stagedSkillWriteSchema) });
