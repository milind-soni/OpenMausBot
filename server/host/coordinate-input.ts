import { z } from "zod";
import { fitsOnOneLine } from "../bot-profile.ts";
import { coordinateMessageMax, coordinateTooLong } from "../too-long.ts";
import { handoffFilesSchema } from "./handoff-files.ts";

const input = z.object({
  groupId: z.string().min(1).max(128).optional(),
  botIds: z.array(z.string().min(1).max(128)).min(1).max(4).refine(ids => new Set(ids).size === ids.length),
  message: z.string().trim().min(1).max(coordinateMessageMax),
  reason: z.string().trim().max(200).optional(),
  rework: z.boolean().default(false),
  thread: z.string().trim().min(1).max(128).default("standing"), title: z.string().trim().max(80).refine(fitsOnOneLine).optional(),
  reply: z.enum(["resume", "none"]).default("resume"),
  consult: z.boolean().default(false),
  amend: z.boolean().optional(),
  inMyFolder: z.boolean().optional(),
  done_when: z.string().trim().max(1000).optional(), answers: z.string().trim().min(1).max(128).optional(), files: handoffFilesSchema,
  modelSelection: z.unknown().optional(),
});

export function parseCoordinateInput(body: unknown) {
  const parsed = input.safeParse(body);
  if (parsed.success) return parsed;
  return { success: false as const, error: coordinateTooLong(parsed.error.issues) ?? `Provide 1-4 distinct botIds and a message of 1-${coordinateMessageMax} characters; thread is standing, new or the id of a thread you opened on that teammate, title one line of at most 80 characters, reply is resume or none, consult is a boolean, done_when at most 1000 characters, files at most 5 paths.` };
}

export function invalidCoordinateAmendment(call: z.infer<typeof input>, senderId: string, directChief: () => boolean): boolean {
  return Boolean(call.amend && (!directChief() || call.botIds.length !== 1 || call.botIds[0] === senderId
    || call.thread === "standing" || call.thread === "new" || call.consult || call.rework || call.reply !== "resume"
    || call.answers || call.files?.length || call.done_when || call.inMyFolder || call.title || (call.modelSelection !== undefined && call.modelSelection !== null)));
}
