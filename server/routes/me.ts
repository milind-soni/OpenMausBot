// GET and PUT /api/me: a person's own profile on a Team Cloud (people-about.ts): the name and picture they go by and their
// "About you", read into their own turns only, with the address of their verified sign-in. On a self-hosted server the one
// profile (Settings → You and your bots → About you) is the owner's, and each signed-in person only chooses the name they go by here. Anywhere
// else this answers 404.
import { botAvatarUrlSchema } from "../../shared/bot-avatar.ts";
import type { CloudTeam } from "../cloud-team.ts";
import type { MemberProfile, MemberProfilePatch } from "../host/cloud-team-host.ts";
import { ABOUT_ME_MAX, normalizeAboutMe, PERSON_NAME_MAX, type SeedField } from "../people-about.ts";
import { cleanDisplayName, DISPLAY_NAME_MAX, type PersonNames } from "../host/person-names.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { WELCOME_HINT, type TeamWelcomeStore } from "../team-welcome.ts";
import type { SessionRecord } from "../sessions.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface MeRouteDeps {
  team: CloudTeam | null;
  session(auth: RequestAuth): SessionRecord | null;
  /** The person's own welcome to the team (team-welcome.ts): who invited them, whether they saw it, its steps they finished. */
  welcome: Pick<TeamWelcomeStore, "read" | "save">;
  profile(session: SessionRecord): MemberProfile;
  save(session: SessionRecord, patch: MemberProfilePatch): MemberProfile;
  /** `fillEmpty`: the desktop app's one-time seed from the person's own computer (seedMemberProfile). */
  seed(session: SessionRecord, offer: { name?: string; avatarUrl?: string }): { profile: MemberProfile; filled: SeedField[] };
  seeded(session: SessionRecord): SeedField[];
  /** After a save: the person's own windows and phones show it. */
  changed(): void;
  /** On a self-hosted server: the names people chose, and what each is called now (`shownAs`). Null anywhere else. */
  names?: { store: PersonNames; shownAs(session: SessionRecord): string } | null;
  /** On a self-hosted server: a member's own About me and picture, which the server's one profile (the owner's) is not.
   * `read` and `save` answer null for the owner, who keeps saving that one profile through PUT /api/config as before. */
  own?: {
    read(session: SessionRecord): MemberProfile | null;
    save(session: SessionRecord, patch: { aboutMe?: string; avatarUrl?: string }): MemberProfile | null;
  } | null;
}

