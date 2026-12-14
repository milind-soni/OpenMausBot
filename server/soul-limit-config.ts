import { z } from "zod";
import { BOT_PROFILE_LIMITS, BOT_SOUL_MAX_BYTES } from "../shared/bot-profile.ts";
import { loadConfig, type AppConfig } from "./config.ts";

export const DEFAULT_SOUL_LIMIT = BOT_PROFILE_LIMITS.soul;
export const soulLimitConfigSchema = z.number().int().min(BOT_PROFILE_LIMITS.soul).max(BOT_SOUL_MAX_BYTES);
export function soulLimit(cfg: AppConfig = loadConfig()): number { return cfg.soulLimit ?? DEFAULT_SOUL_LIMIT; }
