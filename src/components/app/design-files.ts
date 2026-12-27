// What the design editor makes: the page's next version from its edited artboards, and the files an export saves.
import { serverFetch } from "@/lib/relay-server";
import { APP_THEME_STYLE } from "../../../shared/app-frame/helper";
import { BOT_HTML_CDNS } from "../../../shared/app-frame/csp";
import type { DesignAnswer } from "../../../shared/app-frame/design";

const PIECE = "[data-artboard],[data-note],[data-drawing]";
const GROUP = "[data-page],[data-section]";
/** What lies on the canvas: the artboards, the notes and the drawings. */
const topPieces = (root: ParentNode): Element[] => Array.from(root.querySelectorAll(PIECE)).filter((piece) => !piece.parentElement?.closest(PIECE));
const groupsOf = (root: ParentNode): Element[] => Array.from(root.querySelectorAll(GROUP)).filter((group) => !group.closest("[data-artboard]"));
type Boards = Pick<Extract<DesignAnswer, { what: "boards" }>, "boards" | "groups" | "tweaks">;
const parsed = (html: string): Document => new DOMParser().parseFromString(html, "text/html");

/** The helper, Point and the canvas, in the order buildSrcdoc writes them. */
const APP_SCRIPTS = 3;

/** The bot's own document out of the frame's: without the policy, base, styles and scripts the app put first. */
export function pageOf(srcdoc: string): Document {
  const page = parsed(srcdoc);
  const style = Array.from(page.querySelectorAll("style")).find((element) => element.textContent === APP_THEME_STYLE);
  if (!style) return page;
  const ours: Element[] = [style];
  for (let before = style.previousElementSibling; before && /^(meta|base)$/i.test(before.tagName); before = before.previousElementSibling) ours.push(before);
  let after = style.nextElementSibling;
  for (let count = 0; count < APP_SCRIPTS && after?.tagName === "SCRIPT"; count += 1, after = after.nextElementSibling) ours.push(after);
  for (const element of ours) element.remove();
  return page;
}

/** An artboard's elements and words, which tell whether the page's scripts changed it since it was written. */
function shape(element: Element): string {
  const parts = Array.from(element.childNodes, (node) => (node.nodeType === 3 ? (node.textContent ?? "").replace(/\s+/g, " ").trim() : node.nodeType === 1 ? shape(node as Element) : ""));
  return `${element.tagName.toLowerCase()}(${parts.filter(Boolean).join(",")})`;
}

/** Whether the artboards on screen are the ones in the page's source, so edits can go back into it, scripts and all. */
export function sameBoards(source: Document, { boards: shown, groups }: Pick<Boards, "boards" | "groups">): boolean {
  const written = topPieces(source);
  return written.length > 0 && written.length === shown.length && groupsOf(source).length === groups.length && shown.every((board, index) => {
    const element = parsed(board.html).body.firstElementChild;
    return Boolean(element) && shape(element!) === shape(written[index]!);
  });
}

/** The designs of the page `next` that `was` did not have, or had otherwise, by their place on the canvas. */
export function changedBoards(was: string, next: string): number[] {
  const boards = (srcdoc: string) => topPieces(pageOf(srcdoc)).filter((piece) => piece.hasAttribute("data-artboard"));
  const before = new Set(boards(was).map((board) => board.outerHTML));
  return boards(next).flatMap((board, index) => (before.has(board.outerHTML) ? [] : [index]));
}

/** What holds everything that lies on the canvas. */
function canvasOf(pieces: readonly Element[]): Element {
  let holder = pieces[0]!.parentElement!;
  while (holder.parentElement && (holder.matches(GROUP) || !pieces.every((piece) => holder.contains(piece)))) holder = holder.parentElement;
  return holder;
}

/** The page's source with its canvas as it is now: what lies on it changed in place, gone, or added after the one
 * before, on the page and in the section it is in, and the tweaks as they are set. */
export function withBoards(source: Document, { boards, groups, tweaks }: Boards): string {
  const page = source.cloneNode(true) as Document;
  const written = topPieces(page), rows = groupsOf(page), canvas = canvasOf(written);
  const homes = groups.map((group) => {
    const element = (group.from === null ? null : rows[group.from]) ?? page.createElement(group.kind === "page" ? "div" : "section");
    element.setAttribute(`data-${group.kind}`, group.name);
    return element;
  });
  const homeOf = (element: Element): Element => element.parentElement?.closest(GROUP) ?? canvas;
  groups.forEach((group, index) => {
    const home = (group.in === null ? null : homes[group.in]) ?? canvas;
    if (group.from === null || homeOf(homes[index]!) !== home) home.append(homes[index]!);
  });
  const kept = new Set(boards.map((board) => board.from));
  let before: Element | null = null;
  for (const board of boards) {
    const element = page.importNode(parsed(board.html).body.firstElementChild!, true);
    const home = (board.in === null ? null : homes[board.in]) ?? canvas;
    const old = board.from === null ? null : written[board.from];
    if (old && homeOf(old) === home) old.replaceWith(element);
    else {
      old?.remove();
      if (before && homeOf(before) === home) before.after(element);
      else if (home === canvas && !before && written[0]!.parentElement) written[0]!.before(element);
      else home.append(element);
    }
    before = element;
  }
  written.forEach((element, index) => { if (!kept.has(index)) element.remove(); });
  rows.forEach((element) => { if (!homes.includes(element)) element.remove(); });
  if (tweaks) {
    const sheet = page.querySelector("style[data-tweaks]") ?? page.head.appendChild(page.createElement("style"));
    sheet.setAttribute("data-tweaks", "");
    sheet.textContent = tweaks;
  }
  return `<!DOCTYPE html>${page.documentElement.outerHTML}`;
}

