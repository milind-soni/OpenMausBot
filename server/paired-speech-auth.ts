import type { IncomingMessage } from "node:http";
import { isNativeConsentRoute, isSpeechRegistration } from "../companion/src/routes.ts";
import { headerValue, secureTokenMatch } from "./request-credentials.ts";
import type { SessionRecord } from "./sessions.ts";

function verifiedRelay(req: IncomingMessage, proof?: string) {
  return req.headers.host === "companion-relay.invalid" &&
    secureTokenMatch(headerValue(req.headers["x-openmausbot-companion-auth"]), proof ?? "");
}

export function pairedSpeechHost(req: IncomingMessage, proof?: string) {
  const host = headerValue(req.headers["x-openmausbot-speech-host"]);
  if (host && /^desktop:[0-9a-f]{32}$/.test(host) && verifiedRelay(req, proof)) return host;
}

export function pairedSpeechCredentials(
  req: IncomingMessage, method: string, path: string, via: string, session: SessionRecord, proof?: string,
): { speechDevice?: string; speechHost?: string } | null {
  if (headerValue(req.headers.host) !== "companion-relay.invalid") return {};
  const registration = isSpeechRegistration(method, path);
  if (!registration && !isNativeConsentRoute(method, path)) return {};
  const speechDevice = headerValue(req.headers["x-openmausbot-companion-device"]);
  if (via !== "bearer" || !speechDevice || !/^[\w-]{1,128}$/.test(speechDevice)) return null;
  if (!registration) return verifiedRelay(req, proof) ? { speechDevice } : null;
  const speechHost = pairedSpeechHost(req, proof);
  return speechHost && session.email && !session.installation ? { speechDevice, speechHost } : null;
}
