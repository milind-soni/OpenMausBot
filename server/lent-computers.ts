// What this server remembers about the computers lent to it, so the person and their bots can tell "lent but offline
// since Tuesday" from "never lent", across restarts: a name, its platform, what it lends, when it was last online and
// last used, the session that lent it, and whether its owner stopped lending. Never a folder path, a credential or
// anything a job carried.
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";

export const LENT_PLATFORMS = ["darwin", "win32", "linux"] as const;
export type LentPlatform = typeof LENT_PLATFORMS[number];

const recordSchema = z.object({
  id: z.string().uuid(), person: z.string().min(1).max(200), name: z.string().min(1).max(120), platform: z.enum(LENT_PLATFORMS).nullable(),
  folders: z.number().int().min(0).max(20), terminal: z.boolean(), screen: z.boolean(), internet: z.boolean().optional(), chrome: z.boolean().optional(),
  environments: z.array(z.string().uuid()).max(8).optional(),
  lastSeenAt: z.number(), lastUsedAt: z.number().nullable(), stoppedAt: z.number().nullable(),
  /** The paired session that lent it last: once that session ends, the computer can no longer lend here. */
  session: z.string().min(1).max(200).optional(),
}).strict();
const fileSchema = z.object({ version: z.literal(1), computers: z.array(recordSchema).max(200) });
export type LentComputer = z.infer<typeof recordSchema>;

const KEEP_MS = 90 * 24 * 60 * 60_000;
const SEEN_WRITE_MS = 60_000;
const PER_PERSON = 10;

/** "PC" on Windows, "Mac" on macOS, else "computer": the word a bot uses for the person's device. */
export function deviceWord(platform: LentPlatform | null | undefined): "PC" | "Mac" | "computer" {
  return platform === "win32" ? "PC" : platform === "darwin" ? "Mac" : "computer";
}

/** Their computer as they know it: "their PC (MILIND-PC)" on Windows, "their Mac (…)" only on a Mac, else "their own computer". */
export function theirComputer(lent: ReadonlyArray<{ name: string; platform: LentPlatform | null }>): { theirs: string; device: "PC" | "Mac" | "computer" } {
  const latest = lent[0];
  if (!latest) return { theirs: "their own computer", device: "computer" };
  const device = deviceWord(latest.platform);
  // eslint-disable-next-line no-control-regex
  const name = latest.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 80);
  return { theirs: `their ${device} (${name})`, device };
}

export class LentComputers {
  private readonly file: string;
  private readonly now: () => number;
  private computers: LentComputer[] = [];
  private written = new Map<string, number>();

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    try {
      if (existsSync(file)) this.computers = fileSchema.parse(JSON.parse(readFileSync(file, "utf8"))).computers;
    } catch {
      // A record that cannot be read only loses history; lending itself does not depend on it.
      console.warn("lending: the record of lent computers could not be read; starting a new one");
    }
  }

  /** Whether the record reached the disk: lending itself goes on without it, but a removal the person asked for must not. */
  private save(): boolean {
    const cutoff = this.now() - KEEP_MS;
    this.computers = this.computers.filter((computer) => computer.lastSeenAt >= cutoff);
    try { writeFileAtomic(this.file, `${JSON.stringify({ version: 1, computers: this.computers })}\n`, { mode: 0o600 }); return true; }
    catch (error) { console.warn(`lending: could not save the record of lent computers: ${error instanceof Error ? error.message : String(error)}`); return false; }
  }

  private find(person: string, id: string): LentComputer | undefined {
    return this.computers.find((computer) => computer.person === person && computer.id === id);
  }

  /**
   * A computer that registered, now lending these scopes. Matches by exact grant `id` first, then by overlapping
   * `environments` UUIDs when both sides provide them (so two distinct machines with the same hostname like "MacBook Pro"
   * never overwrite each other, and a renamed machine keeps its history), falling back to `name` only when either record
   * has no `environments` list.
   */
  connected(person: string, input: { id: string; name: string; platform?: LentPlatform; folders: number; terminal: boolean; screen: boolean; internet?: boolean; chrome?: boolean; environments?: string[]; session?: string }): void {
    const at = this.now();
    const inputEnvs = input.environments?.length ? new Set(input.environments) : null;
    const same = (computer: LentComputer): boolean => {
      if (computer.person !== person) return false;
      if (computer.id === input.id) return true;
      if (inputEnvs && computer.environments?.length) {
        return computer.environments.some((envId) => inputEnvs.has(envId));
      }
      return computer.name === input.name;
    };
    const previous = this.computers.find(same);
    const mergedEnvs = input.environments?.length
      ? [...new Set([...input.environments, ...(previous?.environments ?? [])])].slice(0, 8)
      : previous?.environments;
    const next: LentComputer = { id: input.id, person, name: input.name, platform: input.platform ?? previous?.platform ?? null, folders: input.folders,
      terminal: input.terminal, screen: input.screen, internet: input.internet === true, chrome: input.chrome === true,
      ...(mergedEnvs?.length ? { environments: mergedEnvs } : {}),
      lastSeenAt: at, lastUsedAt: previous?.lastUsedAt ?? null, stoppedAt: null, ...(input.session ? { session: input.session } : {}) };
    const others = this.computers.filter((computer) => !same(computer));
    const mine = [next, ...others.filter((computer) => computer.person === person)].slice(0, PER_PERSON);
    this.computers = [...mine, ...others.filter((computer) => computer.person !== person)];
    this.written.set(`${person}\n${input.id}`, at);
    this.save();
  }

  /** It polled: written at most once a minute, so "last online" is never more than a minute behind. */
  seen(person: string, id: string): void {
    const computer = this.find(person, id);
    if (!computer) return;
    const at = this.now();
    computer.lastSeenAt = at;
    const key = `${person}\n${id}`;
    if (at - (this.written.get(key) ?? 0) < SEEN_WRITE_MS) return;
    this.written.set(key, at);
    this.save();
  }

  used(person: string, id: string): void {
    const computer = this.find(person, id);
    if (!computer) return;
    computer.lastUsedAt = computer.lastSeenAt = this.now();
    this.save();
  }

  /** Its owner turned lending off on that computer: it is no longer lent, not merely offline. */
  stopped(person: string, id: string): void {
    const computer = this.find(person, id);
    if (!computer) return;
    computer.stoppedAt = computer.lastSeenAt = this.now();
    this.save();
  }

  /** Sessions that ended (removed in Devices, signed out, its copy of MausBot removed): what they lent can no longer lend
   * here, whether or not their desktop said goodbye first. A computer another live session of the same person still
   * serves (`survivor`) stays lent, now under that session. Whether any record changed. */
  stopEnded(ended: (session: string) => boolean, survivor: (person: string, id: string) => string | undefined = () => undefined): boolean {
    const at = this.now();
    let changed = false;
    for (const computer of this.computers) {
      if (computer.session === undefined || computer.stoppedAt !== null || !ended(computer.session)) continue;
      const other = survivor(computer.person, computer.id);
      if (other) computer.session = other;
      else computer.stoppedAt = computer.lastSeenAt = at;
      changed = true;
    }
    if (changed) this.save();
    return changed;
  }

  /** Its owner removed it: nothing about it is kept. "failed": it could not be saved, so it is kept and a retry works. */
  forget(person: string, id: string): "forgotten" | "unknown" | "failed" {
    const kept = this.computers;
    this.computers = kept.filter((computer) => computer.person !== person || computer.id !== id);
    if (this.computers.length === kept.length) return "unknown";
    if (!this.save()) { this.computers = kept; return "failed"; }
    this.written.delete(`${person}\n${id}`);
    return "forgotten";
  }

  /** Anyone's computer is still lent (online or away). */
  any(): boolean { return this.computers.some((computer) => computer.stoppedAt === null); }

  list(person: string | null): LentComputer[] {
    if (!person) return [];
    return this.computers.filter((computer) => computer.person === person).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }
}

