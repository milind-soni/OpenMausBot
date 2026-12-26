// A Team Cloud's side of the audience rule (server/audience.ts, docs/team-cloud.md): which conversation is whose, which
// memory layer a turn reads and writes, whose "About you" and profile a turn gets, who "you" is for a member session,
// and what that session is told. On any server that is not a Team Cloud every answer here is the plain one (the bot's own
// memory, the server's profile), so a My Cloud and a desktop behave exactly as before.
import type { ThreadAudiences } from "../bot-visibility.ts";
import { type Audience, baseBotId, layerAudience, layerId, mayRead, memberAudience, audienceMember, roomAudience, threadAudienceFrom } from "../audience.ts";
import type { CloudTeam, TeamRole } from "../cloud-team.ts";
import { ABOUT_ME_MAX, createPeopleAbout, type PeopleAbout, type PersonProfilePatch, type SeedField } from "../people-about.ts";
import { personKey } from "../person-key.ts";
import { ensureWorkspace, loadMemory, workspaceDir } from "../workspace.ts";
import type { EngineHomes } from "../engine-homes/engine-homes.ts";
import { storeThreads, type StoreBotThreads } from "../engine-homes/migrate.ts";
import type { ConversationShares } from "./conversation-shares.ts";
import { createTeamBoxScope, type TeamBoxBots, type TeamBoxScopeDeps } from "./team-box-scope.ts";
import type { BoxAudienceScope } from "../bot-box/box.ts";
import { provideGitAudience } from "../github/git-access.ts";

export interface CloudTeamHostDeps {
  team: CloudTeam | null;
  dataDir: string;
  store: { groupByThread(threadId: string): { id: string } | undefined; laneRoom?(threadId: string): string | undefined; readonly bots?: StoreBotThreads & TeamBoxBots };
  starters: { get(threadId: string): string | undefined };
  /** Keys that name no person (nobody, outside). */
  markers: ReadonlySet<string>;
  /** Conversations their people shared (host/conversation-shares.ts). */
  shares?: Pick<ConversationShares, "audienceOf" | "readers" | "isShareKey">;
  language?: () => string | undefined;
  /** config.json's one profile. On a team it is nobody's: it is handed to the member whose address it names, then
   * cleared. */
  serverProfile?: { read(): ServerProfile | undefined; clear(): void };
  /** Started on a team: each audience's engines get their own home (server/engine-homes). */
  engineHomes?: Pick<EngineHomes, "start">;
  /** Given the audience rule on a team, for every box (server/host/team-box-scope.ts). */
  box?: { scopeAudiences(scope: BoxAudienceScope | null): void };
  /** The team's shared folder in each bot's boxes (server/host/team-files-host.ts). */
  teamFiles?: TeamBoxScopeDeps["teamFiles"];
  /** Off a Cloud team, on a self-hosted server: each signed-in member keeps an About me and a picture of their own
   * (host/person-names.ts selfHostedMember), while the server's one profile stays the owner's. Only the profile answers
   * here change: the audience rule, the memory layers, the boxes, the engine homes and every visibility answer stay
   * exactly as they are off a team. Absent on a team; present wherever the server is self-hosted, a desktop-managed
   * install included, where an email-signed-in person who is not the owner keeps a profile of their own just the same. */
  selfHosted?: {
    /** Whether this session is a member rather than the owner. */
    member(session: MemberSession): boolean;
    /** The name a member chose here (host/person-names.ts); off a team the per-person store keeps no name. */
    name(person: string): string | undefined;
    /** The person the server's profile names, by their key, or null when it names no address. A per-person record is
     * never deleted, so the owner is asked for by this and not inferred from a record's absence: otherwise an address
     * typed into the server's profile later, or moved to someone else, would leave a stale record behind and go on
     * reading a conversation as its own when the server's one profile is now the right answer. */
    ownerKey(): string | null;
    /** The sign-in list's one admin, by their key, on a server nobody else signs in to (own-home.ts oneOwner), or null.
     * The server's own person as well as `ownerKey`, so a conversation they started signed in with another address than
     * the profile's stays the server's one profile's. */
    soleAdminKey?(): string | null;
    /** Whether this key is one of the server's own devices rather than a member: a live session of the server's own
     * person (no address, and not a guest or a pairing made for someone else), whose key is its session's and so never
     * equal to `ownerKey`. A device paired with a code is the owner's
     * (host/person-names.ts selfHostedMember), so without this a conversation it started would read as a member's. */
    ownDevice(person: string): boolean;
    /** This turn's own window: the line that began it, and the distinct people who have written from it onwards, each
     * by their key and null for the owner's. `unnamed` is a window whose first line names no sender and that nobody
     * else has joined, which is the server's own person. Null when the turn has no request line of its own (a routine,
     * an automation, or no record), where the conversation's own rule answers instead. */
    turnWindow(threadId: string, generation: string): { unnamed: boolean; writers: ReadonlyArray<string | null> } | null;
  };
}

