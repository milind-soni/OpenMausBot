import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import {
  analyzeSkillBench,
  parseSkillExpertRequest,
  SkillExpertInputError,
  type SkillExpertAnalysis,
  type SkillExpertRequest,
} from "./expert.ts";

export const SKILL_EXPERT_PATH = "/api/skill-expert/analyze";

const BODY_MAX = 4 * 1024;

export interface SkillExpertDeps {
  /** Admin scope by default. The parent may pass its own gate, but this
   * service is never on a member's or a bot shell's surface. */
  allowed?(auth: RequestAuth): boolean;
  /** Injectable for tests; the default runs the offline bench. */
  analyze?(request: SkillExpertRequest): Promise<SkillExpertAnalysis>;
}

/** Not added to ROUTES by this module and never listed by the app: the parent
 * wires the route deliberately, and every call needs an admin scope. */
export function createSkillExpertRoutes(deps: SkillExpertDeps = {}): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== SKILL_EXPERT_PATH || method !== "POST") return PASS;
    res.setHeader("cache-control", "no-store");
    if (!(deps.allowed?.(auth) ?? auth.scopes.includes("admin"))) {
      return json(res, 403, { error: "the skill expert needs an admin scope" });
    }
    let body: unknown;
    try {
      body = await readBody(req, BODY_MAX);
    } catch (error) {
      const status = (error as { status?: unknown }).status === 413 ? 413 : 400;
      return json(res, status, { error: status === 413 ? "request body too large" : "invalid JSON body" });
    }
    try {
      const request = parseSkillExpertRequest(body);
      return json(res, 200, await (deps.analyze ?? analyzeSkillBench)(request));
    } catch (error) {
      if (error instanceof SkillExpertInputError) return json(res, error.status, { error: error.message });
      console.error("skill expert:", error instanceof Error ? error.message : error);
      return json(res, 500, { error: "the skill bench failed to run" });
    }
  };
}
