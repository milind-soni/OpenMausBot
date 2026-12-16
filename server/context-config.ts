import { z } from "zod";

export const contextConfigSchema = z.object({
  compactAt: z.number().positive().max(10_000_000).optional(),
  autoCompact: z.boolean().optional(),
  codexIdleCompaction: z.object({ idleMinutes: z.number().int().min(1).max(24 * 60) }).strict().optional(),
});
