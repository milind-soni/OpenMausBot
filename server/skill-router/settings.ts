import type { AppConfig } from "../config.ts";

export const skillRouterEnabled = (cfg: AppConfig): boolean => cfg.features?.skillRouter === true;

/** OMB_SKILL_ROUTER_* fills the router's endpoint in a config file that was loaded without one. */
export function applySkillRouterEnv(cfg: AppConfig): void {
  cfg.skillRouter = { ...cfg.skillRouter };
  if (process.env.OMB_SKILL_ROUTER_URL !== undefined) cfg.skillRouter.url = process.env.OMB_SKILL_ROUTER_URL;
  if (process.env.OMB_SKILL_ROUTER_MODEL !== undefined) cfg.skillRouter.model = process.env.OMB_SKILL_ROUTER_MODEL;
  if (process.env.OMB_SKILL_ROUTER_API_KEY !== undefined) cfg.skillRouter.apiKey = process.env.OMB_SKILL_ROUTER_API_KEY;
}
