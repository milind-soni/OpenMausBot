// On a Team Cloud a private conversation is shared only by the person it is private to: with the team, when it becomes
// the team's (audience `team`), or with one teammate. A conversation shared with one person has an audience of its own,
// `member:<share key>`, the key made from the conversation and held by no session: its memory layer, engine home and
// browser are its own, so neither person's private notes reach it, and nobody but its two readers (never an admin) sees
// it. Security invariant: a share is never undone into a narrower audience by anyone's request; only someone leaving the
// team dissolves one with one reader, into a private chat of the reader who stays.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { memberAudience, type Audience } from "../audience.ts";
import { keepUnreadableAside } from "../unreadable-aside.ts";

export const CONVERSATION_SHARES_FILE = "conversation-shares.json";
const MAX_SHARES = 50_000;

const person = z.string().regex(/^p_[\w-]{22}$/);
const shareSchema = z.object({ owner: person, with: z.union([z.literal("team"), person]), at: z.number(), before: z.object({ with: person, at: z.number() }).optional(),
  // Older readers reject the whole file for any other `from` value and ignore unknown fields.
  from: z.literal("slack").optional(), app: z.literal("msteams").optional(), telegram: z.literal(true).optional() });
const fileSchema = z.record(z.string().regex(/^[\w-]{1,128}$/), shareSchema);

export type ConversationShare = z.infer<typeof shareSchema>;

export function shareKey(threadId: string): string {
  return `p_${createHash("sha256").update(`conversation:${threadId}`).digest("base64url").slice(0, 22)}`;
}

/** What someone leaving does to a share with one reader: the conversation becomes `to`'s private chat. */
export interface DissolvedShare { threadId: string; to: string }

