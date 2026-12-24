import type { RequestAuth } from "../request-auth.ts";

/** Only identities established by request authentication can bind consent. */
export function speechCaller(auth: RequestAuth) {
  const device = auth.kind === "session" ? auth.speechDevice : auth.companionDevice;
  if (device !== undefined && !/^[\w-]{1,128}$/.test(device)) return null;
  if (auth.kind === "session") {
    if (!auth.session.id) return null;
    return { binding: ["session", auth.session.id, device ?? null], paired: Boolean(device) };
  }
  if (!device || auth.trust === "service" || auth.desktopViewer || auth.desktopMain) return null;
  return { binding: ["companion", device], paired: true };
}
