// Whose words count as the owner's for memory: capture, the dream, About me and the coming-back note.
import type { ResolvedSender } from "../../shared/wire.ts";
import { lendingPerson, OWN_SERVER_LENDER, type DeviceSession, type OwnServer } from "../person-key.ts";

export interface OwnerSentDeps {
  /** My Cloud's proven-owner check; null anywhere else. */
  cloudOwner: ((person: string) => boolean) | null;
  ownServer(): OwnServer;
  sessions(): readonly DeviceSession[];
}

/** Security: only the owner's own words: no sender or their live full-access device off Cloud, the proven owner on My Cloud; never anyone else. */
export function createOwnerSent(deps: OwnerSentDeps): (sender: ResolvedSender | undefined) => boolean {
  return (sender) => {
    const id = sender?.id;
    if (deps.cloudOwner) return id !== undefined && deps.cloudOwner(id);
    if (!sender) return true;
    return id !== undefined && lendingPerson(id, deps.ownServer(), deps.sessions) === OWN_SERVER_LENDER;
  };
}
