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
  "wire (?:the |some |any |our |your |his |her |their )?(?:money|funds|payment|cash)",
  "(?:transfer|send|remit)(?:s|ing)? (?:the |some |any |our |your |his |her |their )?(?:money|funds|payment|cash)",
  "(?:wire|bank) transfer", "überweis",
  "(?:your|their) (?:own )?accounts?\\b", "connect your", "anmeld", "einlogg", "passwort", "kennwort", "zugangsdaten", "schlüssel",
  "bezahl", "zahlung", "kaufen", "kreditkarte", "(?:ihr|dein)(?:em|en|e)? konto",
  "which (?:of (?:your|their|his|her) )?(?:(?!of |the )[\\w-]+ ){0,3}[\\w-]*(?:accounts?|mailbox(?:es)?|inbox(?:es)?|logins?)\\b",
  "welche[snm]? (?:(?!des |der |dem |von )[\\w-]+ ){0,3}[\\w-]*(?:konto|konten|postf|login|zugang|anmeldung)",
].map((stem) => `\\b${stem}`).join("|"), "iu");

/** Whether a question asks for something no bot can give: a sign-in, a payment, a secret or the person's own account. */
export function personOnly(question: string): boolean {
  return PERSON_ONLY.test(question);
}

const MAKING_PUBLIC = [
  "publish\\w*", "publicat\\w*", "publicly", "make (?:it|this|that|them|these|those|the \\w+) public", "go(?:ing)? public",
  "public (?:web\\w*|site|page|link|post|repo\\w*|url|internet)", "veröffentlich\\w*", "öffentlich\\w* (?:web\\w*|seite|link|post|repo\\w*)",
];
const PHONE_CALL = "(?<!\\b(?:api|tool|function|method|rpc|http|rest|graphql|system|subroutine|procedure|callback|on|roll|so)[- ])call(?:s|ing)?(?!\\s+(?:the\\s+|an?\\s+|this\\s+|that\\s+|our\\s+|your\\s+|its\\s+)?(?:[\\w-]+\\s+){0,2}(?:api|apis|endpoint|endpoints|function|functions|method|methods|tool|tools|script|scripts|command|commands|handler|handlers|helper|helpers|callback|callbacks|hook|hooks|query|queries|mutation|mutations|route|routes|cli|mcp|sdk|module|modules|library|libraries|package|packages|class|classes|interface|interfaces)\\b)"
  + "(?!\\s+(?-i:[Ii]t)\\b(?!\\s+(?:team|department|dept|support|desk|helpdesk|staff)\\b))";
const REACHING_OUT = `send|sends|sending|reply|replies|respond|forward|post|tweet|retweet|broadcast|invite|share|email|e-?mail|mail|message|dm|sms|whatsapp|telegram|slack|notify|announce|${PHONE_CALL}|dial|upload|submit|deliver|dispatch`
  + "|senden|schicken|mailen|posten|teilen|anrufen|weiterleiten|benachrichtigen";

// A sentence ends at its period, but a dot inside a URL or an abbreviation ("example.com", "e.g.", "z. B.") does not end one.
const SAME_SENTENCE = "[^.?!]*?(?:(?:\\.(?=\\S)|\\b(?:e\\.g|i\\.e|z\\. ?B|etc|vs|Mr|Mrs|Ms|Dr|Prof|approx)\\.\\s)[^.?!]*?)*?";

// What only the person may authorize below Full access, however a bot words it: publishing what they keep to themselves,
// or reaching someone outside the app with a send, a post or a call. English and German stems; the wording, the format
// and the scope of work a bot settles for itself are not here.
const OUTWARD_ONLY = new RegExp([...MAKING_PUBLIC,
  "(?:may|can|could|should|shall|(?:do you )?want me to|would you (?:like (?:me )?to|prefer (?:me )?to|mind if (?:i|we))|(?:is it|would it be) (?:ok|okay|alright|fine) (?:to|if (?:i|we))|darf ich|soll ich|kann ich|könnte ich|möchtest du(?:, dass)? ich|wäre es (?:ok|okay|in ordnung),? (?:wenn ich|zu))\\b" + SAME_SENTENCE
    + `\\b(?:${REACHING_OUT})\\b`,
].map((stem) => `\\b${stem}`).join("|"), "iu");

/** Whether a question asks to authorize what a bot may not authorize below Full access: an outward send, or making
 * private material public. Security: a requester bot is not the person's authority for either. */
export function outwardOnly(question: string): boolean {
  return OUTWARD_ONLY.test(question);
}

// The same actions named outright: an option a bot offers is what it is about to do, so "Send the report by email"
// authorizes an outward send as much as "May I send the report by email?" does. Security: a requester bot is not the
// person's authority for either, so such an option keeps the person's card whatever the question around it says.
const OUTWARD_CHOICE = new RegExp([...MAKING_PUBLIC, `(?:${REACHING_OUT})\\b`].map((stem) => `\\b${stem}`).join("|"), "iu");

/** Whether an option a bot offers names an outward action, asked for or not: only the person authorizes it below Full access. */
export function outwardChoice(option: string): boolean {
  return OUTWARD_CHOICE.test(option);
}

/** A NEEDS INPUT question split from the default its asker named after it (`Default: …`), when it named one. */
export function withDefault(question: string): { question: string; default?: string } {
  const named = /^([\s\S]*?)\s*\bDefault:\s*(\S[^\r\n]*)/i.exec(question);
  const asked = named?.[1]?.trim();
  return named && asked ? { question: asked, default: named[2]!.trim() } : { question };
}