/** What makes a lent computer lend its apps and screen: OpenMausBot on it lends them by itself once computer control works there. */
export const lendScreenSteps = (device: "PC" | "Mac" | "computer") => device === "Mac"
  ? "OpenMausBot on that Mac lends them by itself once macOS allows it Accessibility and Screen Recording: tell the person in one sentence to allow both for OpenMausBot in System Settings → Privacy & Security on that Mac, and to update OpenMausBot there if it is an older version."
  : `OpenMausBot on that ${device} lends them by itself once its computer control works: tell the person in one sentence to check computer control in OpenMausBot on that ${device}, and to update OpenMausBot there if it is an older version.`;

const dateText = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** Every computer the person lent, as this turn's prompt tells it: names are theirs and may hold anything, so controls go. */
export function lentComputersLine(known: ReadonlyArray<{ name: string; platform: LentPlatform | null; online?: boolean; lent?: boolean; lastSeenAt?: number; typing?: boolean }>): string {
  let typingOn: string | null = null;
  const statuses = known.flatMap((computer) => {
    if (computer.online === undefined) return [];
    // eslint-disable-next-line no-control-regex
    const name = computer.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 80);
    if (computer.online && computer.typing) typingOn = name;
    const state = computer.online ? (computer.typing ? "online, they are typing on it now" : "online") : computer.lent === false ? "no longer lent" : `offline since ${dateText(computer.lastSeenAt ?? 0)}`;
    return [`${name} (${deviceWord(computer.platform)}): ${state}`];
  });
  if (!statuses.length) return "";
  return ` Their computers right now: ${statuses.join("; ")}.` + (typingOn ? ` When they say "my computer" or "this computer", they mean ${typingOn}.` : "");
}

/**
 * What list_shared_computers adds for a bot when a computer it knows is not online: the computer by name and kind, since
 * when, and the one sentence to say. Nothing when every known computer is online.
 */
export function awayNotice(known: LentComputer[], online: ReadonlySet<string>, askTool: string | null = null): { offline?: Array<{ name: string; device: string; lastOnline: string; lent: boolean }>; say?: string } {
  const away = known.filter((computer) => !online.has(computer.id));
  if (!away.length) return {};
  const offline = away.slice(0, 3).map((computer) => ({ name: computer.name, device: deviceWord(computer.platform), lastOnline: dateText(computer.lastSeenAt), lent: computer.stoppedAt === null }));
  // The sentence to say is for a person whose every computer is away: with one online, the bot uses that one.
  if (known.some((computer) => online.has(computer.id))) return { offline };
  const latest = away[0]!;
  const device = deviceWord(latest.platform);
  const ask = askTool ? ` If the request needs it, call ${askTool}: it asks them with a one-tap Turn on, and you carry on once it's on. Don't explain the fix in chat.` : null;
  const say = latest.stoppedAt === null
    ? `Their ${device} ${latest.name} is shared with the Cloud but offline (last online ${dateText(latest.lastSeenAt)}): OpenMausBot on it is closed, or the ${device} is asleep or off.${ask ?? ` Ask them to open OpenMausBot on that ${device}; it reconnects by itself.`}`
    : `Their ${device} ${latest.name} no longer shares itself with the Cloud: OpenMausBot on it is paused, or signed out of MausBot Cloud.${ask ?? ` Ask them to choose Resume from OpenMausBot's icon in the ${device === "Mac" ? "menu bar" : "taskbar"} on that ${device}, or sign in there again.`}`;
  return { offline, say };
}
