// Who uploaded a file to attachments/: the file's uploader alone may discard it before it is sent, and on a Team Cloud a
// member's uploads are kept in people/<person>/uploads.json, so the ones nothing uses go when they leave.
import { mkdirSync, readFileSync } from "node:fs";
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
  const recent = new Map<string, string>();
  return {
    note(uploader: string, name: string, member?: string): void {
      recent.delete(name);
      recent.set(name, uploader);
      if (recent.size > MAX_RECENT) recent.delete(recent.keys().next().value!);
      if (!member) return;
      const names = memberUploads(dataDir, member).filter((known) => known !== name);
      mkdirSync(join(dataDir, "people", member), { recursive: true, mode: 0o700 });
      writeFileAtomic(uploadsFile(dataDir, member), JSON.stringify([...names, name].slice(-MAX_UPLOADS)), { mode: 0o600 });
    },
    owns(uploader: string, name: string, member?: string): boolean {
      return recent.get(name) === uploader || Boolean(member && memberUploads(dataDir, member).includes(name));
    },
  };
}

/** Who uploaded each stored file, as the `sender.id` their messages carry. An `<attached-file>` tag is text anyone can
 * type, so it hands a file to a connected app only from the person who uploaded it (server/connector-files.ts). Kept on
 * disk, so that holds after a restart. A file with no record is nobody's. */
export function createUploadSenders(dataDir: string) {
  const file = join(dataDir, SENDERS);
  let known: Map<string, string> | undefined;
  const load = () => {
    if (known) return known;
    known = new Map();
    try {
      const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (saved && typeof saved === "object") for (const [name, who] of Object.entries(saved)) if (typeof who === "string") known.set(name, who);
    } catch { /* none yet */ }
    return known;
  };
  return {
    /** The first uploader of a name keeps it. `sender` is absent when this uploader's messages name nobody. */
    note(name: string, sender: string | undefined): void {
      const all = load();
      if (all.has(name)) return;
      all.set(name, sender ?? UNNAMED);
      if (all.size > MAX_SENDERS) all.delete(all.keys().next().value!);
      writeFileAtomic(file, JSON.stringify(Object.fromEntries(all)), { mode: 0o600 });
    },
    sent(name: string, message: Pick<Message, "sender">): boolean {
      const who = load().get(name);
      return who !== undefined && (message.sender ? message.sender.id === who : who === UNNAMED);
    },
  };
}

/** The thread routes' `uploads` (server/routes/threads.ts): a session's uploader is its person, a paired phone's is that
 * phone, anything else "local"; on a Team Cloud (`team`) a member's are remembered past a restart. */
export function uploadsFor(owners: ReturnType<typeof createUploadOwners>, team: boolean, noted?: (auth: RequestAuth, name: string) => void) {
  const uploaderOf = (auth: RequestAuth) => auth.kind === "session" ? personKey(auth.session)
    : auth.companionDevice ? `companion:${auth.companionDevice}` : "local";
  const teamMemberOf = (auth: RequestAuth) => team && auth.kind === "session" && auth.session.membershipAuthority === "team" ? personKey(auth.session) : undefined;
  return {
    note: (auth: RequestAuth, name: string) => { owners.note(uploaderOf(auth), name, teamMemberOf(auth)); noted?.(auth, name); },
    owns: (auth: RequestAuth, name: string) => owners.owns(uploaderOf(auth), name, teamMemberOf(auth)),
  };
}
