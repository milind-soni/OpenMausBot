import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
  isLive(id: string): boolean;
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
    // The desktop's own window, or the owner's phone paired to it (the companion marks what it forwards): the owner's folders.
    if (auth.kind === "loopback") return (auth.desktopViewer || auth.companionDevice !== undefined) && !auth.trust && own ? owner() : null;
    if (!deps.isLive(auth.session.id) || auth.session.token || auth.via === "ticket") return null;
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
    const removal = pending.has(who) || marked(pathForOwner + ".remove", who);
    if (removal === null) return json(res, 503, {});
    if (removal) {
      forgetPerson(who);
      if (pending.has(who)) return json(res, 503, {});
    }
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
  const pending = new Set<string>();
  function marked(marker: string, person: string) {
    try {
      const stat = lstatSync(marker, { throwIfNoEntry: false });
      return stat?.isFile() && stat.size === person.length && readFileSync(marker, "utf8") === person;
    } catch (error) {
      console.warn("Could not verify automation folder removal", (error as NodeJS.ErrnoException).code);
      return null;
    }
  }

  function prepareFolderRemoval(person: string) {
    pending.add(person);
    try {
      const marker = file(person) + ".remove";
      if (!marked(marker, person)) writeFileAtomic(marker, person, { mode: 0o600 });
    } catch (error) {
      console.warn("Could not record pending automation folder removal", (error as NodeJS.ErrnoException).code);
    }
  }

  function forgetPerson(person: string) {
    if (!/^p_[\w-]+$/.test(person)) return;
    const path = file(person);
    const marker = path + ".remove";
    try {
      rmSync(path, { force: true });
      rmSync(marker, { force: true });
      pending.delete(person);
    } catch (error) {
      console.warn("Could not remove automation folders", (error as NodeJS.ErrnoException).code);
      prepareFolderRemoval(person);
    }
  }

  try {
    for (const entry of readdirSync(deps.dataDir)) {
      const match = /^automation-folders-(p_[\w-]+)\.json\.remove$/.exec(entry);
      if (match && marked(join(deps.dataDir, entry), match[1]!)) forgetPerson(match[1]!);
    }
  } catch (error) {
    console.warn("Could not check pending automation folder removals", (error as NodeJS.ErrnoException).code);
  }
  function requireRemovalRecorded(person: string) {
    if (pending.has(person) && !marked(file(person) + ".remove", person)) {
      throw new Error("Automation folder cleanup needs a member leave retry");
    }
  }

  return { route, prepareFolderRemoval, forgetPerson, requireRemovalRecorded };
}
