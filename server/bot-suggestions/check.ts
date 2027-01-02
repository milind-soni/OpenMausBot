import type { Draft, PastSuggestion } from "./prompts.ts";
import type { ChatLine, Material, Quote, SuggestionKind } from "./types.ts";

const MIN_QUOTE_CHARS = 8;
/** One sign of these is a syllable or a word: 裏は白いまま says as much as a line of English. */
const MIN_CJK_QUOTE_CHARS = 4;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]/gu;
const minimumOf = (quote: string) => ((quote.match(CJK) ?? []).length * 2 > quote.length ? MIN_CJK_QUOTE_CHARS : MIN_QUOTE_CHARS);
const REPEAT_SHARE = 0.6;

export type Speaker = { botId: string; threadId: string };

/** One chat: its bot, there. One bot's chats: its main chat. Several bots' chats: MausBot's, only on MausBot's own AI account. */
export function speakerFor(input: { cited: readonly { botId: string; threadId: string }[]; mainThread(botId: string): string | undefined; owner: { id: string; instanceId: string } | undefined; instanceId: string }): Speaker | null {
  const [first] = input.cited;
  if (!first) return null;
  if (input.cited.every((chat) => chat.threadId === first.threadId)) return { botId: first.botId, threadId: first.threadId };
  const botId = input.cited.every((chat) => chat.botId === first.botId) ? first.botId
    : input.owner?.instanceId === input.instanceId ? input.owner.id : undefined;
  const threadId = botId && input.mainThread(botId);
  return botId && threadId ? { botId, threadId } : null;
}

