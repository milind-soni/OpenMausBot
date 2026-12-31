// When a person leaves a Team Cloud (an admin removes them, or they leave), what was theirs alone goes with them: their
// own MausBot with its chats and notes, their private chats with every bot (messages, notifications, the files only
// those chats used, and the files they uploaded and never sent), the routines that live in those chats, their memory
// layers, their
// engine home (its transcripts), their "About you", their own connections and saved secrets, their own browsers, and every session and
// phone of theirs. Nothing of it is handed to an admin. A routine they wrote for a shared place keeps running as nobody's,
// and admin activity says so. Security invariant: it never becomes anyone else's work, since what they wrote would then
// act with that person's rights. One they wrote in a chat shared with one person is switched off before that chat becomes
// the other's alone, for the same reason. A webhook they made is switched off too, as they still know its address: an
// admin turns it on again, and admin activity names it.
// They come off every bot's sharing and "Looked after by" (what they looked after falls to the Admins), so joining again
// restores nothing, and one admin activity row says who left, in counts. The Admin tells this machine with a signed
// request (`POST /api/cloud/team/member-left`, cloud-signed.ts).
//
// Team files (team-files/, host/team-files.ts) are the team's: what they uploaded, or had a bot write there, stays.
//
// Each conversation keeps its starter (thread-starters.json, a hash): what other records still name it (a decision's
// row, a usage trace) stays someone else's, so no admin ever reads it there either.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { defaultBotPerson, type DefaultBotFields } from "../../shared/default-bot.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { AttachmentReferences } from "../attachment-references.ts";
import { memberAudience, type Audience } from "../audience.ts";
import { forgetDefaultBot } from "../default-bot.ts";
import { audienceHome } from "../engine-homes/layout.ts";
import { forgetBotMemoryJournal, journalFile } from "../memory-journal.ts";
import { deleteBotMemoryFiles } from "../message-db.ts";
import { personKey } from "../person-key.ts";
import { removeMemoryLayer, type MemoryLayerRecords } from "./delete-leftovers.ts";
import { memberUploads } from "./member-uploads.ts";

/** A file in attachments/, by its URL or by its path (as JSON escapes it) a sent document's tag carries. */
const ATTACHMENT = /attachments(?:\/|\\)+([A-Za-z0-9][\w.-]{0,200})/g;
const PERSON = /^p_[\w-]{22}$/;

export const memoryLayerRecords: MemoryLayerRecords = {
  journalFile,
  forget(layer) {
    deleteBotMemoryFiles(layer);
    forgetBotMemoryJournal(layer);
  },
};

export interface TeamMemberLeftDeps {
  forgetWorkflows?(personKey: string): void;
  dataDir: string;
  store: {
    readonly bots: ReadonlyArray<{ id: string; avatarUrl?: string | null; tasks?: ReadonlyArray<{ threadId: string }> } & DefaultBotFields>;
    messagesFor(threadId: string): readonly unknown[];
  };
  /** The conversations a person opened (thread-starters.json). */
  openedBy(person: string): string[];
  /** The person a conversation is private to (audience.ts), else null. */
  privateTo(threadId: string): string | null;
  /** Their conversations shared with one person become that person's own, before anything of theirs is deleted; throws when it
   * can't say which those are. */
  sharesLeft?(person: string): void;
  /** How many conversations are closed to everyone because nothing proves whose they are: some may be this person's. */
  closedConversations?(): number;
  prepareFolderRemoval(person: string): void;
  /** Ends every session and open pairing code of this address; how many sessions ended. */
  revokeSessions(email: string): number;
  busy(botId: string, threadId: string): boolean;
  stop(botId: string, threadId: string): Promise<void>;
  /** Stops every turn of a bot: its chats, its routine run and the room turn it is in. */
  stopBot(botId: string): Promise<void>;
  /** The app's own deletion of a bot's conversations (routes/tasks.ts), with everything it lets go of. */
  deleteTasks(botId: string, threadIds: string[]): { deleted: string[] } | null;
  /** The app's own deletion of a bot (its chats, notes and folder), MausBot included; false when it could not. */
  deleteBot(botId: string): Promise<boolean>;
  /** Which uploads no remaining message names: one pass over the transcripts for them all (attachment-references.ts). */
  references: Pick<AttachmentReferences, "removeUnreferenced">;
  /** Removes these stored uploads, by name (attachments.ts deleteAttachments). */
  deleteAttachments(names: readonly string[]): void;
  eraseBrowsers(audience: Audience): Promise<boolean>;
  /** Their own connections, keys and MCP sign-ins (team-connections.ts). */
  forgetConnections(person: string): void | Promise<void>;
  /** The secrets they typed into cards in their own chats (vault-store.ts). */
  forgetSecrets(person: string): void;
  /** Every routine: `home` is the person whose private chat it lives in (routine-home.ts), `writer` who last wrote it,
   * `files` the attachments/ names it carries. Throws while they can't be read. */
  routines(): ReadonlyArray<{ id: string; name: string; botId: string; home: string | null; writer: string | undefined; files: readonly string[] }>;
  deleteRoutine(id: string): void;
  /** Switches a routine off. */
  pauseRoutine?(id: string): void;
  /** Switches off the webhooks they made, nobody's from then on; the ones that were on. Throws until that is saved. */
  webhooksLeft?(person: string): ReadonlyArray<{ id: string; name: string; botId: string }>;
  /** The routine is nobody's from now on, and stops reporting into a chat of `left`, the person who left. */
  handRoutine(id: string, left: string): void;
  /** Takes the address off every bot's sharing and "Looked after by"; how many bots they looked after. */
  forgetOnBots(email: string): number;
  /** One row of the team's admin activity. */
  record(row: Omit<AdminActionRow, "at" | "actor">): void;
}

