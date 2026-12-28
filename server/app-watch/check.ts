import { redactSecretsInText } from "../../shared/redact.ts";
import { answerObject, isRealTime, isRecord, within } from "../ai-answer.ts";
import { latinDigits } from "../bot-suggestions/check.ts";
import { codesIn } from "../email-code.ts";

export const TITLE_MAX = 80;
export const TEXT_MAX = 600;
export const REPLY_MAX = 4_000;
/** Of one follow-up, since five share a card. */
export const QUIET_MAX = 1_000;
const DAY_MS = 24 * 60 * 60_000;
const DUE_AHEAD_MS = 60 * DAY_MS;

const VERDICTS = ["now", "roundup", "nothing"] as const;
type Verdict = (typeof VERDICTS)[number];

export interface Decision { itemId: string; verdict: Verdict; due?: number }
export interface Written { title: string; text: string; reply?: string }

const verdictOf = (row: Record<string, unknown>): Verdict | undefined => VERDICTS.find((one) => one === row.verdict);

/** A time without its offset is dropped: this server's clock may stand in another zone than the person. */
function dueOf(raw: unknown): number | undefined {
  const local = typeof raw === "string" ? /^(\d{4}-\d\d-\d\dT\d\d:\d\d)(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.exec(raw)?.[1] : undefined;
  if (!local || !isRealTime(local)) return undefined;
  const at = Date.parse(raw as string);
  const ahead = at - Date.now();
  return ahead >= -DAY_MS && ahead <= DUE_AHEAD_MS ? at : undefined;
}

/** `asked`: the item ids in the order `decidePrompt` was given them, since the answer names items by number. One without
 * a clear verdict goes to the roundup, so nothing is lost silently. */
export function readDecisions(answer: string, asked: readonly string[]): Decision[] {
  const list = answerObject(answer)?.decisions;
  const rows = (Array.isArray(list) ? list : []).filter(isRecord).filter(verdictOf);
  return [...new Set(asked)].map((itemId): Decision => {
    const own = rows.filter((row) => String(row.item) === String(asked.indexOf(itemId) + 1));
    const verdict = own[0] && verdictOf(own[0]);
    if (!verdict || own.some((row) => row.verdict !== verdict)) return { itemId, verdict: "roundup" };
    const due = dueOf(own[0]!.due);
    return { itemId, verdict, ...(due === undefined ? {} : { due }) };
  });
}

/** Digits and letters in one spelling, without the characters that show nothing. */
const plain = (text: string) => latinDigits(text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, ""));
const squeezed = (text: string) => plain(text).replace(/[^\p{L}\p{N}]/gu, "").toUpperCase();

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    const digit = Number(digits.at(-1 - i));
    sum += i % 2 ? (digit * 2) % 10 + Math.floor(digit / 5) : digit;
  }
  return sum % 10 === 0;
}

/** 13 to 19 digits that pass the card check, in groups or not. Each run of groups is tried, since a date may follow the card. */
function holdsCardNumber(text: string): boolean {
  return (plain(text).match(/\d+(?:[\s.\p{Pd}]{1,3}\d+)*/gu) ?? []).some((run) => {
    const groups = run.match(/\d+/g)!;
    return groups.some((_, from) => {
      let digits = "";
      for (let i = from; i < groups.length && digits.length < 19; i += 1) {
        digits += groups[i];
        if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) return true;
      }
      return false;
    });
  });
}

const holdsKeyOrCard = (text: string) => holdsCardNumber(text) || redactSecretsInText(text) !== text;

/** What the message is about, as it came in. */
export interface Source { title: string; body: string }

/** Security invariant: a line that says this never reaches a banner, the feed or a lock screen: a sign-in code its source
 * holds, a card number, or a key. */
export function holdsSecret(line: string, source: Source): boolean {
  const said = squeezed(line);
  return [...codesIn(source.title, source.body)].some((code) => said.includes(squeezed(code))) || holdsKeyOrCard(line);
}

/** Without control characters and the marks that reorder what is shown, lines kept; undefined when nothing in it can be seen. */
function visible(raw: unknown): string | undefined {
  const text = typeof raw === "string" ? raw.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/[^\P{Cc}\n\t]|[\u202a-\u202e\u2066-\u2069]/gu, "") : "";
  return /[^\s\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text) ? text : undefined;
}

/** On one line, with only the invisible characters that Persian, Indic and emoji text needs. */
const titleOf = (raw: unknown) => visible(raw)?.replace(/(?!\u200c|\u200d|\ufe0f)\p{Default_Ignorable_Code_Point}/gu, "").replace(/\s+/g, " ");

/** What the person would send. Security invariant: a character nobody sees could carry what a stranger's text asked the AI
 * to smuggle out, so only the joiners that Persian, Indic and emoji text needs stay, and only beside such text; so could
 * the number of spaces. */
const sendable = (raw: unknown, max: number) =>
  within(visible(raw)?.replace(/(?!\u200c|\u200d|\ufe0f)\p{Default_Ignorable_Code_Point}/gu, "").replace(/(?<=^|[\p{ASCII}\u200c\u200d])[\u200c\u200d]+/gu, "").replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n"), max);

/** Null when there is no message to post, or it holds a secret. A reply that cannot be shown costs the whole message, whose
 * text may promise it. Any other key of the answer, such as an address, is never read. */
export function readWritten(answer: string, source: Source): Written | null {
  const raw = answerObject(answer);
  const title = within(titleOf(raw?.title), TITLE_MAX);
  const text = within(visible(raw?.text), TEXT_MAX);
  if (!title || !text || holdsSecret(title, source) || holdsSecret(text, source)) return null;
  const given = raw?.reply;
  if (given === undefined || given === null || (typeof given === "string" && !visible(given)?.trim())) return { title, text };
  const reply = sendable(given, REPLY_MAX);
  return reply && !holdsKeyOrCard(reply) ? { title, text, reply } : null;
}

/** The follow-ups by the place `quietPrompt` gave their conversation, undefined where there is none to use. */
export function readQuiet(answer: string, asked: number): (string | undefined)[] {
  const list = answerObject(answer)?.followUps;
  const rows = (Array.isArray(list) ? list : []).filter(isRecord);
  return Array.from({ length: asked }, (_, i) => {
    const own = rows.filter((row) => String(row.item) === String(i + 1));
    const text = own.length === 1 ? sendable(own[0]!.text, QUIET_MAX) : null;
    return text && !holdsKeyOrCard(text) ? text : undefined;
  });
}
