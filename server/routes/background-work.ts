import { z } from "zod";

import {
  BACKGROUND_WORK_LABEL_MAX_CHARS,
  BACKGROUND_WORK_MAX_TTL_MS,
  BACKGROUND_WORK_SUMMARY_MAX_CHARS,
  BackgroundWorkError,
  backgroundWorkSourceSchema,
  backgroundWorkStatusSchema,
  type BackgroundWorkTurnIdentity,
  type BackgroundWorkWakeHost,
} from "../host/background-work-wake.ts";
import { bearerToken } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const BACKGROUND_WORK_REGISTER_PATH = "/api/internal/background-work/register";
const REGISTER_PATH = BACKGROUND_WORK_REGISTER_PATH;
const COMPLETE_PATH = /^\/api\/internal\/background-work\/([^/]+)\/complete$/;
const MAX_REGISTER_BODY_BYTES = 4_096;
const MAX_COMPLETE_BODY_BYTES = BACKGROUND_WORK_SUMMARY_MAX_CHARS * 6 + 1_024;

const registerBodySchema = z.object({
  source: backgroundWorkSourceSchema,
  label: z.string().trim().min(1).max(BACKGROUND_WORK_LABEL_MAX_CHARS),
  ttlMs: z.number().int().positive().max(BACKGROUND_WORK_MAX_TTL_MS).optional(),
  expiresAt: z.number().int().finite().optional(),
}).strict();

const completeBodySchema = z.object({
  status: backgroundWorkStatusSchema,
  summary: z.string().max(BACKGROUND_WORK_SUMMARY_MAX_CHARS).optional(),
}).strict();

export interface ActiveTurnAuth {
  turn: BackgroundWorkTurnIdentity;
  refusal?: string | null;
}

export interface BackgroundWorkRoutesDeps {
  host: Pick<BackgroundWorkWakeHost, "registerFromTurn" | "complete">;
  resolveActiveTurn(authorization: string | string[] | undefined): ActiveTurnAuth | null;
  now?: () => number;
}

function errorStatus(error: unknown, fallback = 400): number {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status <= 599 ? status : fallback;
}

function sendError(res: Parameters<RouteHandler>[0]["res"], json: Parameters<RouteHandler>[0]["json"], error: unknown, fallbackStatus = 400): void {
  if (error instanceof BackgroundWorkError) {
    return json(res, error.status, {
      error: error.message,
      code: error.code,
      ...(error.runId !== undefined ? { runId: error.runId } : {}),
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return json(res, errorStatus(error, fallbackStatus), { error: message });
}

export function createBackgroundWorkRoutes(deps: BackgroundWorkRoutesDeps): RouteHandler {
  const now = deps.now ?? Date.now;

  return async ({ req, res, path, method, auth, json, readBody }) => {
    const isRegister = path === REGISTER_PATH;
    const completeMatch = isRegister ? null : COMPLETE_PATH.exec(path);
    if (!isRegister && !completeMatch) return PASS;

    // Local service boundary: reject remote/paired-device session callers.
    if (auth.kind !== "loopback" || auth.companionDevice !== undefined) {
      return json(res, 403, { error: "Background work endpoints are restricted to local loopback services." });
    }
    if (method !== "POST") {
      return json(res, 405, { error: "method not allowed" });
    }

    if (isRegister) {
      const initialAuth = deps.resolveActiveTurn(req.headers.authorization);
      if (!initialAuth) return json(res, 401, { error: "unauthorized" });
      if (initialAuth.refusal) return json(res, 403, { error: initialAuth.refusal });

      let rawBody: unknown;
      try {
        rawBody = await readBody(req, MAX_REGISTER_BODY_BYTES);
      } catch (error) {
        return sendError(res, json, error);
      }

      // Re-resolve turn and route restrictions after awaiting body I/O so no restriction toggled mid-read is bypassed.
      const turnAuth = deps.resolveActiveTurn(req.headers.authorization);
      if (!turnAuth) return json(res, 401, { error: "unauthorized" });
      if (turnAuth.refusal) return json(res, 403, { error: turnAuth.refusal });

      const parsed = registerBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        return json(res, 400, { error: "Invalid background work registration payload" });
      }
      if (parsed.data.ttlMs !== undefined && parsed.data.expiresAt !== undefined) {
        return json(res, 400, { error: "Provide either ttlMs or expiresAt, not both" });
      }
      const expiresAt = parsed.data.ttlMs !== undefined ? now() + parsed.data.ttlMs : parsed.data.expiresAt;
      try {
        const registered = deps.host.registerFromTurn({
          turn: turnAuth.turn,
          source: parsed.data.source,
          label: parsed.data.label,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        });
        return json(res, 201, registered);
      } catch (error) {
        return sendError(res, json, error, 500);
      }
    }

    const workId = completeMatch![1]!;
    if (!z.string().uuid().safeParse(workId).success) {
      return json(res, 404, { error: "Unknown background work item" });
    }
    const token = bearerToken(req.headers.authorization);
    if (!token) {
      return json(res, 401, { error: "unauthorized" });
    }

    let rawBody: unknown;
    try {
      rawBody = await readBody(req, MAX_COMPLETE_BODY_BYTES);
    } catch (error) {
      return sendError(res, json, error);
    }

    const parsed = completeBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return json(res, 400, { error: "Invalid background work completion payload" });
    }

    try {
      const result = await deps.host.complete({
        workId,
        completionToken: token,
        status: parsed.data.status,
        summary: parsed.data.summary,
      });
      return json(res, 200, {
        ok: true,
        workId,
        runId: result.runId,
        duplicate: result.duplicate,
      });
    } catch (error) {
      return sendError(res, json, error, 500);
    }
  };
}
