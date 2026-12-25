// Who made each group chat on a Team Cloud (server-private, 0600): that person may manage it as an admin can. Security
// invariant: a group's own record of who opened its conversations never answers this, because its first conversation can
// be deleted and its selected one is whichever was opened last, which anyone in the group may have started.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import type { BotAccessLevel } from "../../shared/bot-access.ts";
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

const ONLY_MAKER = "Only an admin or whoever made this group chat can change it.";

type MadeGroup = Pick<GroupRecord, "id" | "memberIds" | "dm" | "defaultKind">;
/** Someone a bot's turn works for. */
export interface GroupPerson { key: string; admin: boolean; level(botId: string): BotAccessLevel }
/** What a Chief's tools change of a group. */
export interface GroupChange { memberIds?: readonly string[]; name?: string; bulletin?: string }
export type GroupRefusal = { status: 400 | 401 | 403; body: { error: string } };

export interface GroupMakersDeps {
  dataDir: string;
  bot(id: string): Pick<BotRecord, "name" | "defaultBot"> | null | undefined;
  group(id: string): MadeGroup | undefined;
  visibleFor(auth: RequestAuth): Pick<VisibleSet, "level">;
  sessionLive(id: string): boolean;
  /** Whoever opened this conversation of a group. */
  starter(threadId: string): string | undefined;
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
  /** Someone's own sign-in to the team: not MausBot in Chrome, a script's token or a sign-in made for one task. */
  const ownSignIn = (auth: RequestAuth): auth is RequestAuth & { kind: "session" } =>
    auth.kind === "session" && Boolean(auth.session.email && auth.session.teamRole) &&
    !auth.session.installation && !auth.session.moveIn && !auth.session.token;
  const record = (person: string, groupId: string): void => {
    if (makers.has(groupId)) return;
    makers.set(groupId, person);
    save();
    deps.announce(groupId, person);
  };
  /** Why someone may not put these bots in a group, or speak for the ones already in it. */
  const botsRefusal = (level: (botId: string) => BotAccessLevel, added: readonly string[], standing: readonly string[]): GroupRefusal | null => {
    for (const id of added) {
      const bot = deps.bot(id);
      // A person's own MausBot is nobody else's to see: one in the group would hide the group from everyone else.
      if (!bot || bot.defaultBot?.person || level(id) === "none") return { status: 400, body: { error: `unknown room member: ${id}` } };
    }
    const viewed = [...added, ...standing].find((id) => level(id) === "view");
    return viewed === undefined ? null : { status: 403, body: refusalFor(deps.bot(viewed)?.name ?? "this bot", "chat") };
  };
  const manages = (auth: RequestAuth, group: MadeGroup | undefined): group is MadeGroup =>
    group !== undefined && ownSignIn(auth) && !auth.scopes.includes("admin") && manageable(group) && makers.get(group.id) === personKey(auth.session);

  return {
    /** Records whoever made the group; it stays theirs. */
    made(auth: RequestAuth, group: Pick<GroupRecord, "id">): void {
      if (ownSignIn(auth)) record(personKey(auth.session), group.id);
    },
    /** Records the person a bot made the group for. */
    madeFor: (person: string, group: Pick<GroupRecord, "id">): void => record(person, group.id),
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
      const { memberIds } = body as { memberIds?: unknown };
      const added = Array.isArray(memberIds) ? memberIds.filter((id): id is string => typeof id === "string" && !group.memberIds.includes(id)) : [];
      return botsRefusal((id) => visible.level(id), added, Object.keys(everyones).length ? group.memberIds : []);
    },
    /** Security invariant: a Chief makes a group, or changes one's members, name or instructions, only as everyone behind
     * its turn could themselves: an admin any group, whoever made it theirs, and one nobody is recorded for its name and
     * instructions by whoever opened its conversation. `group` null: a new one of these members. */
    turnRefusal(people: readonly GroupPerson[], group: (MadeGroup & Pick<GroupRecord, "threadId">) | null, change: GroupChange): string | null {
      if (!people.length) return ONLY_MAKER;
      const added = (change.memberIds ?? []).filter((id) => !group?.memberIds.includes(id));
      for (const { key, admin, level } of people) {
        if (admin) continue;
        const theirs = !group || (manageable(group) && makers.get(group.id) === key);
        const opened = group !== null && !makers.has(group.id) && change.memberIds === undefined && deps.starter(group.threadId) === key;
        if (!theirs && !opened) return ONLY_MAKER;
        if (group?.memberIds.some((id) => level(id) === "none")) return ONLY_MAKER;
        const refused = botsRefusal(level, added, change.bulletin === undefined ? [] : group?.memberIds ?? []);
        if (refused) return refused.body.error;
      }
      return null;
    },
    /** Security invariant: whoever started the selected conversation of a group somebody else made does not rename or
     * instruct the group. */
    othersGroup(auth: RequestAuth, group: Pick<GroupRecord, "id">): string | null {
      if (auth.kind !== "session" || auth.session.scopes.includes("admin")) return null;
      const maker = makers.get(group.id);
      return maker === undefined || maker === personKey(auth.session) ? null : ONLY_MAKER;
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
