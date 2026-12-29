import type { KeyObject } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SessionRecord } from "../sessions.ts";
import { createSmtpSender } from "../sign-in-mail.ts";
import { createSpeechEnrollment } from "./speech-enrollment.ts";

type Authenticated = Pick<SessionRecord, "id" | "email" | "userId" | "membershipAuthority"> & { personalOwner?: true };
type Mac = { device: string; key: KeyObject };

export function speechAccount({ email, userId, membershipAuthority, personalOwner }: Authenticated, server: string | null, teamId?: string) {
  if (!email || !server) return;
  if (personalOwner) return JSON.stringify(["personal", server, email]);
  if (teamId) return membershipAuthority === "team" ? JSON.stringify(["team", teamId, server, email]) : undefined;
  if (membershipAuthority === "portal" && /^portal:[A-Za-z0-9_-]{43}$/.test(userId ?? "")) {
    return JSON.stringify(["portal", server, email]);
  }
  if (membershipAuthority === undefined && userId === `email:${email}`) return JSON.stringify(["email", server, email]);
}

export function createSmtpEnrollment(db: DatabaseSync, origin: () => string | null, options: Parameters<typeof createSmtpSender>[0], teamId?: string) {
  const smtp = createSmtpSender(options);
  const enrollment = createSpeechEnrollment(db, async ({ to, server, match, proof }) => {
    await smtp.sendMail({
      from: smtp.from(), to, subject: "Approve a new Mac for MausBot",
      text: `Only continue if you asked to trust a new Mac for voice on ${server}.\n\n`
        + `Check that your Mac shows that server and the number ${match}. If either differs, stop.\n\n`
        + `Enter ${proof} only on that Mac within ten minutes. Never share this code.\n`
        + "If you did not request this, ignore this email.",
    });
  });
  function bind(session: Authenticated, { device, key }: Mac) {
    const server = origin();
    const account = speechAccount(session, server, teamId);
    const { id, email } = session;
    if (!server || !email || !account) throw new Error("Verified email session required");
    return { account, session: id, verifiedEmail: email, server, device, key };
  }
  return {
    async begin(session: Authenticated, mac: Mac) {
      return enrollment.begin(bind(session, mac));
    },
    finish(session: Authenticated, mac: Mac, match: string, proof: string) {
      return enrollment.finish(bind(session, mac), match, proof);
    },
    find: enrollment.find,
    revoke: enrollment.revoke,
  };
}