export function createConversationShares(deps: { dataDir: string; team: boolean }) {
  const file = join(deps.dataDir, CONVERSATION_SHARES_FILE);
  const unreadFile = `${file}.unreadable`;
  /** Every file kept aside because it could not be read, the first one first. */
  const keptAside = () => readdirSync(deps.dataDir).filter((name) => name.startsWith(basename(unreadFile))).sort().map((name) => join(deps.dataDir, name));
  /** What a shares file holds: undefined when there is none, null when it can't be read. */
  const read = (path: string): Record<string, ConversationShare> | null | undefined => {
    try {
      return fileSchema.safeParse(JSON.parse(readFileSync(path, "utf8"))).data ?? null;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
    }
  };
  const held = deps.team ? read(file) : undefined;
  let unread = held === null;
  let shares = held ?? {};
  if (unread) console.warn(`conversation shares: ${file} can't be read; nothing is shared, and nobody's leaving is finished until it can`);
  const keys = () => new Set(Object.entries(shares).filter(([, share]) => share.with !== "team").map(([threadId]) => shareKey(threadId)));
  let shareKeys = keys();
  const save = (next: typeof shares) => {
    const entries = Object.entries(next);
    if (entries.length > MAX_SHARES) next = Object.fromEntries(entries.slice(-MAX_SHARES));
    if (unread && !existsSync(unreadFile)) renameSync(file, unreadFile);
    else if (unread && existsSync(file) && !keepUnreadableAside(file)) throw new Error(`conversation shares: ${file} can't be read, and no copy of it could be kept`);
    writeFileAtomic(file, `${JSON.stringify(next)}\n`, { mode: 0o600 });
    unread = false;
    shares = next;
    shareKeys = keys();
  };
  // A copy kept aside can be read again (repaired, or by a version that knows more). Copies come back in any order, at
  // different starts, so of two shares of one conversation the later one holds.
  if (deps.team && !unread) for (const path of keptAside()) {
    const aside = read(path);
    if (aside) try {
      const both = { ...aside };
      for (const [threadId, share] of Object.entries(shares)) if (!both[threadId] || both[threadId].at <= share.at) both[threadId] = share;
      if (Object.keys(both).length > MAX_SHARES) throw new Error(`together with what was shared since, that is more than ${MAX_SHARES}`);
      save(both);
      rmSync(path);
    } catch (error) {
      console.warn(`conversation shares: ${path} was not taken back: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    get(threadId: string): ConversationShare | undefined {
      return deps.team ? shares[threadId] : undefined;
    },
    /** The audience sharing gave the conversation; null when it was never shared. */
    audienceOf(threadId: string): Audience | null {
      const share = deps.team ? shares[threadId] : undefined;
      if (!share) return null;
      return share.with === "team" ? "team" : memberAudience(shareKey(threadId));
    },
    fromChat(threadId: string): boolean {
      return deps.team && (shares[threadId]?.from === "slack" || shares[threadId]?.telegram === true);
    },
    /** Who reads a conversation shared with one person: its owner and that person. Null for any other conversation. */
    readers(threadId: string): readonly string[] | null {
      const share = deps.team ? shares[threadId] : undefined;
      return share && share.with !== "team" ? [share.owner, share.with] : null;
    },
    /** A share key names a conversation, never a person: no About you, no inbox, no own connections. */
    isShareKey(key: string): boolean {
      return shareKeys.has(key);
    },
    /** A task as one person is sent it: marked shared, and when shared with one person, who the other reader is. */
    forViewer<T extends { threadId: string }>(task: T, viewer: string, nameOf: (person: string) => string | undefined): T {
      const share = deps.team ? shares[task.threadId] : undefined;
      if (!share) return task;
      if (share.with === "team") return { ...task, shared: true };
      const byYou = share.owner === viewer;
      const other = byYou ? share.with : share.owner;
      return { ...task, shared: true, sharedWith: { name: nameOf(other) ?? "", ...(byYou ? { byYou: true } : {}) } };
    },
    /** Whether a notification about the conversation reaches this person: one from before it was shared with them was
     * its owner's alone, and stays so. */
    reaches(entry: { threadId?: string; at: number }, person: string | null): boolean {
      const share = deps.team && entry.threadId ? shares[entry.threadId] : undefined;
      if (!share || entry.at >= share.at || person === share.owner) return true;
      return Boolean(share.before && person === share.before.with && entry.at >= share.before.at);
    },
    share(threadId: string, owner: string, to: "team" | string, at = Date.now(), app?: "slack" | "msteams" | "telegram"): ConversationShare {
      const earlier = shares[threadId];
      const before = earlier && earlier.with !== "team" ? { with: earlier.with, at: earlier.at } : undefined;
      const share = shareSchema.parse({ owner, with: to, at, ...(before ? { before } : {}), ...(app === "telegram" ? { telegram: true } : app ? { from: "slack" } : {}), ...(app === "msteams" ? { app } : {}) });
      save({ ...shares, [threadId]: share });
      return share;
    },
    /** The shares that end when this person leaves, still in place: a conversation they shared with one person becomes
     * that person's, one shared with them becomes its owner's again. What was shared with the team stays the team's.
     * Security invariant: throws while some shares can't be read, since a conversation with an unknown share would be
     * deleted as the private chat of the person who leaves. */
    endingWith(key: string): DissolvedShare[] {
      const unreadable = [...(unread ? [file] : []), ...keptAside()];
      if (unreadable.length) throw new Error(`conversation shares: ${unreadable.join(", ")} can't be read`);
      return Object.entries(shares)
        .filter(([, share]) => share.with !== "team" && (share.owner === key || share.with === key))
        .map(([threadId, share]) => ({ threadId, to: share.owner === key ? share.with : share.owner }));
    },
    forget(threadIds: readonly string[]): void {
      const gone = new Set(threadIds);
      const kept = Object.entries(shares).filter(([threadId]) => !gone.has(threadId));
      if (kept.length < Object.keys(shares).length) save(Object.fromEntries(kept));
    },
  };
}

export type ConversationShares = ReturnType<typeof createConversationShares>;
