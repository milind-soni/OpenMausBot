import { createPublicKey } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { z } from "zod";
import { allowedScopes, type SignInAllowList } from "../account-signin.ts";
import type { SessionRecord } from "../sessions.ts";
import type { RouteHandler } from "./pass.ts";
import { createSpeechStream } from "./speech-stream.ts";
import { createSmtpEnrollment, speechAccount } from "./speech-smtp.ts";

const begin = z.object({
  session: z.string().min(1),
  device: z.string().regex(/^[\w-]{1,128}$/),
  publicKey: z.string().length(60),
}).strict();
const status = begin.omit({ publicKey: true }).extend({ registration: z.string().uuid() });
const finish = begin.extend({ match: z.string().regex(/^\d{6}$/), proof: z.string().regex(/^\d{8}$/) });
const beginOnly = begin.transform(mac => ({ ...mac, match: undefined, proof: undefined }));
type Options = {
  record: (id: string) => Pick<SessionRecord, "id" | "email" | "userId" | "membershipAuthority" | "installation" | "token" | "moveIn" | "teamRole" | "scopes" | "cookieOnly" | "owner" | "audience"> | null;
  personal?: boolean;
  teamId?: string;
  portalReady?: () => boolean;
  allow: () => SignInAllowList;
  origin: () => string | null;
};

export function smtpSpeech(options: Options, dir: string) {
  const url = process.env.OMB_SIGNIN_SMTP_URL?.trim();
  if (!url) return;
  return createSpeechRegistration({
    ...options, db: () => new DatabaseSync(join(dir, "speech-devices.sqlite")),
    smtp: { url, from: process.env.OMB_SIGNIN_SMTP_FROM },
  });
}

export function createSpeechRegistration(options: Options & {
  db: () => DatabaseSync;
  smtp: Parameters<typeof createSmtpEnrollment>[2];
}) {
  let enrollment: ReturnType<typeof createSmtpEnrollment> | undefined;
  const registry = () => enrollment ??= createSmtpEnrollment(options.db(), options.origin, options.smtp, options.teamId);
  function member(id: string) {
    const session = options.record(id);
    if (!session || session.id !== id || session.installation || !session.scopes.includes("client")) return;
    if (options.personal) {
      if (options.teamId !== undefined || options.portalReady || !session.cookieOnly || !session.scopes.includes("admin") ||
          session.audience === "guest" || session.token || session.moveIn || session.teamRole || session.membershipAuthority ||
          session.email || session.userId || !session.owner || !options.origin()) return;
      return { ...session, email: session.owner, personalOwner: true as const };
    }
    if (!session.email ||
        !speechAccount(session, options.origin(), options.teamId)) return;
    if (options.teamId !== undefined) {
      if (!options.teamId || options.portalReady || !session.teamRole || session.token || session.moveIn) return;
    } else if (options.portalReady) {
      if (!options.portalReady() || session.membershipAuthority !== "portal") return;
    } else if (session.membershipAuthority !== undefined || !allowedScopes(session.email, options.allow())?.includes("client")) return;
    return session;
  }
  function find(sessionId: string, device: string) {
    const session = member(sessionId);
    const account = session && speechAccount(session, options.origin(), options.teamId);
    if (account) return registry().find(account, device);
  }
  const stream = createSpeechStream(options.origin, find);
  const route: RouteHandler = async ctx => {
    const { method, path, auth, req, res, json, readBody } = ctx;
    const completing = path === "/api/speech/devices/finish";
    const checking = path === "/api/speech/devices/status";
    if (method !== "POST" || (!checking && !completing && path !== "/api/speech/devices/begin")) return stream.route(ctx);
    const deny = () => json(res, 403, { code: "speech_registration_denied" });
    const invalid = () => json(res, 400, { code: "speech_registration_invalid" });
    if (auth.kind !== "session" || !auth.scopes.includes("client")) return deny();
    const body = await readBody(req, 2048);
    const session = member(auth.session.id);
    if (!session || req.aborted || res.destroyed) return deny();
    if (checking) {
      const parsed = status.safeParse(body);
      if (!parsed.success) return invalid();
      const account = speechAccount(session, options.origin(), options.teamId);
      if (parsed.data.session !== session.id || !account) return deny();
      try {
        const saved = registry().find(account, parsed.data.device);
        return json(res, 200, { active: saved?.id === parsed.data.registration });
      } catch {
        return deny();
      }
    }
    const parsed = completing ? finish.safeParse(body) : beginOnly.safeParse(body);
    if (!parsed.success) return invalid();
    if (parsed.data.session !== session.id) return deny();
    const { device, publicKey } = parsed.data;
    let key;
    try {
      key = createPublicKey({ key: Buffer.from(publicKey, "base64"), type: "spki", format: "der" });
      if (key.asymmetricKeyType !== "ed25519" || key.export({ type: "spki", format: "der" }).toString("base64") !== publicKey) return invalid();
    } catch {
      return invalid();
    }
    try {
      const current = registry();
      if (parsed.data.proof !== undefined) {
        const registration = current.finish(session, { device, key }, parsed.data.match, parsed.data.proof);
        return registration ? json(res, 200, { registration }) : deny();
      }
      const challenge = await current.begin(session, { device, key });
      return json(res, 200, challenge);
    } catch {
      return deny();
    }
  };
  const portalEligible = (id: string) => Boolean(options.portalReady && member(id));
  const ownerEligible = (id: string) => Boolean(options.personal && member(id));
  return { route, find, admitSpeech: stream.admitSpeech, portalEligible, ownerEligible };
}
