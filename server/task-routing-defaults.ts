import { z } from "zod";

import { EFFORT_LEVELS } from "../shared/wire.ts";
import { isModelVariant } from "./contracts.ts";

const selection = z.object({
  instanceId: z.string().trim().min(1).max(200),
  model: z.string().trim().min(1).max(500),
  effort: z.enum(EFFORT_LEVELS).optional(),
  variant: z.string().refine(isModelVariant, "invalid model variant").optional(),
}).refine((value) => value.variant === undefined || value.effort === undefined,
  "choose either a model variant or an effort level");

export const taskRoutingDefaultsSchema = z.object({
  enabled: z.boolean().optional(),
  free: selection.optional(),
  daily: selection.optional(),
  advanced: selection.optional(),
}).strict();
