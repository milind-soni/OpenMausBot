// A bot's question to the person, read the same way wherever it was asked.
import type { Assignment } from "./types.ts";

/** At Full access a teammate's question is its requester's to answer, in work the person or their routine
 * started. Security: work an outside event started (a webhook, a relay, a guest) still asks the person, since its brief
 * is not the person's authority. */
export const requesterDecides = (a: Pick<Assignment, "level" | "requester" | "origin">): boolean =>
  a.level === "full" && a.requester.kind === "bot_turn" && a.origin.kind !== "outside";

// What only the person can do, however a bot words it: sign in (or pass a sign-in code), pay, hand over a secret or an
// account of their own, or say which of their accounts, mailboxes or logins to use. English and German stems; anything
// else a bot can decide.
const PERSON_ONLY = new RegExp([
  "sign(?:ed|ing)?[- ]?(?:in|on)", "log(?:ged|ging)?[- ]?in", "login", "2fa", "two[- ]factor", "one[- ]time (?:code|password)", "otp\\b",
  "verification code", "security code", "captcha", "passkey", "password", "passcode", "secret", "api[- ]?key", "access token",
  "credential", "pay\\b", "pays\\b", "paying", "payment", "purchas", "buy\\b", "buying", "credit card", "card details",
  "(?:your|their) (?:own )?accounts?\\b", "connect your", "anmeld", "einlogg", "passwort", "kennwort", "zugangsdaten", "schlüssel",
  "bezahl", "zahlung", "kaufen", "kreditkarte", "(?:ihr|dein)(?:em|en|e)? konto",
  "which (?:of (?:your|their|his|her) )?(?:(?!of |the )[\\w-]+ ){0,3}[\\w-]*(?:accounts?|mailbox(?:es)?|inbox(?:es)?|logins?)\\b",
  "welche[snm]? (?:(?!des |der |dem |von )[\\w-]+ ){0,3}[\\w-]*(?:konto|konten|postf|login|zugang|anmeldung)",
].map((stem) => `\\b${stem}`).join("|"), "iu");

/** Whether a question asks for something no bot can give: a sign-in, a payment, a secret or the person's own account. */
export function personOnly(question: string): boolean {
  return PERSON_ONLY.test(question);
}

// What only the person may authorize below Full access, however a bot words it: publishing what they keep to themselves,
// or reaching someone outside the app with a send, a post or a call. English and German stems; the wording, the format
// and the scope of work a bot settles for itself are not here.
const OUTWARD_ONLY = new RegExp([
  "publish\\w*", "publicat\\w*", "publicly", "make (?:it|this|that|them|these|those|the \\w+) public", "go(?:ing)? public",
  "public (?:web\\w*|site|page|link|post|repo\\w*|url|internet)", "veröffentlich\\w*", "öffentlich\\w* (?:web\\w*|seite|link|post|repo\\w*)",
  "(?:may|can|could|should|shall|do you want me to|is it (?:ok|okay|alright|fine) to|darf ich|soll ich|kann ich)\\b[^.?!]{0,80}?"
    + "\\b(?:send|sends|sending|reply|replies|respond|forward|post|tweet|retweet|broadcast|invite|share|email|e-?mail|mail|message|dm|sms|whatsapp|telegram|slack|notify|announce|call|dial|upload|submit|deliver|dispatch"
    + "|senden|schicken|mailen|posten|teilen|anrufen|weiterleiten|benachrichtigen)\\b",
].map((stem) => `\\b${stem}`).join("|"), "iu");

/** Whether a question asks to authorize what a bot may not authorize below Full access: an outward send, or making
 * private material public. Security: a requester bot is not the person's authority for either. */
export function outwardOnly(question: string): boolean {
  return OUTWARD_ONLY.test(question);
}

/** A NEEDS INPUT question split from the default its asker named after it (`Default: …`), when it named one. */
export function withDefault(question: string): { question: string; default?: string } {
  const named = /^([\s\S]*?)\s*\bDefault:\s*(\S[^\r\n]*)/i.exec(question);
  const asked = named?.[1]?.trim();
  return named && asked ? { question: asked, default: named[2]!.trim() } : { question };
}