export function createMeRoutes(deps: MeRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/me" && path !== "/api/me/welcome") return PASS;
    if (!deps.team && deps.names && path === "/api/me") {
      const session = deps.session(auth);
      if (!session) return json(res, 404, { error: "This computer goes by the name in Settings → You and your bots → About you." });
      const { store, shownAs } = deps.names;
      // `name` and `displayName` are one field for a member: the name they go by stays in the store it already has.
      const own = deps.own?.read(session) ?? null;
      if (method === "PUT") {
        const body = await readBody(req, 64 * 1024);
        const given = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
        const asked = own ? ["displayName", "name", "aboutMe", "avatarUrl"] as const : ["displayName"] as const;
        if (!asked.some((key) => given[key] !== undefined)) {
          return json(res, 400, own
            ? { error: "send { name, avatarUrl, aboutMe }: what to change about you" }
            : { error: "send { displayName }: the name you go by here, or \"\" to clear it" });
        }
        for (const key of asked) if (given[key] !== undefined && typeof given[key] !== "string") return json(res, 400, { error: `${key} must be text` });
        // Every field is checked before the first one is written, so a refused picture never leaves a changed name behind.
        const naming = (given.displayName ?? given.name) as string | undefined;
        let name: string | null = null;
        if (naming !== undefined) {
          name = naming.trim() ? cleanDisplayName(naming) : null;
          if (naming.trim() && !name) return json(res, 400, { error: `Your name is at most ${DISPLAY_NAME_MAX} characters, without control characters` });
        }
        const patch: { aboutMe?: string; avatarUrl?: string } = {};
        if (own) {
          if (given.aboutMe !== undefined) {
            // As it will be kept, so the length refused here is the length the writer would otherwise cut silently.
            if (normalizeAboutMe(given.aboutMe as string).length > ABOUT_ME_MAX) return json(res, 400, { error: `About you is at most ${ABOUT_ME_MAX} characters` });
            patch.aboutMe = given.aboutMe as string;
          }
          if (given.avatarUrl !== undefined) {
            if (given.avatarUrl && !botAvatarUrlSchema.safeParse(given.avatarUrl).success) return json(res, 400, { error: "Your picture must be one you uploaded here" });
            patch.avatarUrl = given.avatarUrl as string;
          }
        }
        if (naming !== undefined) store.save(session, name);
        if (own) {
          if (Object.keys(patch).length) deps.own!.save(session, patch);
          deps.changed();
        }
      } else if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const mine = deps.own?.read(session) ?? null;
      return json(res, 200, { displayName: store.of(session) ?? "", shownAs: shownAs(session), ...(mine ? { ...mine, name: store.of(session) ?? "" } : {}) });
    }
    if (!deps.team) return json(res, 404, { error: "not found" });
    const session = deps.session(auth);
    if (!session) return json(res, 403, { error: "Sign in to this team to have a profile." });
    const team = { id: deps.team.id, name: deps.team.name };
    if (path === "/api/me/welcome") {
      // PUT { welcomed?: true, hints?: [id] }: this person saw their welcome, or finished some of its steps. Theirs alone.
      if (method !== "PUT") return json(res, 405, { error: "method not allowed" });
      const body = await readBody(req, 8 * 1024);
      const given = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
      if (given.welcomed !== undefined && given.welcomed !== true) return json(res, 400, { error: "welcomed is true or absent" });
      if (given.hints !== undefined && (!Array.isArray(given.hints) || given.hints.length > 16 || !given.hints.every((hint) => typeof hint === "string" && WELCOME_HINT.test(hint)))) {
        return json(res, 400, { error: "hints are at most 16 step ids" });
      }
      if (given.welcomed === undefined && given.hints === undefined) return json(res, 400, { error: "send { welcomed: true } or { hints }" });
      return json(res, 200, { welcome: deps.welcome.save(personKey(session), { ...(given.welcomed ? { welcomed: true as const } : {}), ...(given.hints ? { hints: given.hints as string[] } : {}) }) });
    }
    if (method === "GET") return json(res, 200, { team, ...deps.profile(session), seeded: deps.seeded(session), welcome: deps.welcome.read(personKey(session)) });
    if (method !== "PUT") return json(res, 405, { error: "method not allowed" });
    const body = await readBody(req, 64 * 1024);
    const given = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
    const patch: MemberProfilePatch = {};
    for (const key of ["aboutMe", "name", "avatarUrl"] as const) {
      if (given[key] === undefined) continue;
      if (typeof given[key] !== "string") return json(res, 400, { error: `${key} must be text` });
      patch[key] = given[key];
    }
    if (!Object.keys(patch).length) return json(res, 400, { error: "send { name, avatarUrl, aboutMe }: what to change about you" });
    if (given.fillEmpty !== undefined && given.fillEmpty !== true) return json(res, 400, { error: "fillEmpty is true or absent" });
    if (given.fillEmpty === true && patch.aboutMe !== undefined) return json(res, 400, { error: "Only your name and picture fill in from your computer" });
    if (patch.aboutMe !== undefined && normalizeAboutMe(patch.aboutMe).length > ABOUT_ME_MAX) return json(res, 400, { error: `About you is at most ${ABOUT_ME_MAX} characters` });
    if (patch.name !== undefined && patch.name.trim().length > PERSON_NAME_MAX) return json(res, 400, { error: `Your name is at most ${PERSON_NAME_MAX} characters` });
    if (patch.avatarUrl && !botAvatarUrlSchema.safeParse(patch.avatarUrl).success) return json(res, 400, { error: "Your picture must be one you uploaded here" });
    if (given.fillEmpty === true) {
      const { profile, filled } = deps.seed(session, patch);
      if (filled.length) deps.changed();
      return json(res, 200, { team, ...profile, filled });
    }
    const saved = deps.save(session, patch);
    deps.changed();
    return json(res, 200, { team, ...saved });
  };
}
