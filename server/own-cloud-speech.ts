// Who may speak through their Mac with no emailed approval: the owner of a personal My Cloud, in their own full session.
import type { IncomingMessage } from "node:http";
import { provesSameOrigin, type RequestAuth } from "./request-auth.ts";
import type { SessionRecord } from "./sessions.ts";

export interface OwnCloudSpeech {
  /** This session needs no approved Mac here: what GET /api/auth/session tells the Mac app. */
  owns(auth: RequestAuth): boolean;
  /** For one spoken line: a check that stays true only while the session does, or undefined where the usual approval rules. */
  admit(auth: RequestAuth, req: IncomingMessage): (() => boolean) | undefined;
}

/** Security: decided only from how this server was started and from its own record of the session, read again at every
 * check, so signing out or removing the device ends it at once. A guest, a teammate, a script's token, a short sign-in,
 * a copy of MausBot, a move-in and a paired phone all keep the usual approval. So does a session whose token was handed
 * over (`bearer`), whichever header sends it; one opened before that mark existed is told apart by the header alone. */
export function createOwnCloudSpeech({ personalCloud, hostedWorkspace, desktopManaged, record }: {
  personalCloud: boolean;
  hostedWorkspace: boolean;
  desktopManaged: boolean;
  record(sessionId: string): SessionRecord | null;
}): OwnCloudSpeech {
  const ownPlace = personalCloud && !hostedWorkspace && !desktopManaged;
  const ownersSession = (id: string): boolean => {
    const session = ownPlace ? record(id) : null;
    return session !== null && session.scopes.includes("admin") && session.scopes.includes("client") &&
      session.audience !== "guest" && !session.bearer && !session.token && !session.fixedTerm && !session.installation && !session.moveIn &&
      !session.teamRole && !session.membershipAuthority && !session.email && !session.userId;
  };
  const owns = (auth: RequestAuth) => auth.kind === "session" && auth.via === "cookie" && !auth.installation &&
    auth.speechDevice === undefined && ownersSession(auth.session.id);
  return {
    owns,
    admit(auth, req) {
      if (auth.kind !== "session" || !owns(auth) || !provesSameOrigin(req)) return undefined;
      const { id } = auth.session;
      return () => ownersSession(id);
    },
  };
}
