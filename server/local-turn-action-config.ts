import { posix } from "node:path";
import { z } from "zod";

const localTurnActionSchema = z.strictObject({
  enabled: z.boolean(),
  executable: z.string().refine((path) => posix.isAbsolute(path) && posix.normalize(path) === path &&
    !path.includes("\0") && !path.endsWith("/")),
  botIds: z.array(z.string().min(1).refine((id) => id.trim() === id))
    .min(1).refine((ids) => new Set(ids).size === ids.length),
});

export const localTurnActionStoredShape = { localTurnAction: localTurnActionSchema.optional().catch(undefined) };
