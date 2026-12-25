// Who made each group chat on a Team Cloud (server-private, 0600): that person may manage it as an admin can. Security
// invariant: a group's own record of who opened its conversations never answers this, because its first conversation can
// be deleted and its selected one is whichever was opened last, which anyone in the group may have started.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { atLeast } from "../../shared/bot-access.ts";
import { writeFileAtomic } from "../atomic.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { personKey } from "../person-key.ts";
import { clientGroupPatchViolation, type RequestAuth } from "../request-auth.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import { userError } from "../user-errors.ts";
import { refusalFor } from "./bot-access-gate.ts";

const GROUP_MAKERS_FILE = "group-makers.json";
const fileSchema = z.object({ version: z.literal(1), makers: z.record(z.string(), z.string().regex(/^p_[\w-]{22}$/)) });
const GROUP = /^\/api\/groups\/([\w-]+)$/;
/** What a maker may change beyond what any member may send. */
const MAKER_FIELDS: ReadonlySet<string> = new Set(["name", "description", "memberIds", "defaultResponder"]);

type MadeGroup = Pick<GroupRecord, "id" | "memberIds" | "dm" | "defaultKind">;
export type GroupRefusal = { status: 400 | 401 | 403; body: { error: string } };

export interface GroupMakersDeps {
  dataDir: string;
  bot(id: string): Pick<BotRecord, "name" | "defaultBot"> | null | undefined;
  group(id: string): MadeGroup | undefined;
  visibleFor(auth: RequestAuth): Pick<VisibleSet, "level">;
  sessionLive(id: string): boolean;
  /** The group's maker is told it is theirs, on every page they have open. */
  announce(groupId: string, person: string): void;
}

export function createGroupMakers(deps: GroupMakersDeps) {
  const file = join(deps.dataDir, GROUP_MAKERS_FILE);
  let makers = new Map<string, string>();
  try {
    makers = new Map(Object.entries(fileSchema.parse(JSON.parse(readFileSync(file, "utf8"))).makers));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`group makers: ${file} is unreadable; only admins manage the groups made before now`);
  }
  const save = () => {
    try {
      writeFileAtomic(file, `${JSON.stringify({ version: 1, makers: Object.fromEntries(makers) })}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn(`group makers: could not save ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const manageable = (group: Pick<MadeGroup, "dm" | "defaultKind">) => !group.dm && !group.defaultKind;
  /** An admin manages every group already; MausBot in Chrome and a sign-in made for one task are never the maker. */
  const makerSession = (auth: RequestAuth): auth is RequestAuth & { kind: "session" } =>
    auth.kind === "session" && !auth.scopes.includes("admin") && Boolean(auth.session.email && auth.session.teamRole) &&
    !auth.session.installation && !auth.session.moveIn && !auth.session.token;
  const manages = (auth: RequestAuth, group: MadeGroup | undefined): group is MadeGroup =>
    group !== undefined && makerSession(auth) && manageable(group) && makers.get(group.id) === personKey(auth.session);

  return {
    /** Records whoever made the group; it stays theirs. */
    made(auth: RequestAuth, group: Pick<GroupRecord, "id">): void {
      if (auth.kind !== "session" || !auth.session.email || makers.has(group.id)) return;
      const person = personKey(auth.session);
      makers.set(group.id, person);
      save();
      deps.announce(group.id, person);
    },
    manages,
    /** The person whose copy of the group says they may manage it. */
    managedBy: (person: string, group: Pick<MadeGroup, "id" | "dm" | "defaultKind">): boolean => manageable(group) && makers.get(group.id) === person,
    /** Whether a request changes or deletes a group its sender made: `patchRefusal` then weighs it, bot by bot. */
    weighs(auth: RequestAuth, method: string, path: string): boolean {
      const id = method === "PATCH" || method === "DELETE" ? GROUP.exec(path)?.[1] : undefined;
      return id !== undefined && manages(auth, deps.group(id));
    },
    /** Why the maker's change is refused, asked once its body was read; null lets it through to the checks an admin's
     * change passes. */
    patchRefusal(auth: RequestAuth, group: MadeGroup | undefined, body: unknown): GroupRefusal | null {
      if (!manages(auth, group) || (auth.kind === "session" && !deps.sessionLive(auth.session.id))) return { status: 401, body: userError("serverError.auth.sessionExpired") };
      if (!body || typeof body !== "object" || Array.isArray(body)) return { status: 400, body: { error: "body must be a JSON object" } };
      const everyones = Object.fromEntries(Object.entries(body).filter(([key]) => !MAKER_FIELDS.has(key)));
      const field = clientGroupPatchViolation(everyones);
      if (field) return { status: 403, body: { error: `forbidden: whoever made a group chat may not change its "${field}" (needs the admin scope)` } };
      const visible = deps.visibleFor(auth);
      const cannotChat = (id: string): GroupRefusal | null => {
        const level = visible.level(id);
        return level === "none" || atLeast(level, "chat") ? null : { status: 403, body: refusalFor(deps.bot(id)?.name ?? "this bot", "chat") };
      };
      const { memberIds } = body as { memberIds?: unknown };
      const added = Array.isArray(memberIds) ? memberIds.filter((id): id is string => typeof id === "string" && !group.memberIds.includes(id)) : [];
      for (const id of added) {
        const bot = deps.bot(id);
        // A person's own MausBot is nobody else's to see: one in the group would hide the group from everyone else.
        if (!bot || bot.defaultBot?.person || visible.level(id) === "none") return { status: 400, body: { error: `unknown room member: ${id}` } };
      }
      for (const id of [...added, ...(Object.keys(everyones).length ? group.memberIds : [])]) {
        const refused = cannotChat(id);
        if (refused) return refused;
      }
      return null;
    },
    /** Security invariant: whoever started the selected conversation of a group somebody else made, or of the team's own
     * group, does not rename or instruct the group. */
    othersGroup(auth: RequestAuth, group: Pick<GroupRecord, "id" | "defaultKind">): string | null {
      if (auth.kind !== "session" || auth.session.scopes.includes("admin")) return null;
      if (group.defaultKind) return "Only an admin can change this group chat.";
      const maker = makers.get(group.id);
      return maker === undefined || maker === personKey(auth.session) ? null : "Only an admin or whoever made this group chat can change it.";
    },
    forgetGroup(groupId: string): void {
      if (makers.delete(groupId)) save();
    },
    /** What someone who left made is the admins' to manage, and stays so if they join again. */
    forgetPerson(person: string): void {
      const before = makers.size;
      for (const [groupId, maker] of makers) if (maker === person) makers.delete(groupId);
      if (makers.size !== before) save();
    },
  };
}

export type GroupMakers = ReturnType<typeof createGroupMakers>;
