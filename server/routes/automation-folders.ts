import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../atomic.ts";
import { routineVisible, webhookVisible, type RoutineRef, type VisibleSet } from "../bot-visibility.ts";
import { personKey, type OwnServer } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./pass.ts";

type Item = { id: string; botId: string };
interface Dependencies {
  dataDir: string;
  actorKey(auth: Extract<RequestAuth, { kind: "session" }>): string;
  ownServer(): OwnServer;
  visible(auth: RequestAuth): VisibleSet;
  sources(): {
    schedules: readonly (Item & RoutineRef)[];
    webhooks: readonly (Item & { groupId?: string })[];
    apps: readonly Item[];
  };
}

const name = z.string().trim().max(80).refine(value => !/[\r\n\t]/.test(value));
const key = z.string().regex(/^(schedule|webhook|app):[\w-]{1,160}$/);
const move = z.object({ key, folder: name, previous: name }).strict();
const stored = z.record(key, name);

export function createAutomationFolders(deps: Dependencies) {
  function person(auth: RequestAuth) {
    const own = deps.ownServer();
    const owner = () => own?.admin ? personKey({ id: "", email: own.admin }) : "local-owner";
    if (auth.kind === "loopback") return auth.desktopViewer && !auth.trust && own ? owner() : null;
    if (auth.session.token || auth.via === "ticket") return null;
    if (own && auth.scopes.includes("admin") && !auth.session.email && !auth.session.teamRole && !auth.session.owner) return owner();
    return deps.actorKey(auth);
  }

  function file(person: string) {
    if (!/^(local-owner|p_[\w-]+)$/.test(person)) throw new Error("Invalid folder owner");
    return join(deps.dataDir, "automation-folders-" + person + ".json");
  }

  function read(path: string): Record<string, string> {
    try {
      return stored.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  const route: RouteHandler = async ({ path, method, auth, req, res, json, readBody }) => {
    if (path !== "/api/automation-folders" || (method !== "GET" && method !== "POST")) return PASS;
    res.setHeader("Cache-Control", "private, no-store");
    const who = person(auth);
    if (!who) return json(res, 403, {});
    if (method === "POST" && req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") return json(res, 415, {});
    const update = method === "POST" ? move.safeParse(await readBody(req, 2048)) : null;
    if (update && !update.success) return json(res, 400, {});
    if (who !== person(auth)) return json(res, 403, {});
    const visible = deps.visible(auth);
    const { schedules, webhooks, apps } = deps.sources();
    const allowed = new Set([
      ...schedules.filter(row => routineVisible(row, visible)).map(row => "schedule:" + row.id),
      ...webhooks.filter(row => webhookVisible(row, visible)).map(row => "webhook:" + row.id),
      ...apps.filter(row => visible.bot(row.botId)).map(row => "app:" + row.id),
    ]);
    const pathForOwner = file(who);
    const folders = read(pathForOwner);
    if (update) {
      const { key, previous, folder } = update.data;
      if (!allowed.has(key)) return json(res, 404, {});
      if ((folders[key] ?? "") !== previous) return json(res, 409, {});
      if (folder) folders[key] = folder;
      else delete folders[key];
      writeFileAtomic(pathForOwner, JSON.stringify(folders) + "\n", { mode: 0o600 });
    }
    return json(res, 200, { folders: Object.fromEntries(Object.entries(folders).filter(([id]) => allowed.has(id))) });
  };
  function forgetPerson(person: string) {
    try {
      rmSync(file(person), { force: true });
    } catch {
      console.warn("Could not remove automation folders");
    }
  }
  return { route, forgetPerson };
}