/** The frame's document with the canvas as it is now, to be tried out as it stands. */
export const playable = (srcdoc: string, boards: Boards): string => withBoards(parsed(srcdoc), boards);

/** One artboard as a page of its own: the page's styles and scripts, and nothing else that lies on the canvas. */
export function oneBoard(html: string, index: number): string {
  const page = parsed(html);
  const pieces = topPieces(page);
  const board = pieces.filter((piece) => piece.hasAttribute("data-artboard"))[index];
  for (const piece of pieces) if (piece !== board) piece.remove();
  for (const each of page.querySelectorAll("script[data-tweaks]")) each.remove();
  if (board instanceof HTMLElement) for (const name of ["--artboard-x", "--artboard-y"]) board.style.removeProperty(name);
  return `<!DOCTYPE html>${page.documentElement.outerHTML}`;
}

// ---- fonts -----------------------------------------------------------------------------------------------------

const SHEETS = ["https://fonts.googleapis.com", ...BOT_HTML_CDNS];
const FILES = ["https://fonts.gstatic.com", ...BOT_HTML_CDNS];
const FONT_FILES_MAX = 40;
const from = (address: string, origins: readonly string[]): boolean => {
  try { return origins.includes(new URL(address).origin); } catch { return false; }
};

/** A unicode-range as numbers, since a browser reports U+0-FF for a sheet's U+0000-00FF. */
function rangeKey(range: string): string {
  return range.split(",").map((part) => {
    const [low = "", high] = part.trim().replace(/^u\+/i, "").split("-");
    return `${parseInt(low.replace(/\?/g, "0"), 16)}-${parseInt((high ?? low).replace(/\?/g, "F"), 16)}`;
  }).join();
}

const field = (rule: string, name: string): string => new RegExp(`(?:^|[;{\\s])${name}\\s*:\\s*([^;}]+)`, "i").exec(rule)?.[1]?.trim().replace(/["']/g, "") ?? "";

async function base64(response: Response): Promise<string> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

/** The web fonts a page has loaded, as rules that carry their own files: a picture may fetch nothing.
 * Security: the addresses are the page's word, so only the hosts its own policy lets it load from are asked. */
export async function fontRules({ sheets, faces }: Extract<DesignAnswer, { what: "fonts" }>, get: typeof serverFetch = serverFetch): Promise<string> {
  const wanted = new Set(faces.map((face) => `${face.family}|${face.style}|${rangeKey(face.range || "U+0-10FFFF")}`));
  if (!wanted.size) return "";
  const rules: string[] = [];
  for (const sheet of sheets.filter((address) => from(address, SHEETS))) {
    const text = await get(sheet, { credentials: "omit", referrerPolicy: "no-referrer" }).then((response) => (response.ok ? response.text() : "")).catch(() => "");
    for (const [rule] of text.matchAll(/@font-face\s*\{[^}]*\}/g)) {
      const key = `${field(rule, "font-family")}|${field(rule, "font-style") || "normal"}|${rangeKey(field(rule, "unicode-range") || "U+0-10FFFF")}`;
      const url = /url\(\s*["']?([^"')]+)["']?\s*\)/.exec(rule)?.[1];
      if (!url || !wanted.has(key) || rules.length >= FONT_FILES_MAX) continue;
      const address = new URL(url, sheet).href;
      if (!from(address, FILES)) continue;
      const file = await get(address, { credentials: "omit", referrerPolicy: "no-referrer" }).catch(() => null);
      if (!file?.ok) continue;
      rules.push(rule.replace(/src\s*:[^;}]+/, `src:url(data:font/woff2;base64,${await base64(file)}) format("woff2")`));
    }
  }
  return rules.join("\n");
}

// ---- PDF -------------------------------------------------------------------------------------------------------

export interface PdfPicture {
  /** A data:image/jpeg URL. */
  url: string;
  width: number;
  height: number;
  pixels: { width: number; height: number };
}

