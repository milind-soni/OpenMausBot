import { z } from "zod";

import { VIDEO_DAILY_USD_LIMIT, VIDEO_MAX_PER_TURN_LIMIT, VIDEO_PROVIDERS } from "../shared/video-generation.ts";

export type { VideoGenerationConfig } from "../shared/video-generation.ts";

/** Clips bots make with generate_video. The provider's key is its connection's (`openrouter.key`, `xai.key`, `modelgo.key`, the Gemini key). */
export const videoGenConfigSchema = z.object({ provider: z.enum(VIDEO_PROVIDERS), model: z.string().trim().regex(/^(?:(?:[\w.-]{1,80}\/)?[\w.:-]{1,120})?$/, "Use a model ID like vendor/model"), maxPerTurn: z.number().int().min(1).max(VIDEO_MAX_PER_TURN_LIMIT), dailyUsd: z.number().min(1).max(VIDEO_DAILY_USD_LIMIT) }).partial().optional();
