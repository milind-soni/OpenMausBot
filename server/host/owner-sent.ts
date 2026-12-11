// Whose words count as the owner's for memory: capture, the dream, About me and the coming-back note.
import type { ResolvedSender } from "../../shared/wire.ts";
import { lendingPerson, OWN_SERVER_LENDER, type DeviceSession, type OwnServer } from "../person-key.ts";

export interface OwnerSentDeps {
  /** My Cloud's proven-owner check; null anywhere else. */
  cloudOwner: ((person: string) => boolean) | null;
  ownServer(): OwnServer;
  sessions(): readonly DeviceSession[];
}

/** The owner wrote it: a line naming nobody (this computer's own window), or on a server of one person's own one of their
 * live full-access devices (person-key.ts lendingPerson), such as their paired phone. On My Cloud only the proven owner,
 * since a line naming nobody there may be anyone's (cloud-owner-lines.ts). A guest, a chat-only pairing, a script token,
 * a team member, another address, a relayed person or a device no longer paired is never the owner. */
export function createOwnerSent(deps: OwnerSentDeps): (sender: ResolvedSender | undefined) => boolean {
  return (sender) => {
    const id = sender?.id;
    if (deps.cloudOwner) return id !== undefined && deps.cloudOwner(id);
    if (!sender) return true;
    return id !== undefined && lendingPerson(id, deps.ownServer(), deps.sessions) === OWN_SERVER_LENDER;
  };
}