/** One spelling for what a model retypes its own way: spaces, quote marks, dashes, and "…" (NFKC makes it three dots). */
const plain = (text: string) => text.normalize("NFKC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[\p{Pd}−]/gu, "-").replace(/\s+/g, " ").trim();

const MUST_QUOTE: Partial<Record<SuggestionKind | "dated", readonly ChatLine["by"][]>> = {
  "loose-end": ["person"],
  conflict: ["person"],
  dated: ["person", "routine"],
};

/** Every quote is word for word in the chat it names, and one comes from whoever this kind must rest on. A repeat needs two chats. */
export function quotesHold(quotes: readonly Quote[], material: Material, kind: SuggestionKind | "dated"): boolean {
  const said = quotes.map(({ chat, text }) => {
    const quote = plain(text);
    return (material.chats[chat]?.lines ?? []).filter((line) => {
      const whole = plain(line.text);
      return quote !== "" && (whole === quote || (quote.length >= minimumOf(quote) && whole.includes(quote)));
    });
  });
  if (kind === "repeat" && new Set(quotes.map((quote) => quote.chat)).size < 2) return false;
  const needed = MUST_QUOTE[kind];
  return said.length > 0 && said.every((lines) => lines.length > 0) && (!needed || said.flat().some((line) => needed.includes(line.by)));
}

// A run of text between spaces, quotes and brackets; an address with a scheme starts one of its own.
const EDGE = String.raw`\s<>()[\]"'\x60\u201c\u201d\u2018\u2019\u00ab\u00bb\u3002\uff0c\u3001\uff1b\uff1a\uff01\uff1f\u300c\u300d\u300e\u300f`;
const SCHEME = String.raw`[a-z][a-z0-9+.-]{1,20}:\/\/`;
const runsBetween = (edge: string) => new RegExp(`${SCHEME}[^${edge}]+|(?:(?!${SCHEME})[^${edge}])+`, "giu");
const RUN = runsBetween(`${EDGE}—–`); // "acme.com—the pricing page"
const DASHED_RUN = runsBetween(EDGE);
const PLACES = [
  new RegExp(`^${SCHEME}`, "iu"),
  /^(?:www\.|(?:~|\.{1,2})\/|\/[^/]+[/.]|[a-z]:\\)/iu,
  /^[^@]+@.+\.\p{L}/u,
  // name.ending, two characters each side, so "e.g." is a word: acme.com, quote.pdf, src/app.ts.
  /[\p{L}\p{N}_-]{2}\.\p{L}[\p{L}\p{N}]/u,
  // docs/Makefile and docs/README, but not and/or, Mac/Windows, iOS/Android or design/UX.
  /^[\p{Ll}\p{Nd}_-]{2,}\/(?!\p{Lu}{1,5}$).*\p{Lu}/u,
];
const DAY_AND_MONTH = /^\p{Nd}+\.\p{L}+$/u; // "28.Dezember"

function trimmed(run: string): string {
  let [start, end] = [0, run.length];
  while (start < end && "*_".includes(run[start]!)) start += 1;
  while (end > start && ".,:;!?*_/".includes(run[end - 1]!)) end -= 1;
  return run.slice(start, end);
}

/** The link, address or path a run is, without its scheme, "mailto:" or "www.", or null for ordinary words. */
function placeOf(run: string): string | null {
  const place = trimmed(run);
  if (DAY_AND_MONTH.test(place) || !PLACES.some((pattern) => pattern.test(place))) return null;
  return place.toLowerCase().replace(/^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)/, "").replace(/^www\./, "");
}
export const placesIn = (text: string) => (text.match(RUN) ?? []).flatMap((run) => placeOf(run) ?? []);
const beforeDash = (place: string) => place.split(/[—–]/, 1)[0]!;
/** Addresses with a path and then a long dash, whole: the dash may be part of the link. */
const dashedIn = (text: string) => (text.match(DASHED_RUN) ?? []).flatMap((run) => (/[—–]/.test(run) ? placeOf(run) ?? [] : [])).filter((place) => beforeDash(place).includes("/"));
export const withoutPlaces = (text: string) => text.replace(RUN, (run) => (placeOf(run) === null ? run : " "));
export const hostOf = (place: string) => place.split("@").at(-1)!.split(/[/?#:]/)[0]!;
const nameOf = (place: string) => place.split(/[/\\]/).at(-1)!;

/** Arabic, Persian and Hindi digits and number signs as ours. */
export const latinDigits = (text: string) => text.replace(/[٠-٩۰-۹०-९]/g, (digit) => String((digit.charCodeAt(0) & 0xf) - (digit >= "०" ? 6 : 0)))
  .replace(/٬/g, ",").replace(/٫/g, ".").replace(/٪/g, "%");

const SCALES: Record<string, number> = { k: 1e3, thousand: 1e3, lakh: 1e5, m: 1e6, mn: 1e6, million: 1e6, crore: 1e7, b: 1e9, bn: 1e9, billion: 1e9 };
const DATE = /(?<![\p{Nd}.])(?:(\d{4})-(\d\d)-(\d\d)|(\d{1,2})([./])(\d{1,2})\5(\d{4}))(?!\p{Nd})/gu;
const NUMBER = new RegExp([
  String.raw`((?:\p{Sc}|(?<![\p{L}\p{N}])(?:usd|eur|gbp|inr|chf|rs)\.?)\s?)?`, // money before
  String.raw`((?<![\p{Nd}-])\p{Nd}{1,3}(?:[ '\u2019]\p{Nd}{3})+(?!\p{Nd})(?:[.,]\p{Nd}+)?|\p{Nd}+(?:[.,:]\p{Nd}+)*)`, // the digits
  String.raw`(?:\s?([ap])\.?m(?![\p{L}\p{N}])`, // a time of day
  String.raw`|((?:\s?(?:k|thousand|lakh|million|crore|billion)s?|mn?|bn?)(?![\p{L}\p{N}]))?`, // a scale
  String.raw`(\s?(?:\p{Sc}|%|(?:usd|eur|gbp|inr|chf|rs|dollars?|euros?|rupees?|pounds?|percent)(?![\p{L}\p{N}])))?)`, // money after
].join(""), "giu");

/** `count` is a bare single digit, `amount` is money, a share or a scaled number, `when` is a date or a time. */
interface Figure { values: string[]; sort: "count" | "plain" | "amount" | "when" }

/** One spelling: 1,200 and 1 200 are 1200, 12.50 is 12.5, 09:00 is 9. */
const spelled = (digits: string) => digits.replace(/[ '’]/g, "").replace(/[.,](?=\p{Nd}{3}(?!\p{Nd}))/gu, "").replace(/,/g, ".")
  .replace(/^0+(?=\p{Nd})/u, "").replace(/:00$/, "").replace(/\.(\d)0$/, ".$1").replace(/\.0$/, "");
const shortDate = (day: string, month: string) => `${Number(day)}.${Number(month)}.`;

/** Every number in the text, each with all the spellings it may be matched by: 3 pm is 3 and 15, the 28th of 2026-12-28 is also "28.12.". */
export function figuresIn(raw: string): Figure[] {
  const figures: Figure[] = [];
  const text = latinDigits(raw.normalize("NFKC")).replace(DATE, (_date, y1, m1, d1, d2, _dot, m2, y2) => {
    const [year, month, day]: string[] = [y1 ?? y2, m1 ?? m2, d1 ?? d2];
    for (const values of [[year!], [spelled(month!)], [spelled(day!), shortDate(day!, month!)]]) figures.push({ values, sort: "when" });
    return " ";
  });
  for (const match of text.matchAll(NUMBER)) {
    const [whole, before, digits = "", half, scale, after] = match;
    const value = spelled(digits);
    const values = [value];
    let sort: Figure["sort"] = /^\p{Nd}$/u.test(digits) ? "count" : "plain";
    if (before || scale || after) {
      sort = "amount";
      const scaled = scale && Number(value) * SCALES[scale.trim().toLowerCase().replace(/s$/, "")]!;
      if (scale) values[0] = scaled ? String(Math.round(scaled)) : `${value}${scale}`;
    } else if (half || digits.includes(":")) {
      sort = "when";
      const [hour = "", ...rest] = value.split(":");
      if (half) values.push([(Number(hour) % 12) + (half.toLowerCase() === "p" ? 12 : 0), ...rest].join(":"));
    } else if (/^\d{1,2}\.\d{1,2}$/.test(digits) && text[match.index + whole.length] === ".") {
      values.push(shortDate(...(digits.split(".") as [string, string])));
    }
    figures.push({ values, sort });
  }
  return figures;
}

/** "1." or "2)" at a line's start, only while it can be the next item of a list: "28. Dezember" is a date. */
export function withoutListMarkers(text: string): string {
  let items = 0;
  return text.replace(/^[ \t]*(\p{Nd}{1,2})[.)](?=\s)/gmu, (marker, digits: string) => {
    if (!(Number(latinDigits(digits)) <= items + 1)) return marker;
    items += 1;
    return "";
  });
}

/**
 * Every link, path and number in the draft was read. A bare single digit passes: it is usually the bot's own count
 * ("3 options"). An amount never passes on a date or a time, since every line that is read carries those.
 */
export function factsHold(draft: Draft, read: string): boolean {
  const seen = placesIn(read);
  const places = new Set(seen.flatMap((place) => [place, hostOf(place)]));
  const names = new Set(seen.map(nameOf));
  const dashed = new Set(dashedIn(read));
  const dashedStarts = new Set([...dashed].map(beforeDash));
  const figures = figuresIn(read);
  const all = new Set(figures.flatMap((figure) => figure.values));
  const amounts = new Set(figures.filter((figure) => figure.sort !== "when").flatMap((figure) => figure.values));
  return [draft.offer, draft.prepared].every((part) => {
    const text = withoutListMarkers(part);
    return (text.match(RUN) ?? []).every((run) => {
      const place = placeOf(run);
      return place === null || places.has(place) || (!/:\/\/|www\./i.test(run) && names.has(place));
    })
      && dashedIn(text).every((place) => dashed.has(place) || !dashedStarts.has(beforeDash(place)))
      && figuresIn(withoutPlaces(text)).every(({ values, sort }) => sort === "count" || values.some((value) => (sort === "amount" ? amounts : all).has(value)));
  });
}

const WORDS = new Intl.Segmenter(undefined, { granularity: "word" });
const wordsOf = (text: string) => new Set([...WORDS.segment(plain(text).toLowerCase())].filter((part) => part.isWordLike).map((part) => part.segment));

/** `past` is the last 30 days, as the state keeps it. Overlap is the shared words over all the words of both. */
export function repeats(summary: string, past: readonly PastSuggestion[]): boolean {
  const words = wordsOf(summary);
  return past.some((row) => {
    const other = wordsOf(row.summary);
    const all = new Set([...words, ...other]).size;
    return all > 0 && (words.size + other.size - all) / all >= REPEAT_SHARE;
  });
}

/** `past` without the urgent ones, which do not count toward the mix. */
export function mixAllows(kind: SuggestionKind, past: readonly PastSuggestion[]): boolean {
  if (kind !== "loose-end" || !past.length) return true;
  return past.reduce((newest, row) => (row.at > newest.at ? row : newest)).kind !== "loose-end";
}
