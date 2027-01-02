import { extname, posix } from "node:path";

import { decodeXml } from "./icloud-calendar/xml.ts";
import { listZipSync, readZipMemberSync, type ZipMember } from "./zip-archive.ts";

/** Security: the most one part is read and unpacked, whatever it declares, so a crafted file cannot hold the server up. */
const PART_LIMITS = { compressedBytes: 128 * 1024, bytes: 4 * 1024 * 1024 };
/** Security: the most all Office files in one message may cost together, counted in bytes read or unpacked. */
export const OFFICE_MESSAGE_MAX_BYTES = 12 * 1024 * 1024;
/** Security: what every part read costs at least, so one that holds or declares nothing cannot be read without end. */
const PART_MIN_BYTES = 4 * 1024;
const MAX_ENTRIES = 5_000;
const DIRECTORY_MAX_BYTES = 1024 * 1024;
/** What each listed entry costs: the size of a directory record without its name. */
const ENTRY_BYTES = 46;

const NOT_READ = "[text not read]";

/** `cut` turns true once anything the file holds was left out for size or could not be read. Part names are
 * case-insensitive (ECMA-376 part 2), so `names` and `read` have them in lower case. */
interface Package {
  names: ReadonlySet<string>;
  cut: boolean;
  room: number;
  read(name: string): string;
}

function openPackage(path: string, room: number, work: { left: number }): Package {
  if (work.left <= 0) throw new Error("the message's budget is spent");
  const { total, records } = listZipSync(path, { maxEntries: MAX_ENTRIES, maxDirectoryBytes: DIRECTORY_MAX_BYTES });
  work.left -= records.length * ENTRY_BYTES;
  const members = new Map<string, ZipMember | null>(records.map(({ name, member }) => [name.toLowerCase(), member]));
  return {
    names: new Set(members.keys()),
    cut: total > records.length,
    room,
    read(name) {
      const member = members.get(name);
      // The declared size bounds what a compressed part unpacks to, and says nothing about a stored one.
      const cost = member ? Math.max(
        PART_MIN_BYTES,
        Math.min(member.compressedBytes, PART_LIMITS.compressedBytes),
        member.compression === 8 ? Math.min(member.uncompressedBytes, PART_LIMITS.bytes) : 0,
      ) : 0;
      if (!member || cost > work.left) {
        this.cut = true;
        return "";
      }
      work.left -= cost;
      if (member.compressedBytes > PART_LIMITS.compressedBytes) this.cut = true;
      try {
        return new TextDecoder().decode(readZipMemberSync(path, member, PART_LIMITS));
      } catch {
        this.cut = true;
        return "";
      }
    },
  };
}

/** A run of text, whose `tag` and `name` are empty, or a tag, whose `text` is. */
interface Token { text: string; tag: string; name: string; opens: boolean; closes: boolean }

/** Security: linear on any input, because `<` never occurs inside a tag. A document type is skipped, so an entity it
 * defines is never expanded or fetched. */
