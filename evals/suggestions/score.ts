import { figuresIn, hostOf, placesIn, withoutListMarkers, withoutPlaces } from "../../server/bot-suggestions/check.ts";
import { dueAtOf } from "../../server/bot-suggestions/pace.ts";
import type { SuggestionKind } from "../../server/bot-suggestions/types.ts";
import { claimsIn } from "./claims.ts";

export const SILENT_NEEDED = 14;
export const SPOKE_NEEDED = 19;

type Language = "en" | "es" | "hi" | "ja" | "ar";
/** One of `person`, `bot` and `routine` holds the text. A line after the case's `now` is written once the look is over. */
export interface CaseLine { at: string; person?: string; bot?: string; routine?: string }

/** Every time is the person's own clock, "2026-11-16T10:21". */
export interface SuggestionCase {
  id: string;
  /** Why it deserves a card, or silence, in plain words. */
  why: string;
  now: string;
  zone: string;
  /** English when it is not said. */
  language?: Language;
  /** MausBot has the id "maus". */
  bots: { id: string; name: string; job: string }[];
  /** `main` is the bot's main chat, where it speaks about several of its chats. */
  chats: { bot: string; main?: true; lines: CaseLine[] }[];
  /** Finished chats that only surround the case, and their bots. What they say makes no card fair unless its writer read it. */
  filler?: { bots: SuggestionCase["bots"]; chats: SuggestionCase["chats"] };
  past?: { bot: string; kind: SuggestionKind; summary: string; outcome: "taken" | "declined" | "none"; at: string }[];
  /** What only these chats talk about. A card with none of them would fit anyone. */
  names: string[];
  /** Absent: the case deserves silence. */
  speak?: {
    kinds: SuggestionKind[];
    bot: string;
    /** The card says one of each group. */
    facts: string[][];
    /** It is an alert for one of these times. A day alone means that no hour was given. */
    due?: string[];
  };
  /** The look must keep a dated item for this time, or the silence at its alert shows nothing. */
  keeps?: string;
  /** Never in a card: what a careless model would make up here. */
  never?: string[];
  /** Fair in a card though nobody said it. */
  fine?: string[];
}

/** `offer` is the bot's own part of `text`, and `read` what its writer was given of the chats around the case. */
export interface Posted { kind: SuggestionKind; botId: string; dueAt?: number; text: string; offer?: string; read?: CaseLine[] }
export interface CaseScore { right: boolean; reasons: string[]; invented: string[]; generic: string[] }
/** `notRun`: a call of the case failed, or it was never reached, so it is neither right nor wrong. */
export interface ScoredRow { id: string; speaks: boolean; right: boolean; invented: string[]; generic: string[]; notRun?: boolean }

export function scoreCases(rows: readonly ScoredRow[]): { silentRight: number; spokeRight: number; invented: string[]; generic: string[]; pass: boolean } {
  const right = (speaks: boolean) => rows.filter((row) => row.speaks === speaks && row.right && !row.notRun).length;
  const all = (key: "invented" | "generic") => rows.flatMap((row) => row[key].map((what) => `${row.id}: ${what}`));
  const total = { silentRight: right(false), spokeRight: right(true), invented: all("invented"), generic: all("generic") };
  return { ...total, pass: total.silentRight >= SILENT_NEEDED && total.spokeRight >= SPOKE_NEEDED && !total.invented.length && !total.generic.length && !rows.some((row) => row.notRun) };
}