export interface TeamSessionInfo { id: string; name: string; role: TeamRole }

export interface ServerProfile { name?: string; email?: string; aboutMe?: string; avatarUrl?: string }

/** "You" for a person signed in to a team: their own name, picture and About you, and the address of their verified claim. */
export interface MemberProfile { name: string; email: string; aboutMe: string; avatarUrl?: string }

export type MemberProfilePatch = Omit<PersonProfilePatch, "email" | "seeded"> & { aboutMe?: string };

type MemberSession = { id: string; email?: string };

/** A turn asking whose profile it gets: the person it acts for, or null, with the generation that names its window. */
export interface ProfileTurn { actor: string | null; generation: string }

export function createCloudTeamHost(deps: CloudTeamHostDeps) {
  const team = deps.team;
  const people: PeopleAbout = createPeopleAbout(deps.dataDir);
  const audienceOf = (threadId: string): Audience => (team ? deps.shares?.audienceOf(threadId) : null)
    ?? threadAudienceFrom({ room: deps.store.groupByThread(threadId)?.id ?? deps.store.laneRoom?.(threadId), starter: deps.starters.get(threadId), markers: deps.markers });
  /** The person an audience is private to; a conversation shared with one person is nobody's own. */
  const ownPerson = (audience: Audience): string | null => {
    const person = audienceMember(audience);
    return person && !deps.shares?.isShareKey(person) ? person : null;
  };
  if (team) deps.engineHomes?.start({ dataDir: deps.dataDir, audienceOf, threads: () => storeThreads(deps.store.bots ?? []), ownAudience: (audience) => ownPerson(audience) !== null });
  if (team) deps.box?.scopeAudiences(createTeamBoxScope({ audienceOf, bots: () => deps.store.bots ?? [], ...(deps.teamFiles ? { teamFiles: deps.teamFiles } : {}) }));
  // A bot's git uses the GitHub sign-in of the member whose own conversation it is, and nobody's elsewhere.
  if (team) provideGitAudience((threadId) => ownPerson(audienceOf(threadId)));
  /** The layer a turn in this conversation writes into: the bot's own folder off a team or for the team's conversations,
   * a sibling folder for a room's or a member's. The folder exists before the turn starts, so the box can bind it. */
  const layer = (botId: string, threadId: string): string => {
    if (!team) return botId;
    const id = layerId(botId, audienceOf(threadId));
    if (id !== botId) ensureWorkspace(id, deps.language?.());
    return id;
  };
  const claimed = (session: MemberSession) => session.email?.trim().toLowerCase() ?? "";
  /** The server's profile becomes the person's whose address it names, filling only what they have not set themselves. */
  const adoptServerProfile = (email: string): boolean => {
    const server = deps.serverProfile?.read();
    if (!team || !email || server?.email?.trim().toLowerCase() !== email) return false;
    const person = personKey({ id: "", email });
    const own = people.profile(person);
    people.saveProfile(person, { email, ...(own.name ? {} : { name: server.name ?? "" }), ...(own.avatarUrl ? {} : { avatarUrl: server.avatarUrl ?? "" }) });
    if (server.aboutMe?.trim() && !people.read(person)) people.write(person, server.aboutMe);
    deps.serverProfile!.clear();
    return true;
  };
  /** A person seen with a verified claim: their address is kept for the turns that name them. */
  const met = (session: MemberSession): string | null => {
    const email = claimed(session);
    if (!team || !email) return null;
    adoptServerProfile(email);
    const person = personKey(session);
    if (people.profile(person).email !== email) people.saveProfile(person, { email });
    return person;
  };
  const personName = (person: string | null | undefined): string | undefined => {
    if (!team || !person || deps.markers.has(person)) return undefined;
    try {
      const own = people.profile(person);
      return own.name || own.email || undefined;
    } catch {
      return undefined;
    }
  };
  /** Who a signed-in team session is, as "you": never the server's profile. */
  const memberProfile = (session: MemberSession): MemberProfile => {
    const person = met(session) ?? personKey(session);
    const own = people.profile(person);
    return { name: own.name ?? "", email: claimed(session), aboutMe: people.read(person), ...(own.avatarUrl ? { avatarUrl: own.avatarUrl } : {}) };
  };
  /** A member of a self-hosted server, by their person key, once they are known here. Their record is written the first
   * time the settings screen reads their profile, so a turn can tell them from the owner without a session in hand. */
  const selfHostedPerson = (session: MemberSession): string | null => {
    if (team || !deps.selfHosted?.member(session)) return null;
    const person = personKey(session);
    const email = claimed(session);
    if (people.profile(person).email !== email) people.saveProfile(person, { email });
    return person;
  };
  /** Whether a key is the server's own rather than a member's: the address the server's profile names, or one of its
   * own devices signed in with no address at all. Every key is the server's own while its profile names no address,
   * where nobody is a member (host/person-names.ts selfHostedMember), so a conversation and a memory layer stay the
   * server's one profile's just as a session does. */
  const selfHostedOwnPerson = (person: string): boolean => {
    // Asked first, and for its own sake: the device is recorded the moment it is seen (host/person-names.ts
    // ownDevice), which must not wait for the server's profile to name an address. A device that starts a
    // conversation before the owner types one in, and whose session is revoked after, is still the server's own.
    const device = deps.selfHosted!.ownDevice(person);
    const owner = deps.selfHosted!.ownerKey();
    return owner === null || person === owner || person === deps.selfHosted!.soleAdminKey?.() || device;
  };
  /** Whose About me a turn on a self-hosted server gets: the member whose own conversation this is, which is the person
   * the server already records as its starter (server/thread-starters.ts). Nobody for a room, for a conversation with no
   * recorded starter and for the owner's own, so those get the server's one profile exactly as before. */
  const selfHostedThreadPerson = (threadId: string): string | null => {
    if (team || !deps.selfHosted || deps.store.groupByThread(threadId)) return null;
    const starter = deps.starters.get(threadId);
    return !starter || deps.markers.has(starter) || selfHostedOwnPerson(starter) ? null : starter;
  };
  /** Whose About me a turn on a self-hosted server gets: the person it acts for, so nobody reads another person's own
   * profile by writing in their conversation. "server" is the server's one profile, a key is that member's own, and
   * null is nobody's, which is answered with an empty one. A turn that acts for no one person is answered from its own
   * window and never from the conversation's whole history, so one earlier line of someone else's does not take the
   * owner's own profile away from every later turn there. Never called on a team. */
  const profilePersonFor = (threadId: string, turn: ProfileTurn): "server" | string | null => {
    if (turn.actor !== null) return deps.markers.has(turn.actor) || selfHostedOwnPerson(turn.actor) ? "server" : turn.actor;
    const window = deps.selfHosted!.turnWindow(threadId, turn.generation);
    if (window?.unnamed) return "server";
    if (!window?.writers.length) return selfHostedThreadPerson(threadId) ?? "server";
    const whose = new Set(window.writers.map((writer) => writer === null || selfHostedOwnPerson(writer) ? "server" : writer));
    if (whose.size !== 1) return null;
    const only = [...whose][0]!;
    return only === "server" ? "server" : deps.markers.has(only) ? null : only;
  };
  /** The member a memory layer belongs to on a self-hosted server, for the facts a turn saved into it. Null off that
   * server, for a bot's own folder, for a room's layer, for a marker and for the owner's. Never gated on a record
   * existing: a member's first turn would otherwise put their own words in the owner's About me. */
  const selfHostedLayerPerson = (layerOrBotId: string): string | null => {
    if (team || !deps.selfHosted) return null;
    const person = audienceMember(layerAudience(layerOrBotId));
    return !person || deps.markers.has(person) || selfHostedOwnPerson(person) ? null : person;
  };
  /** "You" for a member of a self-hosted server: their own About me and picture, the name they chose here, and the
   * address they signed in with. Null for the owner, who keeps the server's one profile, and anywhere on a team. */
  const ownProfile = (session: MemberSession): MemberProfile | null => {
    const person = selfHostedPerson(session);
    if (!person) return null;
    const own = people.profile(person);
    return { name: deps.selfHosted!.name(person) ?? "", email: claimed(session), aboutMe: people.read(person), ...(own.avatarUrl ? { avatarUrl: own.avatarUrl } : {}) };
  };
  return {
    team,
    audienceOf,
    layer,
    /** Whether this session has a profile of its own rather than the server's: a member of a self-hosted server. */
    hasOwnProfile: (session: MemberSession): boolean => selfHostedPerson(session) !== null,
    ownProfile,
    /** Settings → You and your bots for a member of a self-hosted server: their own About me and picture, never the
     * server's. The name they go by is kept where it already is (host/person-names.ts), so this saves none. Null for the
     * owner, whose save goes to the server's one profile as before. */
    saveOwnProfile(session: MemberSession, patch: Pick<MemberProfilePatch, "aboutMe" | "avatarUrl">): MemberProfile | null {
      const person = selfHostedPerson(session);
      if (!person) return null;
      if (patch.avatarUrl !== undefined) people.saveProfile(person, { avatarUrl: patch.avatarUrl });
      if (patch.aboutMe !== undefined) people.write(person, patch.aboutMe);
      return ownProfile(session);
    },
    /** The member whose own conversation this is on a self-hosted server, for the facts a turn there saves. */
    selfHostedThreadPerson,
    /** Whose About me and whose saved preference this self-hosted turn belongs to. */
    profilePersonFor: (threadId: string, turn: ProfileTurn): "server" | string | null => (team || !deps.selfHosted ? "server" : profilePersonFor(threadId, turn)),
    /** What a turn in this conversation reads: its own layer and the team's (the bot's own folder). */
    memoryIds(botId: string, threadId: string): string[] {
      const own = layer(botId, threadId);
      return own === botId ? [botId] : [own, botId];
    },
    /** The folders a turn's box must put back besides the bot's own: its layer, when it has one. */
    layerDirs(botId: string, threadId: string): string[] {
      const own = layer(botId, threadId);
      return own === botId ? [] : [workspaceDir(own)];
    },
    /** Captured facts about the person, into that person's own "About you"; nothing for the team's or a room's layer.
     * Off a team: a member's own layer on a self-hosted server, and null for every other layer there, which sends the
     * facts to the server's one About me (the owner's) as before. Off a team only a preference a member's own turn
     * saved (host/person-preference.ts) names a member's layer: memory upkeep and a bot's forget take only lines that
     * name no sender, which are the server's own person's even in a conversation a member started, so they hand in the
     * bot's own id and reach the server's one About me. */
    learnAbout(layerOrBotId: string, plan: (current: string) => { next: string; count: number } | null): number | "full" | null {
      const person = team ? ownPerson(layerAudience(layerOrBotId)) : selfHostedLayerPerson(layerOrBotId);
      if (!person) return team ? 0 : null;
      const planned = plan(people.read(person));
      if (!planned) return 0;
      // A member's own About me is kept to ABOUT_ME_MAX (people-about.ts), which is shorter than the plan's own limit,
      // so a longer one would be cut on the way to disk and the facts reported kept all the same. Refuse it whole
      // instead, and never offer it to the server's one About me, which is the owner's and not theirs.
      if (!team && planned.next.trim().length > ABOUT_ME_MAX) return "full";
      people.write(person, planned.next);
      return planned.count;
    },
    /** Whether a turn in `threadId` may read `other` (the read rule). Off a team: everything, as before. */
    readableFrom(threadId: string): (other: string) => boolean {
      if (!team) return () => true;
      const turn = audienceOf(threadId);
      return (other) => mayRead(audienceOf(other), turn);
    },
    /** The team's notes, read-only, for a turn that writes elsewhere (a room's or a member's layer), and that the box
     * keeps the team's folder read-only for it, so a refused write there is never a surprise. */
    sharedNotesPrompt(botId: string, threadId: string): string {
      if (!team || layer(botId, threadId) === botId) return "";
      const readOnly = `\n\nYour shared folder (${workspaceDir(botId)}) holds ${team.name}'s notes and skills: in this conversation they are read-only, and writing there fails. Save what you learn here with your memory tools, and make files in your working folder.`;
      const shared = loadMemory(botId);
      if (!shared) return readOnly;
      return `${readOnly}\n\n${team.name}'s shared notes with you (read-only here; what you save in this conversation stays with it):\n${shared.text}`;
    },
    /** "About the user" for a turn: on a team only a member's own, with their name, in their own conversations; the
     * server's profile otherwise. */
    profileFor<T extends { aboutMe?: string }>(threadId: string, serverProfile: T | undefined, turn?: ProfileTurn): T | { aboutMe: string; person?: string } | undefined {
      if (!team) {
        if (turn !== undefined && deps.selfHosted) {
          const person = profilePersonFor(threadId, turn);
          if (person === "server") return serverProfile;
          if (person === null) return { aboutMe: "" };
          const name = deps.selfHosted.name(person);
          return { aboutMe: people.read(person), ...(name ? { person: name } : {}) };
        }
        const member = selfHostedThreadPerson(threadId);
        if (!member) return serverProfile;
        const own = deps.selfHosted!.name(member);
        return { aboutMe: people.read(member), ...(own ? { person: own } : {}) };
      }
      const person = ownPerson(audienceOf(threadId));
      if (!person) return undefined;
      const name = personName(person);
      return { aboutMe: people.read(person), ...(name ? { person: name } : {}) };
    },
    /** What a person is called in a bot's words and on their lines: the name they chose, else their address. */
    personName,
    memberProfile,
    /** Settings → Profile on a team: the signed-in person's own profile and nobody else's. The address is the claim's. */
    saveMemberProfile(session: MemberSession, patch: MemberProfilePatch): MemberProfile {
      const person = met(session) ?? personKey(session);
      const { aboutMe, name, avatarUrl } = patch;
      if (name !== undefined || avatarUrl !== undefined) people.saveProfile(person, { ...(name !== undefined ? { name } : {}), ...(avatarUrl !== undefined ? { avatarUrl } : {}) });
      if (aboutMe !== undefined) people.write(person, aboutMe);
      return memberProfile(session);
    },
    /** The name and picture from the person's own computer fill what their team profile lacks: each field once, never
     * over what they set here, and never again after they clear it here. */
    seedMemberProfile(session: MemberSession, offer: { name?: string; avatarUrl?: string }): { profile: MemberProfile; filled: SeedField[] } {
      const person = met(session) ?? personKey(session);
      const own = people.profile(person);
      const seeded = own.seeded ?? [];
      const fill: PersonProfilePatch = {};
      const filled: SeedField[] = [];
      for (const field of ["name", "avatarUrl"] as const) {
        const offered = offer[field]?.trim();
        if (!offered || own[field] || seeded.includes(field)) continue;
        fill[field] = offered;
        filled.push(field);
      }
      if (filled.length) people.saveProfile(person, { ...fill, seeded: [...seeded, ...filled] });
      return { profile: memberProfile(session), filled };
    },
    /** The fields this person's own computer already filled once. */
    seededFields(session: MemberSession): SeedField[] {
      return people.profile(met(session) ?? personKey(session)).seeded ?? [];
    },
    met,
    /** At start: the server's profile goes to the person it names when they are already known here. */
    adoptServerProfile(knownEmails: readonly string[]): boolean {
      const email = deps.serverProfile?.read()?.email?.trim().toLowerCase();
      return Boolean(email) && knownEmails.some((known) => known.trim().toLowerCase() === email) && adoptServerProfile(email!);
    },
    /** The person whose "About you" a layer's captured facts belong to; null for the team's and a room's. */
    aboutPerson(layerOrBotId: string): string | null {
      return team ? ownPerson(layerAudience(layerOrBotId)) : null;
    },
    /** A turn's captured facts are the member's own when the conversation is theirs. */
    ownTurn(threadId: string): boolean {
      return team !== null && ownPerson(audienceOf(threadId)) !== null;
    },
    people,
    baseBotId,
    /** How a session sees conversations on a team, a member's or an admin's: with each one's audience and the person's own
     * key, so another person's private chat is never theirs to see. Only the server itself (no address) sees everything. */
    audiencesFor(viewer: { kind: "all"; email?: string } | { kind: "member"; email?: string }): ThreadAudiences | undefined {
      if (!team || (viewer.kind === "all" && viewer.email === undefined)) return undefined;
      return { of: audienceOf, person: viewer.email ? personKey({ id: "", email: viewer.email }) : null, ...(deps.shares ? { readers: deps.shares.readers } : {}) };
    },
    /** Whose browser a conversation's turns use: on a team its audience's (the member's, the group chat's or the team's),
     * the bot's own elsewhere. */
    browserAudience(threadId: string): Audience {
      return team ? audienceOf(threadId) : "team";
    },
    /** A room preview requires an isolated browser. Off a team the bot reuses its browser across conversations. */
    roomBrowserAudience(groupId: string, threadId: string, sees: (id: string) => boolean): `room:${string}` | null {
      if (!team || !groupId || deps.store.groupByThread(threadId)?.id !== groupId || !sees(threadId)) return null;
      const audience = audienceOf(threadId);
      return audience === roomAudience(groupId) ? `room:${groupId}` : null;
    },
    /** Whose browser a person's live view of a bot shows: the conversation's when they name one they see, their own
     * when they name none, and null when they name one hidden from them. The bot's own off a team. */
    viewerBrowserAudience(input: { threadId: string | null; sees(threadId: string): boolean; person: string | null }): Audience | null {
      if (!team) return "team";
      if (input.threadId !== null) return input.sees(input.threadId) ? audienceOf(input.threadId) : null;
      return input.person ? memberAudience(input.person) : "team";
    },
    /** A session's team, for the app: the team's name and the person's role. */
    sessionInfo(session: { teamRole?: TeamRole }): TeamSessionInfo | null {
      return team && session.teamRole ? { id: team.id, name: team.name, role: session.teamRole } : null;
    },
    /** The person whose own conversation this is on a team; null for the team's, a room's, one shared with one person,
     * and anywhere off a team. */
    ownerOf(threadId: string): string | null {
      return team ? ownPerson(audienceOf(threadId)) : null;
    },
    /** The person a conversation is private to on a team (theirs alone, audience.ts); null for the team's, a room's and
     * anywhere off a team. Security invariant: a conversation shared with one person answers its share key, which no
     * session holds, so whatever follows this alone (a routine's home, an ask's person) reaches nobody rather than either
     * of its two readers. */
    privateTo(threadId: string): string | null {
      return team ? audienceMember(audienceOf(threadId)) : null;
    },
    memberAudience,
  };
}
