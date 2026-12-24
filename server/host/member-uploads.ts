// Who uploaded a file to attachments/: the file's uploader alone may discard it before it is sent, and on a Team Cloud a
// member's uploads are kept in people/<person>/uploads.json, so the ones nothing uses go when they leave.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Message } from "../store.ts";

const UPLOADS = "uploads.json";
const MAX_UPLOADS = 5_000;
const MAX_RECENT = 1_000;
const SENDERS = "upload-senders.json";
const MAX_SENDERS = 20_000;
/** An uploader whose messages name nobody: the server's own person, at its computer. */
const UNNAMED = "";

const uploadsFile = (dataDir: string, person: string) => join(dataDir, "people", person, UPLOADS);

export function memberUploads(dataDir: string, person: string): string[] {
  try {
    const names: unknown = JSON.parse(readFileSync(uploadsFile(dataDir, person), "utf8"));
    return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
  } catch {
    return [];
  }
}

/** `member`: the uploader's person key when they are a Team Cloud member, so their uploads are remembered past a restart. */
export function createUploadOwners(dataDir: string) {
  const recent = new Map<string, { uploader: string; pointOwner?: string }>();
  return {
    note(uploader: string, name: string, member?: string, pointOwner?: string): void {
      recent.delete(name);
      recent.set(name, { uploader, pointOwner });
      if (recent.size > MAX_RECENT) recent.delete(recent.keys().next().value!);
      if (!member) return;
      const names = memberUploads(dataDir, member).filter((known) => known !== name);
      mkdirSync(join(dataDir, "people", member), { recursive: true, mode: 0o700 });
      writeFileAtomic(uploadsFile(dataDir, member), JSON.stringify([...names, name].slice(-MAX_UPLOADS)), { mode: 0o600 });
    },
    ownsPoint(owner: string | undefined, name: string): boolean {
      return !!owner && recent.get(name)?.pointOwner === owner;
    },
    owns(uploader: string, name: string, member?: string): boolean {
      return recent.get(name)?.uploader === uploader || Boolean(member && memberUploads(dataDir, member).includes(name));
    },
  };
}

/** Who uploaded each file in `storeDir`, as the `sender.id` their messages carry. An `<attached-file>` tag is text anyone
 * can type, so it hands a file to a connected app only from the person who uploaded it (server/connector-files.ts). Kept
 * on disk, so that holds after a restart. A record is about one file: it keeps that file's time, so another file that
 * later takes the name is nobody's until its own uploader is noted. A file with no record is nobody's. */
export function createUploadSenders(dataDir: string, storeDir: string) {
  const file = join(dataDir, SENDERS);
  const savedAt = (name: string) => {
    try { return statSync(join(storeDir, name)).mtimeMs; } catch { return undefined; }
  };
  let known: Map<string, [who: string, at: number]> | undefined;
  const load = () => {
    if (known) return known;
    known = new Map();
    try {
      const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (saved && typeof saved === "object") {
        for (const [name, entry] of Object.entries(saved)) {
          if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number") known.set(name, [entry[0], entry[1]]);
        }
      }
    } catch { /* none yet */ }
    return known;
  };
  return {
    /** The first uploader of a file keeps it. `sender` is absent when this uploader's messages name nobody. Never throws:
     * the upload itself has succeeded, and only sending it on by its tag depends on this. */
    note(name: string, sender: string | undefined): void {
      const all = load(), at = savedAt(name);
      if (at === undefined || all.get(name)?.[1] === at) return;
      const next = new Map(all);
      next.delete(name);
      next.set(name, [sender ?? UNNAMED, at]);
      if (next.size > MAX_SENDERS) next.delete(next.keys().next().value!);
      try {
        writeFileAtomic(file, JSON.stringify(Object.fromEntries(next)), { mode: 0o600 });
        known = next;
      } catch (error) {
        console.warn(`could not record who uploaded ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    sent(name: string, message: Pick<Message, "sender">): boolean {
      const entry = load().get(name);
      if (!entry || entry[1] !== savedAt(name)) return false;
      return message.sender ? message.sender.id === entry[0] : entry[0] === UNNAMED;
    },
  };
}

/** The thread routes' `uploads` (server/routes/threads.ts): a session's uploader is its person, a paired phone's is that
 * phone, anything else "local"; on a Team Cloud (`team`) a member's are remembered past a restart. */
export function uploadsFor(owners: ReturnType<typeof createUploadOwners>, team: boolean, noted?: (auth: RequestAuth, name: string) => void) {
  const uploaderOf = (auth: RequestAuth) => auth.kind === "session" ? personKey(auth.session)
    : auth.companionDevice ? `companion:${auth.companionDevice}` : "local";
  const pointOwnerOf = (auth: RequestAuth) => {
    if (auth.kind === "session") return auth.session.id ? personKey({ id: auth.session.id }) : undefined;
    return auth.companionDevice ? uploaderOf(auth) : undefined;
  };
  const teamMemberOf = (auth: RequestAuth) => team && auth.kind === "session" && auth.session.membershipAuthority === "team" ? personKey(auth.session) : undefined;
  return {
    note: (auth: RequestAuth, name: string) => { owners.note(uploaderOf(auth), name, teamMemberOf(auth), pointOwnerOf(auth)); noted?.(auth, name); },
    owns: (auth: RequestAuth, name: string) => owners.owns(uploaderOf(auth), name, teamMemberOf(auth)),
    ownsPoint: (auth: RequestAuth, name: string) => owners.ownsPoint(pointOwnerOf(auth), name),
  };
}
