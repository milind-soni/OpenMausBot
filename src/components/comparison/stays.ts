export const fields = ["stay", "arrival", "departure", "guests", "currency", "base", "fees", "quoted", "source"] as const;
export type Field = (typeof fields)[number];
export type Quote = Record<Field, string>;
export const MAX_STAYS = 12;
export const columns = "Stay | Check-in | Check-out | Guests | Currency | Base | Fees | Total | Source";
export const emptyQuote = (): Quote => ({ stay: "", arrival: "", departure: "", guests: "", currency: "", base: "", fees: "", quoted: "", source: "" });

function cells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim().replace(/^\*\*(.+)\*\*$/, "$1").trim());
}

export const editFields = ["stay", "base", "fees", "quoted", "source", "arrival", "departure", "guests", "currency"] as const;
const header = cells(columns).join("|").toLowerCase();
const unknown = /^(?:unknown|n\/a|not shown|not provided|missing|unclear|\?|[-–—])$/i;
const unsafe = /[\u202A-\u202E\u2066-\u2069\u200B-\u200F]/u;
export type Input = { kind: "imported" | "manual" | "unreadable"; quotes: Quote[] };

export function blank(): Input {
  return { kind: "manual", quotes: [emptyQuote(), emptyQuote()] };
}

export function importQuotes(text: string): Input | undefined {
  if (text.length > 40000 || !/\bstay\b|\bstays\b|\bhotel\b|\blodging\b/i.test(text)) return;
  const lines = text.split(/\r?\n/);
  const tables = lines.filter((line) => line.includes("|") && cells(line).join("|").toLowerCase() === header);
  const fallback: Input = { ...blank(), kind: "unreadable" };
  if (!tables.length) return /stay comparison|(?:fees?|taxes|nightly)\b/i.test(text) && /\d|\|/.test(text) ? fallback : undefined;
  if (tables.length !== 1) return fallback;
  const start = lines.indexOf(tables[0]!) + 1;
  const divider = cells(lines[start] ?? "");
  if (divider.length !== fields.length || !divider.every((cell) => /^:?-+:?$/.test(cell))) return fallback;
  const quotes: Quote[] = [];
  let ended = false;
  for (const line of lines.slice(start + 1)) {
    if (!line.includes("|")) { ended = true; continue; }
    if (ended) return fallback;
    const values = cells(line);
    if (values.length !== fields.length || quotes.length >= MAX_STAYS || values.some((cell) => cell.length > 240 || unsafe.test(cell))) return fallback;
    const quote = emptyQuote();
    for (const [i, key] of fields.entries()) {
      const value = values[i]!;
      quote[key] = unknown.test(value) ? "" : value;
    }
    quote.currency = quote.currency.toUpperCase();
    quotes.push(quote);
  }
  return quotes.length >= 2 ? { kind: "imported", quotes } : fallback;
}

const currencies = new Set(("AED ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW ZWG").split(" "));
const units = (code: string) => /^(BHD|IQD|JOD|KWD|LYD|OMR|TND)$/.test(code) ? 3
  : /^(BIF|CLP|DJF|GNF|ISK|JPY|KMF|KRW|PYG|RWF|UGX|VND|VUV|XAF|XOF|XPF)$/.test(code) ? 0 : 2;

function amount(raw: string, digits: number) {
  const match = /^(\d{1,10})(?:[.,](\d{1,3}))?$/.exec(raw.trim());
  if (!match || (match[2]?.length ?? 0) > digits || (match[2]?.length === 3 && raw.includes(","))) return;
  return Number(match[1]) * 10 ** digits + Number((match[2] ?? "").padEnd(digits, "0"));
}

function day(raw: string) {
  if (!/^\d{4}-\d\d-\d\d$/.test(raw)) return false;
  const date = new Date(raw + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === raw;
}

export type Issue = "name" | "date" | "people" | "code" | "cost" | "mismatch" | "conflict" | "repeat" | "evidence" | "count";
type Problem = { ok: false; issue: Issue; index: number };
export interface Price { name: string; total: number; each: number; index: number }
export interface Ranking {
  ok: true;
  sorted: Price[];
  winners: Price[];
  saving: number;
  currency: string;
  guests: number;
  dates: string;
  splitRemainder: number;
}

export function compare(quotes: readonly Quote[], requireSource: boolean): Ranking | Problem {
  const first = quotes[0];
  if (!first || quotes.length < 2 || quotes.length > MAX_STAYS) return { ok: false, issue: "count", index: 0 };
  const seen = new Set<string>();
  const sorted: Price[] = [];
  for (const [index, row] of quotes.entries()) {
    const issue = (reason: Issue): Problem => ({ ok: false, issue: reason, index });
    const name = row.stay.trim();
    if (!name || name.length > 60 || unknown.test(name) || unsafe.test(name) || /[|\r\n]/.test(name)) return issue("name");
    if (seen.has(name.toLowerCase())) return issue("repeat");
    seen.add(name.toLowerCase());
    if (!day(row.arrival) || !day(row.departure) || row.departure <= row.arrival) return issue("date");
    if (!/^[1-9]\d?$/.test(row.guests)) return issue("people");
    if (!currencies.has(row.currency)) return issue("code");
    if (row.arrival !== first.arrival || row.departure !== first.departure || row.guests !== first.guests || row.currency !== first.currency) return issue("conflict");
    const digits = units(row.currency);
    const base = amount(row.base, digits), fees = amount(row.fees, digits);
    if (base === undefined || fees === undefined || base + fees === 0) return issue("cost");
    const total = base + fees;
    if (row.quoted.trim() && amount(row.quoted, digits) !== total) return issue("mismatch");
    if (requireSource && (!row.source.trim() || unknown.test(row.source.trim()))) return issue("evidence");
    sorted.push({ name, total, index, each: Math.floor(total / Number(row.guests)) });
  }
  sorted.sort((a, b) => a.total - b.total);
  const best = sorted[0]!.total;
  const winners = sorted.filter((price) => price.total === best);
  return { ok: true, sorted, winners, currency: first.currency, saving: sorted[1]!.total - best,
    guests: Number(first.guests), dates: first.arrival + " – " + first.departure, splitRemainder: best % Number(first.guests) };
}

export function money(currency: string, value: number) {
  const digits = units(currency);
  const display = (value / 10 ** digits).toFixed(digits);
  const [whole, fraction] = display.split(".");
  return currency + " " + whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction && Number(fraction) ? "." + fraction : "");
}

export function revisedTable(quotes: readonly Quote[], label: string) {
  const rows = quotes.map((quote, index) => fields.map((key) => {
    if (key === "source") return label + " " + (index + 1);
    return quote[key].trim() || "?";
  }).join(" | "));
  return [columns, fields.map(() => "---").join(" | "), ...rows].map((row) => "| " + row + " |").join("\n");
}