/** A PDF with one page for each picture, at the design's own size (a CSS px is 0.75pt). */
export function picturesPdf(pictures: readonly PdfPicture[]): Uint8Array<ArrayBuffer> {
  const encode = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const add = (part: Uint8Array | string) => {
    const bytes = typeof part === "string" ? encode(part) : part;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (id: number, dictionary: string, stream?: Uint8Array) => {
    offsets[id] = length;
    add(`${id} 0 obj\n${stream ? dictionary.replace(/>>$/, `/Length ${stream.length}>>`) : dictionary}\n`);
    if (stream) { add("stream\n"); add(stream); add("\nendstream\n"); }
    add("endobj\n");
  };
  const page = (index: number) => 3 + index * 3;
  add("%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n");
  object(1, "<</Type/Catalog/Pages 2 0 R>>");
  object(2, `<</Type/Pages/Count ${pictures.length}/Kids[${pictures.map((_, index) => `${page(index)} 0 R`).join(" ")}]>>`);
  pictures.forEach((picture, index) => {
    const id = page(index);
    const width = (picture.width * 0.75).toFixed(2), height = (picture.height * 0.75).toFixed(2);
    object(id, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${width} ${height}]/Resources<</XObject<</P ${id + 1} 0 R>>>>/Contents ${id + 2} 0 R>>`);
    object(id + 1, `<</Type/XObject/Subtype/Image/Width ${picture.pixels.width}/Height ${picture.pixels.height}/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode>>`, encode(atob(picture.url.slice(picture.url.indexOf(",") + 1))));
    object(id + 2, "<<>>", encode(`q ${width} 0 0 ${height} 0 0 cm /P Do Q`));
  });
  const start = length, count = 3 + pictures.length * 3;
  add(`xref\n0 ${count}\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`);
  add(`trailer\n<</Size ${count}/Root 1 0 R>>\nstartxref\n${start}\n%%EOF\n`);
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}

const CRC = Uint32Array.from({ length: 256 }, (_, start) => {
  let value = start;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
const crc32 = (bytes: Uint8Array): number => {
  let value = 0xffffffff;
  for (const byte of bytes) value = CRC[(value ^ byte) & 0xff]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
};

/** Files in one .zip, stored as they are: pictures are compressed already. Two of one name get a number. */
export function zipOf(files: ReadonlyArray<{ name: string; data: Uint8Array }>): Blob {
  const taken = new Set<string>();
  const parts: BlobPart[] = [], central: BlobPart[] = [];
  const header = (size: number, fields: ReadonlyArray<[at: number, value: number, bytes: 2 | 4]>) => {
    const view = new DataView(new ArrayBuffer(size));
    for (const [at, value, bytes] of fields) if (bytes === 2) view.setUint16(at, value, true); else view.setUint32(at, value, true);
    return view.buffer;
  };
  let at = 0, listed = 0;
  for (const file of files) {
    let title = file.name;
    for (let copy = 2; taken.has(title); copy += 1) title = file.name.replace(/(\.[^.]*)?$/, (end) => ` ${copy}${end}`);
    taken.add(title);
    const name = new TextEncoder().encode(title), data = Uint8Array.from(file.data), sum = crc32(data);
    // 0x800: names are UTF-8. 0x21 is the first date the format can hold.
    const shared = (from: number): Array<[number, number, 2 | 4]> => [[from, 20, 2], [from + 2, 0x800, 2], [from + 8, 0x21, 2], [from + 10, sum, 4], [from + 14, data.length, 4], [from + 18, data.length, 4], [from + 22, name.length, 2]];
    parts.push(header(30, [[0, 0x04034b50, 4], ...shared(4)]), name, data);
    central.push(header(46, [[0, 0x02014b50, 4], [4, 20, 2], ...shared(6), [42, at, 4]]), name);
    at += 30 + name.length + data.length;
    listed += 46 + name.length;
  }
  return new Blob([...parts, ...central, header(22, [[0, 0x06054b50, 4], [8, files.length, 2], [10, files.length, 2], [12, listed, 4], [16, at, 4]])], { type: "application/zip" });
}

/** A design's name as a file's: no path or reserved characters. */
export function designFileName(name: string, extension: string): string {
  const safe = Array.from(name, (char) => (/[\\/:*?"<>|]/.test(char) || char.charCodeAt(0) < 32 ? " " : char)).join("").replace(/\s+/g, " ").replace(/^[.\s]+/, "").trim().slice(0, 80);
  return `${safe || "design"}.${extension}`;
}

const PICTURE_SIDE = 1600;

/** A picture the person picked, small enough to live inside the page: at most 1600px a side. */
export async function pictureForPage(file: File): Promise<{ src: string; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  const ratio = Math.min(1, PICTURE_SIDE / bitmap.width, PICTURE_SIDE / bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
  canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const webp = canvas.toDataURL("image/webp", 0.85);
  // A browser that cannot write WebP answers with a PNG instead.
  return { src: webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png"), width: canvas.width, height: canvas.height };
}