const TOKEN = /<((?:[^<>"']|"[^"<]*"|'[^'<]*')*)>|([^<]+)/g;
const XML_ATTRIBUTE = /\s([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const LOCAL_NAME = /^\/?(?:[^\s:/]+:)?([^\s/]*)/;

function* tokens(xml: string): Generator<Token> {
  for (const [, tag, text] of xml.matchAll(TOKEN)) {
    if (text !== undefined) yield { text: decodeXml(text), tag: "", name: "", opens: false, closes: false };
    else if (tag) {
      const normalized = tag.replace(XML_ATTRIBUTE, (_, key, double, single) => ` ${key}="${double ?? single.replaceAll('"', "&quot;")}"`);
      yield { text: "", tag: normalized, name: LOCAL_NAME.exec(tag)![1]!, opens: tag[0] !== "/" && !tag.endsWith("/"), closes: tag[0] === "/" };
    }
  }
}

const attribute = (tag: string, pattern: RegExp) => decodeXml(pattern.exec(tag)?.[1] ?? "");
const BARE_TAB = /^(?:[^\s:/]+:)?tab\s*\/?$/;

/** The words of a Word or PowerPoint part: a line per paragraph and table row, with tabs between a row's cells. */
function paragraphs(xml: string, room: number): string {
  let out = "", inText = false, inFallback = false, cells = 0;
  for (const { text, tag, name, opens, closes } of tokens(xml)) {
    if (out.length > room) break;
    // A text box is written twice, the second time for old readers.
    if (name === "Fallback") inFallback = opens;
    if (inFallback) continue;
    if (inText) out += text;
    if (name === "t") inText = opens;
    else if (name === "tc") {
      cells = Math.max(0, cells + (opens ? 1 : closes ? -1 : 0));
      if (closes) out += "\t";
    } else if (closes) {
      if (name === "p") out += cells ? " " : "\n";
      else if (name === "tr") out += "\n";
    } else if (name === "tab" && BARE_TAB.test(tag)) out += "\t";
    else if (name === "br" || name === "cr") out += "\n";
    else if (name === "noBreakHyphen") out += "-";
  }
  return out;
}

function word(file: Package): string {
  const main = [...file.names].find((name) => /^word\/document\d*\.xml$/.test(name));
  if (!main) throw new Error("not a Word document");
  const notes = ["word/footnotes.xml", "word/endnotes.xml"].filter((name) => file.names.has(name));
  return [main, ...notes].map((name) => paragraphs(file.read(name), file.room)).join("\n");
}

/** The parts the main part `xml` lists as `element`, in its order, with the names it gives them. Security: a target is
 * resolved once, not each time it is listed. */
function listedParts(file: Package, folder: string, main: string, xml: string, element: string): Array<{ label: string; part: string }> {
  const targets = new Map<string, string>();
  for (const { name, tag } of tokens(file.read(`${folder}/_rels/${main}.rels`))) {
    if (name !== "Relationship") continue;
    const target = attribute(tag, /\sTarget="([^"]*)"/);
    const part = (target.startsWith("/") ? target.slice(1) : posix.join(folder, target)).toLowerCase();
    targets.set(attribute(tag, /\sId="([^"]*)"/), part);
  }
  const parts: Array<{ label: string; part: string }> = [];
  for (const { name, tag, closes } of tokens(xml)) {
    if (name !== element || closes) continue;
    parts.push({ label: attribute(tag, /\sname="([^"]*)"/), part: targets.get(attribute(tag, /\s[^\s:="]+:id="([^"]*)"/)) ?? "" });
  }
  return parts;
}

function mainPart(file: Package, name: string): string {
  if (!file.names.has(name)) throw new Error(`no ${name}`);
  return file.read(name);
}

/** Each part's text under its heading, or nothing when no part holds any. */
function headed(file: Package, parts: Array<{ heading: string; part: string }>, textOf: (xml: string) => string): string {
  let out = "", found = false;
  for (const { heading, part } of parts) {
    if (out.length > file.room) break;
    const text = textOf(file.read(part));
    found ||= text.trim() !== "";
    out += `${heading}\n${text}\n`;
  }
  return found ? out : "";
}

function slides(file: Package): string {
  const listed = listedParts(file, "ppt", "presentation.xml", mainPart(file, "ppt/presentation.xml"), "sldId");
  return headed(file, listed.map(({ part }, index) => ({ heading: `Slide ${index + 1}`, part })), (xml) => paragraphs(xml, file.room));
}

const oneLine = (text: string) => text.replace(/[\t\r\n]+/g, " ");

/** Security: put on one line here, because any number of cells may show the same string. */
function sharedStrings(xml: string): string[] {
  const strings: string[] = [];
  let current = "", inText = false, inPhonetic = false;
  for (const { text, name, opens } of tokens(xml)) {
    if (inText && !inPhonetic) current += text;
    if (name === "t") inText = opens;
    else if (name === "rPh") inPhonetic = opens;
    else if (name === "si" && !opens) {
      strings.push(oneLine(current));
      current = "";
    }
  }
  return strings;
}

/** How a cell style shows its number, when that is not as the plain number. */
type Show = (value: number) => string;

/** ECMA-376 part 1, 18.8.30: the number formats every reader knows by id, 27-36 and 50-58 being East Asian dates. */
function builtInFormat(id: number): string {
  if (id === 9 || id === 10) return "0%";
  if ((id >= 18 && id <= 21) || id === 45) return "h:mm:ss";
  if (id === 47) return "mm:ss.0";
  if (id === 46) return "[h]:mm:ss";
  return (id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58) ? "yyyy" : "";
}

/** Excel counts days from 1900, or from 1904 in a workbook made on an old Mac; 2958466 is the year 10000. */
const DAYS_END = 2_958_466;

/** The date and time of day, its seconds with as many `decimals`, or the time alone for less than a day. */
function dateText(days: number, from1904: boolean, decimals: number): string {
  const serial = days + (from1904 ? 1462 : 0);
  if (!(days >= 0 && serial < DAYS_END)) return String(days);
  const seconds = (serial - 25_569) * 86_400, scale = 10 ** decimals;
  // LibreOffice never rounds a fraction up into the next second. The stored day is exact to about a microsecond only.
  const ticks = decimals ? Math.min(Math.round(seconds * scale), Math.floor(seconds + 1e-5) * scale + scale - 1) : Math.round(seconds);
  const [date, time] = new Date(ticks * (1000 / scale)).toISOString().slice(0, decimals ? 20 + decimals : 19).split("T") as [string, string];
  if (days < 1) return time;
  return time === "00:00:00" ? date : `${date} ${time}`;
}

/** A length of time in `units` of so many seconds, the first of which counts on past its usual end. */
function elapsedText(days: number, units: number[], decimals: number): string {
  if (!(Math.abs(days) < DAYS_END)) return String(days);
  const scale = 10 ** decimals, ticks = Math.round(Math.abs(days) * 86_400 * scale), seconds = Math.floor(ticks / scale);
  const shown = units.map((unit, index) => index ? String(Math.floor(seconds / unit) % 60).padStart(2, "0") : Math.floor(seconds / unit));
  const fraction = decimals ? `.${String(ticks % scale).padStart(decimals, "0")}` : "";
  return `${days < 0 && ticks ? "-" : ""}${shown.join(":")}${fraction}`;
}

/** Excel reads an `m` as minutes only right after hours or right before seconds, and `mmm` always as a month. */
const MINUTES = /h[^ymdhs]*mm?(?!m)|mm?(?=[^ymdhs]*s)/g;

/** Only dates, times, lengths of time (`[h]:mm`) and percentages; any other format leaves the plain number. Security: the
 * code is read here once, not for each cell. */
function showAs(code: string, from1904: boolean): Show | undefined {
  // The first section is the one for positive numbers.
  const format = code.toLowerCase().replace(/"[^"]*"|\\./g, "").split(";", 1)[0]!;
  // Excel shows thousandths of a second at most.
  const decimals = /s\]?\.(0{1,3})/.exec(format)?.[1]!.length ?? 0;
  const elapsed = /\[([hms])\1*\]/.exec(format);
  if (elapsed) {
    const units = [3600, 60, 1].slice("hms".indexOf(elapsed[1]!), format.includes("s") ? 3 : format.includes("m") ? 2 : 1);
    return (value) => elapsedText(value, units, decimals);
  }
  const plain = format.replace(/\[[^[\]]*\]|am\/pm/g, "");
  if (/[ymdhs]/.test(plain)) {
    if (/[ymd]/.test(plain.replace(MINUTES, ""))) return (value) => dateText(value, from1904, decimals);
    // Units the format does not show are left out while they are zero: `mm:ss.00` gives 00:58.41.
    const unshown = !decimals || plain.includes("h") ? "" : plain.includes("m") ? /^00:/ : /^00:(?:00:)?/;
    return (value) => value < 0 || value >= DAYS_END ? elapsedText(value, [3600, 60, 1], decimals) : dateText(value % 1, false, decimals).replace(unshown, "");
  }
  return plain.includes("%") ? (value) => `${Number((value * 100).toPrecision(15))}%` : undefined;
}

function cellStyles(xml: string, from1904: boolean): Array<Show | undefined> {
  const custom = new Map<number, Show | undefined>(), styles: Array<Show | undefined> = [];
  let inCells = false;
  for (const { name, tag, opens, closes } of tokens(xml)) {
    if (name === "cellXfs") inCells = opens;
    if (closes) continue;
    const id = Number(attribute(tag, /\snumFmtId="(\d+)"/));
    if (name === "numFmt") custom.set(id, showAs(attribute(tag, /\sformatCode="([^"]*)"/), from1904));
    else if (inCells && name === "xf") styles.push(custom.has(id) ? custom.get(id) : showAs(builtInFormat(id), from1904));
  }
  return styles;
}

const columnOf = (letters: string) => [...letters].reduce((column, letter) => column * 26 + letter.charCodeAt(0) - 64, 0) - 1;

/** A sheet's rows as tab-separated values, each cell in its own column. */
function sheetRows(xml: string, room: number, show: (cell: { type: string; style: number; value: string }) => string): string {
  let out = "", line = "", tabs = 0, at = -1, cell = "", value = "", formula = "", inside = "", phonetic = false;
  for (const { text, tag, name, opens, closes } of tokens(xml)) {
    if (out.length + line.length > room) break;
    if (name === "rPh") phonetic = opens;
    if (phonetic) continue;
    if (inside === "f") formula += text;
    else if (inside) value += text;
    if (name === "v" || name === "t" || name === "f") inside = opens ? name : "";
    else if (name === "c" && !closes) {
      // A cell need not say where it is; it then follows the one before.
      const letters = /\sr="([A-Z]{1,3})\d/.exec(tag)?.[1];
      at = letters ? columnOf(letters) : at + 1;
      cell = tag;
    } else if (name === "c" && closes) {
      const shown = value ? show({ type: attribute(cell, /\st="([^"]*)"/), style: Number(attribute(cell, /\ss="(\d+)"/)), value }) : formula && `=${formula}`;
      // Security: a second `</c>` finds nothing here to show again.
      cell = value = formula = "";
      if (!shown) continue;
      const missing = Math.max(at - tabs, 0);
      line += "\t".repeat(missing) + oneLine(shown);
      tabs += missing;
    } else if (name === "row" && closes) {
      if (line) out += `${line}\n`;
      line = "";
      tabs = 0;
      at = -1;
    }
  }
  return out + line;
}

function workbook(file: Package): string {
  const main = mainPart(file, "xl/workbook.xml"), sheets = listedParts(file, "xl", "workbook.xml", main, "sheet");
  const optional = (name: string) => file.names.has(name) ? file.read(name) : "";
  let from1904 = false;
  for (const { name, tag } of tokens(main)) if (name === "workbookPr") from1904 = /\sdate1904="(?:1|true)"/.test(tag);
  const strings = sharedStrings(optional("xl/sharedstrings.xml")), styles = cellStyles(optional("xl/styles.xml"), from1904);
  return headed(file, sheets.map(({ label, part }) => ({ heading: `Sheet: ${label}`, part })), (xml) => sheetRows(xml, file.room, ({ type, style, value }) => {
    if (type === "s") return strings[Number(value)] ?? NOT_READ;
    if (type === "b") return value === "1" ? "TRUE" : "FALSE";
    const show = type === "" || type === "n" ? styles[style] : undefined;
    return show && Number.isFinite(Number(value)) ? show(Number(value)) : value;
  }));
}

const READERS: Readonly<Record<string, (file: Package) => string>> = { ".docx": word, ".xlsx": workbook, ".pptx": slides };

/** The words and cell values of a .docx, .xlsx or .pptx, at most `room` characters; `truncated` says something was left
 * out. Throws for a file that is not one, such as one locked with a password. */
export function officeText(path: string, room: number, work: { left: number }): { text: string; truncated: boolean } {
  const file = openPackage(path, room, work);
  const text = READERS[extname(path)]!(file);
  return { text: text.slice(0, room), truncated: file.cut || text.length > room };
}
