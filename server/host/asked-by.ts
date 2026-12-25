// The one person on a Team Cloud a bot's background work is done for, by email, so the usage ledger books it to them.
// Undefined wherever it could be anyone else, and off a team.
import { audienceMember, layerAudience } from "../audience.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";

export function createAskedBy(deps: {
  people(): ReadonlyArray<{ email: string }> | null;
  privateTo(threadId: string): string | null;
}) {
  const emailOf = (person: string | null | undefined): string | undefined =>
    person ? deps.people()?.find((one) => personKey({ id: "", email: one.email }) === person)?.email : undefined;
  return {
    emailOf,
    /** Whoever's request this is. */
    request: (auth: RequestAuth): string | undefined => (deps.people() && auth.kind === "session" ? auth.session?.email : undefined),
    /** Whose conversation this is, when only they have it. */
    conversation: (threadId: string): string | undefined => emailOf(deps.privateTo(threadId)),
    /** Whose own notes a memory folder holds, or whose words alone are read into notes several people share. */
    memory: (layer: string, asker?: string): string | undefined => (deps.people() ? emailOf(audienceMember(layerAudience(layer)) ?? asker) : undefined),
  };
}
