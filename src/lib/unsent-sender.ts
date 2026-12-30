import { retryRequest } from "@/state/api";
import { showUnsentSendsOf } from "./drafts";
import { readSharedSessionState } from "./shared-session";

/** Asks who is signed in, and where, until the server says, and shows that person's unsent messages. */
export function followUnsentSender(): () => void {
  let wanted = true;
  const show = (server?: string, person?: string) => showUnsentSendsOf(JSON.stringify([server ?? null, person ?? null]));
  // A paired desktop reaches its host through the companion, which has no session route.
  if (window.ogb?.remoteClient?.active === true) show();
  else retryRequest(() => wanted, async () => {
    const session = await readSharedSessionState();
    if (session.kind === "unreachable") throw new Error(session.error);
    if (!wanted || session.kind === "unauthenticated") return;
    if (session.kind === "loopback") show(session.environmentId);
    else if (session.person) show(session.environmentId, session.person);
  });
  return () => { wanted = false; };
}