export type TeamMemberLeftResult = { chats: number; layers: number; sessions: number; files: number; browsers: boolean; bots: number; botsKept: number; routines: number; routinesHandedOver: number; botsHandedBack: number };

export function createTeamMemberLeft(deps: TeamMemberLeftDeps): (email: string) => Promise<TeamMemberLeftResult> {
  const workspaces = join(deps.dataDir, "workspaces");
  const attachments = join(deps.dataDir, "attachments");
  return async (email) => {
    const person = personKey({ id: "", email });
    if (!PERSON.test(person)) throw new Error("not a person key");
    deps.prepareFolderRemoval(person);
    const sessions = deps.revokeSessions(email);
    deps.forgetWorkflows?.(person);
    const address = email.trim().toLowerCase();
    const theirBots = () => deps.store.bots.filter((candidate) => candidate.defaultBot && defaultBotPerson(candidate) === address);
    const failed: unknown[] = [];
    // Webhooks and routines before they come off the bots, which switches off what is still theirs on a bot they had by name.
    try {
      for (const { id, name, botId } of deps.webhooksLeft?.(person) ?? []) {
        if (theirBots().some((bot) => bot.id === botId)) continue;
        deps.record({ category: "webhook", action: "webhook.update", target: { kind: "webhook", id, name }, changed: ["enabled"], before: { enabled: true }, after: { enabled: false } });
      }
    } catch (failure) {
      failed.push(failure);
    }
    // Before their chats go: which routine lives in one is read from those chats.
    let everyRoutine: ReturnType<TeamMemberLeftDeps["routines"]> = [];
    try {
      everyRoutine = deps.routines();
    } catch (failure) {
      failed.push(failure);
    }
    const ownRoutines = everyRoutine.filter((routine) => routine.home === person);
    const written = everyRoutine.filter((routine) => routine.home === null && routine.writer === person);
    const besideOthers = everyRoutine.filter((routine) => routine.home !== null && routine.home !== person && routine.writer === person);
    for (const routine of besideOthers) try {
      deps.pauseRoutine?.(routine.id);
    } catch (failure) {
      failed.push(failure);
    }
    for (const routine of written) try {
      deps.handRoutine(routine.id, person);
      deps.record({ category: "bot", action: "routine.handover", target: { kind: "routine", id: routine.id, name: routine.name }, after: { owner: null } });
    } catch (failure) {
      failed.push(failure);
    }
    let botsHandedBack = 0;
    try {
      botsHandedBack = deps.forgetOnBots(address);
      if (failed.length) throw failed[0];
      deps.sharesLeft?.(person);
    } catch (error) {
      // The request comes again, for as long as it takes: until then nothing of theirs acts for somebody who is gone.
      for (const routine of ownRoutines) try { deps.pauseRoutine?.(routine.id); } catch (failure) {
        console.error(`routine ${routine.id} of somebody who left could not be paused: ${failure instanceof Error ? failure.message : String(failure)}`);
      }
      throw error;
    }
    for (const routine of ownRoutines) deps.deleteRoutine(routine.id);
    const mine = new Set(deps.openedBy(person).filter((threadId) => deps.privateTo(threadId) === person));
    let chats = 0;
    const files = new Set<string>([...memberUploads(deps.dataDir, person), ...ownRoutines.flatMap((routine) => routine.files)]);
    const noteFiles = (threadId: string) => {
      for (const match of JSON.stringify(deps.store.messagesFor(threadId)).matchAll(ATTACHMENT)) files.add(match[1]!);
    };
    let bots = 0;
    let botsKept = 0;
    for (const bot of theirBots()) {
      const threads = (bot.tasks ?? []).map((task) => task.threadId);
      threads.forEach(noteFiles);
      await deps.stopBot(bot.id).catch(() => {});
      if (!(await deps.deleteBot(bot.id).catch(() => false))) {
        botsKept++;
        continue;
      }
      bots++;
      chats += threads.length;
    }
    forgetDefaultBot(deps.dataDir, address);
    for (const bot of deps.store.bots) {
      const threads = (bot.tasks ?? []).map((task) => task.threadId).filter((threadId) => mine.has(threadId));
      if (!threads.length) continue;
      for (const threadId of threads) {
        if (deps.busy(bot.id, threadId)) await deps.stop(bot.id, threadId).catch(() => {});
        noteFiles(threadId);
      }
      chats += deps.deleteTasks(bot.id, threads)?.deleted.length ?? 0;
    }
    // A file only their chats or private routines used, or that they never sent, goes too; one a bot's picture, another
    // conversation or a routine that stays uses stays.
    // Asked again for each batch just before it goes, since the pass over the transcripts gives the event loop back.
    const removable = (names: Iterable<string>) => {
      const routineFiles = new Set(deps.routines().flatMap((routine) => routine.files));
      return [...names].filter((name) => !name.includes("..") && existsSync(join(attachments, name)) && !routineFiles.has(name) && !deps.store.bots.some((bot) => bot.avatarUrl === `/api/attachments/${name}`));
    };
    const removed = await deps.references.removeUnreferenced(removable(files), (names) => {
      const going = removable(names);
      deps.deleteAttachments(going.map((name) => basename(name)));
      return going.length;
    }).catch((error: unknown) => {
      console.warn(`[team] a leaving member's files stayed: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    });
    let layers = 0;
    let entries: string[] = [];
    try { entries = readdirSync(workspaces); } catch {}
    for (const layer of entries.filter((entry) => entry.endsWith(`--member-${person}`))) {
      removeMemoryLayer(deps.dataDir, layer, memoryLayerRecords);
      layers++;
    }
    rmSync(join(deps.dataDir, "people", person), { recursive: true, force: true });
    rmSync(audienceHome(deps.dataDir, memberAudience(person)), { recursive: true, force: true });
    await Promise.resolve(deps.forgetConnections(person)).catch((error: unknown) => { console.warn(`[team] a leaving member's connections were not all removed: ${error instanceof Error ? error.message : String(error)}`); });
    try { deps.forgetSecrets(person); } catch (error) { console.warn(`[team] a leaving member's saved secrets were not removed: ${error instanceof Error ? error.message : String(error)}`); }
    const browsers = await deps.eraseBrowsers(memberAudience(person)).catch(() => false);
    const closed = deps.closedConversations?.() ?? 0;
    // Counts of shared things only: nothing here says what was theirs alone.
    deps.record({ category: "people", action: "member.left", target: { kind: "person", name: address }, after: { botsHandedBack, routinesHandedOver: written.length, ...(closed ? { closedConversations: closed } : {}) } });
    return { chats, layers, sessions, files: removed, browsers, bots, botsKept, routines: ownRoutines.length, routinesHandedOver: written.length, botsHandedBack };
  };
}
