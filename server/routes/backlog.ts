import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { isBacklogStatus } from "../../shared/backlog.ts";
import { defaultBacklogTasksDir, listBacklogTasks, updateBacklogTaskStatus } from "../backlog.ts";
import { ownerOrAdmin } from "../request-auth.ts";
import { PASS, type RouteContext, type RouteHandler } from "./pass.ts";

const updateStatusSchema = z.object({
  status: z.string().trim().min(1),
});

export interface BacklogRouteDeps {
  tasksDir?: () => string;
}

export function createBacklogRoutes(deps: BacklogRouteDeps = {}): RouteHandler {
  const resolveDir = deps.tasksDir ?? defaultBacklogTasksDir;

  return async ({ req, res, url, path, method, auth, json, readBody }: RouteContext) => {
    if (path !== "/api/backlog/tasks" && !path.startsWith("/api/backlog/tasks/")) return PASS;
    if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Admin access required." });

    const dir = resolveDir();

    if (path === "/api/backlog/tasks") {
      if (method !== "GET") return json(res, 405, { error: "Use GET." });
      const statusParam = url.searchParams.get("status")?.trim();
      if (statusParam && !isBacklogStatus(statusParam)) {
        return json(res, 400, { error: "Invalid backlog status filter." });
      }
      const list = listBacklogTasks(dir);
      const tasks = statusParam ? list.tasks.filter((task) => task.status === statusParam) : list.tasks;
      return json(res, 200, { ...list, tasks });
    }

    const match = /^\/api\/backlog\/tasks\/([^/]+)$/.exec(path);
    if (match) {
      if (method !== "PATCH") return json(res, 405, { error: "Use PATCH." });
      let taskId: string;
      try {
        taskId = decodeURIComponent(match[1]!);
      } catch {
        return json(res, 400, { error: "Invalid task id." });
      }
      const rawBody = await readBody(req as IncomingMessage);
      const parsed = updateStatusSchema.safeParse(rawBody);
      if (!parsed.success || !isBacklogStatus(parsed.data.status)) {
        return json(res, 400, { error: "Invalid status." });
      }
      const updated = updateBacklogTaskStatus(taskId, parsed.data.status, dir);
      if (!updated) return json(res, 404, { error: "Task not found." });
      return json(res, 200, { task: updated });
    }

    return PASS;
  };
}

export const backlogRoutes: RouteHandler = createBacklogRoutes();