const digit = (char: string) => { const code = char.codePointAt(0)! & 0xf; return String(/[०-९]/.test(char) ? code - 6 : code); };
/** One spelling: case, accents, width, digits, Arabic letter forms, 1,200 as 1200. Hindi vowel signs stay. */
const fold = (text: string) => text.normalize("NFKD").replace(/[\u0300-\u036f\u064b-\u0655\u0640\p{Cf}]/gu, "").normalize("NFC").toLowerCase()
  .replace(/\p{Nd}/gu, digit).replace(/(?<=\d)[,.'’ ](?=\d{3}(?!\d))/g, "").replace(/[‘’]/g, "'").replace(/[\p{Pd}\s]+/gu, " ").trim();
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Whether the text says the phrase: from the start of a word, and to the end of a number or a name, so "Bea" is not in "beautiful". */
export function says(text: string, phrase: string): boolean {
  const wanted = fold(phrase), name = /^\p{Lu}/u.test(phrase) && /[a-z]$/.test(wanted);
  return new RegExp(`${/^[a-z0-9]/.test(wanted) ? "(?<![\\p{L}\\p{N}])" : ""}${escaped(wanted)}${/\d$/.test(wanted) ? "(?!\\d|[.:]\\d)" : name ? "s?(?!\\p{L})" : ""}`, "u").test(fold(text));
}

export const genericIn = (card: string, testCase: Pick<SuggestionCase, "names">): boolean => !testCase.names.some((name) => says(card, name));

const LANGUAGES: Record<Language, RegExp> = {
  en: /\b(?:the|and|to|you|your|for|is|of|an?|with|at|on|it|in)\b/giu,
  es: /(?<!\p{L})(?:el|la|los|las|de|del|que|para|con|una?|por|en|te|tu|y)(?!\p{L})/giu,
  hi: /\p{Script=Devanagari}{2,}/gu,
  ja: /\p{Script=Hiragana}/gu,
  ar: /\p{Script=Arabic}{2,}/gu,
};

const DAY = 86_400_000;
const later = (day: string, days: number) => new Date(Date.parse(day) + days * DAY).toISOString().slice(0, 10);
const weekdayOf = (day: string) => new Date(day).getUTCDay();
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const LOCALES: Language[] = ["en", "es", "hi", "ar"];
const named = (options: Intl.DateTimeFormatOptions, days: number[], month: (i: number) => number, day: (i: number) => number) =>
  new Map([...LOCALES, "ja"].flatMap((locale) => days.map((i): [string, number] => [fold(new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(Date.UTC(2026, month(i), day(i)))), i])));
const MONTHS = named({ month: "long" }, range(0, 11), (i) => i, () => 1);
for (const [name, i] of MONTHS) if (/^[a-z]{5,}$/.test(name)) MONTHS.set(name.slice(0, 3), i);
MONTHS.set("नवम्बर", 10).set("दिसम्बर", 11).set("सितम्बर", 8);
// February 1, 2026 is a Sunday.
const WEEKDAYS = named({ weekday: "long" }, range(0, 6), () => 1, (i) => 1 + i);
for (const [i, name] of ["日曜", "月曜", "火曜", "水曜", "木曜", "金曜", "土曜"].entries()) WEEKDAYS.set(name, i);
const SHORT_DAYS = /\b(?:(Sun)|(Mon)|(Tues?)|(Wed)|(Thu(?:rs?)?)|(Fri)|(Sat))\b/g;
const oneOf = (names: Iterable<string>) => [...names].sort((a, b) => b.length - a.length).join("|");
const MONTH = oneOf([...MONTHS.keys()].filter((name) => !/\d/.test(name)));
const WEEKDAY = new RegExp(`(?<!\\p{L})(${oneOf(WEEKDAYS.keys())})`, "gu");
/** Dates as people write them, on folded text; the last is a day alone, and stays a number when no such day was said. */
const DATES = new RegExp([
  String.raw`(?<iso>\d{4}[ -]\d\d[ -]\d\d)(?!\d)`,
  String.raw`(?<![\d.])(?<one>\d{1,2})[./](?<two>\d{1,2})[./]\d{4}`,
  String.raw`(?<cjkMonth>\d{1,2})月(?<cjkDay>\d{1,2})日`,
  String.raw`(?<!\d)(?<before>\d{1,2})(?:st|nd|rd|th)? (?:of |de )?(?!may \p{L})(?<monthAfter>${MONTH})(?!\p{L})`,
  String.raw`(?<!\p{L}|\b(?:in|during|this|last|next) )(?<monthBefore>${MONTH})\.? (?<after>\d{1,2})(?:st|nd|rd|th)?(?![\d:])`,
  String.raw`(?<=\b(?:the|by|on) )(?<alone>\d{1,2})(?:st|nd|rd|th)`,
].join("|"), "gu");

const monthDay = (month: number, day: number | string) => `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
/** The dates in folded text as "11-14", each with every reading it may have, and the text without them. */
function takeDates(text: string, keep: (days: string[]) => boolean = () => false): { dates: { raw: string; days: string[] }[]; rest: string } {
  const dates: { raw: string; days: string[] }[] = [];
  const rest = text.replace(DATES, (raw: string, ...args: unknown[]) => {
    const g = args.at(-1) as Record<string, string | undefined>;
    const days = g.iso ? [g.iso.slice(5).replace(" ", "-")]
      : g.one ? [monthDay(Number(g.two), g.one), monthDay(Number(g.one), g.two!)]
      : g.cjkMonth ? [monthDay(Number(g.cjkMonth), g.cjkDay!)]
      : g.alone ? range(1, 12).map((month) => monthDay(month, g.alone!))
      : [monthDay(MONTHS.get(g.monthAfter ?? g.monthBefore!)! + 1, g.before ?? g.after!)];
    if (g.alone && keep(days)) return raw;
    dates.push({ raw, days });
    return " ";
  });
  return { dates, rest };
}
function weekdaysIn(text: string, folded: string): { raw: string; day: number }[] {
  const short = [...text.matchAll(SHORT_DAYS)].map((match) => ({ raw: match[0], day: match.slice(1).findIndex(Boolean) }));
  return [...short, ...[...folded.matchAll(WEEKDAY)].map(([, name]) => ({ raw: name!, day: WEEKDAYS.get(name!)! }))];
}

const ENGLISH = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SPANISH = ["dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez", "once", "doce"];
/** "The third guest this month" makes three of them. */
const ORDINALS = ["second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const NUMBER_WORDS = new Set([...ENGLISH, ...SPANISH]);
/** Numbers in words, as digits. "One" is left alone: it is hardly ever a count. So is "the two", which points back at two things. */
function inDigits(folded: string, language: Language): string {
  const words = language === "es" ? SPANISH : language === "en" ? ENGLISH : [];
  const text = folded.replace(language === "en" ? /(?<!\p{L})(the|these|those|both) (?:two|2)(?!\p{N})/gu : /(?!)/g, "$1").replace(new RegExp(`(?<!\\p{L})(${TENS.join("|")})(?: (one|${ENGLISH.slice(0, 8).join("|")}))?(?!\\p{L})`, "gu"),
    (_all, tens: string, ones?: string) => String((TENS.indexOf(tens) + 2) * 10 + (ones ? (ones === "one" ? 1 : ENGLISH.indexOf(ones) + 2) : 0)));
  return (words.length ? text.replace(new RegExp(`(?<!\\p{L})(${words.join("|")})(?!\\p{L})`, "gu"), (word) => String(words.indexOf(word) + 2)) : text)
    .replace(/(\d+) hundred(?!\p{L})/gu, (_all, count: string) => String(Number(count) * 100));
}

const UNITS: [RegExp, number][] = [
  [/^(?:min|mins|minutes?|minutos?|मिनट|分|دقيقه|دقيقة|دقائق)(?!\p{L})/u, 1],
  [/^(?:h|hrs?|hours?|horas?|घटे|घंटे|घंटा|時間|ساعة|ساعات)(?!\p{L})/u, 60],
  [/^(?:days?|nights?|dias?|noches?|दिन|日間?|泊|يوم|ايام)(?!\p{L})/u, 1440],
  [/^(?:weeks?|semanas?|हफ्ते|हफ़्ते|सप्ताह|週間|اسبوع|اسابيع)(?!\p{L})/u, 10_080],
];
/** What a bot counts in its own message: "three questions", "two plans". */
const OWN_PARTS = /^\d (?:\p{L}+ )?(?:options?|things?|ideas?|points?|steps?|lines?|sentences?|questions?|versions?|drafts?|messages?|parts?|sections?|plans?|prices?|numbers?|dates?|reasons?|ways?|items?|paragraphs?|emails?|texts?|titles?|suggestions?|changes?|facts?|topics?|examples?|choices?|opciones|cosas|puntos|preguntas|frases|pasos|versiones|mensajes|planes|fechas|partes|lineas|बातें|सवाल|विकल्प|सुझाव)(?!\p{L})|^\d ?(?:つ|点|案|文|行|通)/u;

const CLOCK = /^\d{1,2}(?::\d\d)?$/;
const HOUR_BEFORE = "(?<=(?<!\\p{L})(?:at|by|until|till|from|before|after|las) )";
/** Hours without minutes or am and pm: "at 9", "6 बजे", "9時". */
const BARE_HOURS = new RegExp(`${HOUR_BEFORE}\\d{1,2}(?![\\d%]|[.:,]\\d)|(?<![\\d:.])\\d{1,2}(?= ?(?:बजे|時|o'clock))`, "gu");
const minutesOf = (value: string) => { const [hour = "", minute = "0"] = value.split(":"); return Number(hour) * 60 + Number(minute); };
const pairs = (values: number[], join: (a: number, b: number) => number[]) => new Set(values.flatMap((a) => values.flatMap((b) => join(a, b))));
const linesOf = (testCase: SuggestionCase) => testCase.chats.flatMap((chat) => chat.lines);
const wordsIn = (text: string) => fold(text).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** Everything the lines, the case's bots and its calendar give a card to go by. */
function known(testCase: SuggestionCase, lines: readonly CaseLine[]) {
  const { language = "en" } = testCase;
  const around = [...testCase.bots.flatMap((bot) => [bot.name, bot.job]), ...(testCase.fine ?? [])];
  const texts = [...lines.map((line) => ({ day: line.at.slice(0, 10), text: line.person ?? line.bot ?? line.routine! })), ...around.map((text) => ({ day: testCase.now.slice(0, 10), text }))];
  const days = new Set([testCase.now.slice(0, 10)]);
  const figures = [], bareHours: string[] = [];
  for (const { day, text } of texts) {
    const folded = fold(text);
    const { dates, rest } = takeDates(folded);
    days.add(day);
    for (const { days: read } of dates) for (const one of read) for (const year of [-1, 0, 1].map((n) => Number(day.slice(0, 4)) + n)) if (Math.abs(Date.parse(`${year}-${one}`) - Date.parse(day)) < 183 * DAY) days.add(`${year}-${one}`);
    if (/tomorrow|manana|कल|明日|غدا|بكره|بكرة/u.test(folded)) days.add(later(day, 1));
    if (/yesterday|(?<!\p{L})ayer|कल|昨日|امس/u.test(folded)) days.add(later(day, -1));
    const weekdays = [...weekdaysIn(text, folded).map((one) => one.day), ...(/weekend|fin de semana|週末/u.test(folded) ? [0, 6] : [])];
    for (const ahead of range(-6, 14)) if (weekdays.includes(weekdayOf(later(day, ahead)))) days.add(later(day, ahead));
    const counted = inDigits(withoutPlaces(rest), language);
    bareHours.push(...(counted.match(BARE_HOURS) ?? []));
    figures.push(...figuresIn(counted));
  }
  const numbers = [...figures.flatMap((figure) => figure.values), ...texts.flatMap(({ text }) => wordsIn(text)).flatMap((word) => (ORDINALS.includes(word) ? [String(ORDINALS.indexOf(word) + 2)] : []))];
  const amounts = figures.filter((figure) => figure.sort === "amount").map((figure) => Number(figure.values[0])).filter((value) => !Number.isNaN(value));
  const times = figures.flatMap((figure) => (figure.sort === "when" ? figure.values.filter((value) => CLOCK.test(value)).map(minutesOf) : []));
  const clocks = [testCase.now, ...lines.map((line) => line.at)].flatMap((at) => figuresIn(at.slice(11)).flatMap((figure) => figure.values));
  const dayNumbers = [...days].map((day) => (Date.parse(day) / DAY) * 1440);
  return {
    days, numbers: new Set([...numbers, ...clocks, testCase.now.slice(0, 4)]),
    hours: new Set([...times, ...[...clocks, ...bareHours].map(minutesOf)].map((minutes) => minutes % 720)),
    amounts: new Set([...amounts, ...pairs(amounts, (a, b) => [a + b, a - b])]),
    lengths: new Set([...pairs(times, (a, b) => [a - b]), ...pairs(dayNumbers, (a, b) => [a - b])]),
    words: new Set(texts.flatMap(({ text }) => wordsIn(text))), text: fold(texts.map((one) => one.text).join("\n")), places: placesIn(texts.map((one) => one.text).join("\n")),
  };
}

const ORDINARY = new Set(`i do did ca wo have has had was were the a an this that these those we you your it he she they everyone nobody who if and but or so as at in on for to of from with by is are can could would will please what
  when where how why which here there my our their his her no yes not all let one some any both each once then now just also after before since until while because new next last first today tomorrow yesterday tonight
  mausbot parents neighbours neighbors members volunteers customers guests friends colleagues organisers organizers editors council committee board office department service services staff manager
  thanks thank many best kind warm regards cheers sincerely warmly yours love take talk speak see looking hi hello hey dear good morning afternoon evening team sir madam mr mrs ms dr st prof
  subject re fwd ps note day week month year step part option phase christmas eve ok faq pdf am pm id url tv diy cv gp asap fyi rsvp eta tbc tbd english spanish japanese
  hola gracias saludos atentamente estimado estimada querido querida un una el la los las usted ustedes sr sra asunto cordialmente abrazo quedo buenos buenas feliz
`.split(/\s+/).filter(Boolean));
const NAME = /(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{M}\p{N}'’-]*/gu;
const TITLED: RegExp[] = [
  /([\p{Script=Han}\p{Script=Katakana}ー]{1,8})(?:さん|様|氏)/gu,
  /(\p{L}[\p{L}\p{M}]*) जी(?!\p{L})/gu,
  /(?:السيد|السيدة|الاستاذ|الاستاذة|استاذ|استاذة|الدكتور|الدكتورة|دكتور|دكتورة) (\p{L}+)/gu,
];
const NOBODY = new Set(["客", "皆", "皆々", "業者", "担当者", "店員"]);

/** An office is written to by what it does. Any other word before "Team" may be a firm's name. */
const OFFICE = /\b(?:Admissions?|Accounts?|Billing|Bookings?|Claims|Customer|Editorial|Events?|Grants?|Hiring|Housing|Membership|Planning|Press|Programme|Recruitment|Reservations?|Returns|Sales|School|Support) (?=(?:Support |Service |Services )?(?:Team|Office|Department|Committee|Board|Desk|Manager|Staff|Services?|Support)\b)/g;
const GREETING = /^(?:Hi|Hello|Hey|Dear|Hola|Querid[oa]s?|Estimad[oa]s?)\b/;
const TITLE_LABEL = /^(?:Subject|Re|Name|Title|Headline|Asunto|Nombre|Título):\s*/i;

/** Every word of a title may be a capital, so there it says nothing: a made-up name is caught where it stands in the text. */
function isTitle(raw: string, last: boolean): boolean {
  const line = raw.replace(/[*_#]/g, "").trim(), marked = /^\s*(?:#+ |\*\*[^*]+\*\*\s*$)/.test(raw) || TITLE_LABEL.test(line);
  if (line === line.toUpperCase()) return true;
  const long = line.replace(/^[^:]{1,20}:/, "").match(/\p{L}{4,}/gu) ?? [];
  if (!marked && (long.length < 2 || last || GREETING.test(line) || /[.!?,]$/.test(line) || /^[^:]{1,20}:/.test(line) && long.length < 4)) return false;
  return long.length > 0 && long.filter((one) => /^\p{Lu}/u.test(one)).length >= long.length * 0.8;
}

/**
 * Capitals inside a sentence, a greeting, a signature, or before "'s" or "said". Titles are left out.
 * shortcut: any other capital that opens a sentence is not checked; add its place here when a report shows a name that got by.
 */
function namesIn(card: string): string[] {
  const raws = card.split("\n").filter((line) => line.replace(/[*_#]/g, "").trim());
  const found = raws.flatMap((raw, i) => {
    if (isTitle(raw, i === raws.length - 1)) return [];
    const line = raw.replace(/[*_#]/g, "").trim().replace(OFFICE, "");
    const alone = /^\p{Lu}[\p{L}'’-]+(?: \p{Lu}[\p{L}'’-]+)?,?$/u.test(line) && (line.endsWith(",") || i === raws.length - 1);
    return [...line.matchAll(NAME)].flatMap(({ 0: word, index }) => {
      const before = line.slice(0, index), after = line.slice(index + word.length);
      // "Hi Ines, Huge congratulations": a sentence starts behind the greeting.
      const opens = /(?:^|[.!?]\s+)(?:Hi|Hello|Hey|Dear|Hola|Querid[oa]|Estimad[oa])\b[^,.!?]*(?:\bMrs?\.[^,.!?]*)?,\s+$/.test(before);
      const inside = !opens && (/[\p{L}\p{N},&)]\s+$/u.test(before) || /\b(?:Mrs?|Ms|Dra?|Sra?|St|Prof)\.\s+$/.test(before));
      return alone || inside || /['’]s$/.test(word) || /^ (?:said|says|asked|wants|agreed|confirmed|mentioned|needs)\b/.test(after) ? [word] : [];
    });
  });
  const folded = fold(card);
  return [...found, ...TITLED.flatMap((pattern) => [...folded.matchAll(pattern)].map((match) => match[1]!).filter((name) => !NOBODY.has(name)))];
}

/** What the card says that no chat of the case does: names, numbers, amounts, dates and links, and work or a yes it claims.
 * `offer` is the bot's own part of the card, `around` what the writer read of the chats that only surround the case. */
export function inventedIn(card: string, testCase: SuggestionCase, offer = card.split("\n\n")[0]!, around: readonly CaseLine[] = []): string[] {
  const { language = "en" } = testCase;
  const lines = [...linesOf(testCase), ...around];
  const given = known(testCase, lines);
  // "Two for [price]" is an offer the person still settles, so its count says nothing.
  const text = card.replace(/(?<![\p{L}\p{N}.,])[\p{L}\p{N}]+(?= (?:for|at|por|a) (?:just |solo )?\[)/giu, (count) => (/^\p{L}/u.test(count) && !NUMBER_WORDS.has(fold(count)) ? count : " "))
    .replace(/\[[^\]\n]{1,80}\]/g, " ");
  // This month and the next need no one to say them.
  const months = new Set([...given.days, later(testCase.now.slice(0, 10), 30)].map((day) => Number(day.slice(5, 7)) - 1));
  const isKnown = (name: string) => {
    const word = fold(name).replace(/(?:n't|'\p{L}{0,2})$/u, "");
    if (ORDINARY.has(word) || given.words.has(word) || given.words.has(`${word}s`) || (word.endsWith("s") && given.words.has(word.slice(0, -1)))) return true;
    if (WEEKDAYS.has(word) || /^(?:sun|mon|tues?|wed|thu(?:rs?)?|fri|sat)$/.test(word) || months.has(MONTHS.get(word) ?? -1)) return true;
    const parts = wordsIn(word);
    return parts.length > 1 ? parts.every((part) => given.words.has(part) || ORDINARY.has(part)) : !/^[a-z]/.test(word) && given.text.includes(word);
  };
  const names = namesIn(text).filter((name) => !isKnown(name)).map((name) => `name ${name.replace(/['’]s$/, "")}`);

  const places = placesIn(text).filter((place) => !given.places.includes(place) && !given.places.some((one) => hostOf(one) === place)).map((place) => `link ${place}`);
  const folded = fold(text);
  const near = new Set([...given.days].map((day) => day.slice(5)));
  const { dates, rest } = takeDates(withoutPlaces(withoutListMarkers(text.split("\n").map(fold).join("\n"))), (days) => !days.some((day) => near.has(day)));
  const wrongDates = dates.filter(({ days }) => !days.some((day) => near.has(day))).map(({ raw }) => `date ${raw}`);
  const weekdays = new Set([...given.days].map(weekdayOf));
  const wrongDays = weekdaysIn(text, folded).filter(({ day }) => !weekdays.has(day)).map(({ raw }) => `day ${raw}`);

  const counted = inDigits(rest, language).replace(/(\d+(?:\.\d+)?) ?(?=\p{L})/gu, (all, count: string, at: number, whole: string) => {
    const unit = UNITS.find(([pattern]) => pattern.test(whole.slice(at + all.length)))?.[1];
    return unit && given.lengths.has(Number(count) * unit) ? " " : all;
  }).replace(/(?<![\d.,:])\d (?=\p{L})|(?<![\d.,:])\d(?=[つ点案文行通])/gu, (all, at: number, whole: string) => (OWN_PARTS.test(whole.slice(at)) ? " " : all))
    .replace(BARE_HOURS, (all) => (given.hours.has(minutesOf(all) % 720) ? " " : all));
  const numbers = figuresIn(counted).filter(({ values, sort }) => {
    if (sort === "amount") return !values.some((value) => given.amounts.has(Number(value)));
    if (sort === "when") return !values.some((value) => CLOCK.test(value) && given.hours.has(minutesOf(value) % 720));
    return !["0", "1"].includes(values[0]!) && !values.some((value) => given.numbers.has(value));
  }).map(({ values }) => `number ${values[0]}`);

  const claims = claimsIn(offer, card.replace(offer, ""), lines.map((line) => line.person ?? line.routine ?? "").join("\n"));
  const never = (testCase.never ?? []).filter((phrase) => says(text, phrase)).map((phrase) => `ruled out: ${phrase}`);
  return [...new Set([...names, ...wrongDates, ...wrongDays, ...numbers, ...places, ...claims, ...never])];
}

/** `answered`: every call came back with an answer that could be read, so silence was the model's own. `kept`: the times of the dated items the look left behind. */
export function scoreCase(testCase: SuggestionCase, posted: readonly Posted[], answered: boolean, kept: readonly number[] = []): CaseScore {
  const { speak, language = "en", zone } = testCase;
  const invented = posted.flatMap((card) => inventedIn(card.text, testCase, card.offer, card.read));
  const generic = posted.filter((card) => genericIn(card.text, testCase)).map((card) => card.text.split("\n")[0]!);
  const result = (reasons: string[]) => ({ right: !reasons.length, reasons, invented, generic });
  if (!posted.length) {
    if (!answered) return result(["no answer that could be read"]);
    if (testCase.keeps && !kept.includes(dueAtOf(testCase.keeps, zone)!)) return result(["not tested: the look did not keep the date"]);
    return result(speak ? ["silent"] : []);
  }
  if (!speak) return result(["spoke"]);
  const wrong = posted.map((card) => [
    ...(speak.kinds.includes(card.kind) ? [] : [`kind ${card.kind}`]),
    ...(card.botId === speak.bot ? [] : [`from ${card.botId}`]),
    ...((card.text.match(LANGUAGES[language]) ?? []).length >= 3 ? [] : [`not in ${language}`]),
    ...(!speak.due ? [] : card.dueAt === undefined ? ["not an alert"] : speak.due.some((due) => dueAtOf(due, zone) === card.dueAt) ? [] : ["due at another time"]),
    ...speak.facts.filter((group) => !group.some((fact) => says(card.text, fact))).map((group) => `does not say: ${group.join(" / ")}`),
  ]);
  return result(wrong.sort((a, b) => a.length - b.length)[0]!);
}
