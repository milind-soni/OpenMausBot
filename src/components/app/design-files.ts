// What the design editor makes: the page's next version from its edited artboards, and the files an export saves.
import { APP_THEME_STYLE } from "../../../shared/app-frame/helper";
import { BOT_HTML_CDNS } from "../../../shared/app-frame/csp";
import type { DesignAnswer, DesignBoard } from "../../../shared/app-frame/design";

const topBoards = (root: ParentNode): Element[] => Array.from(root.querySelectorAll("[data-artboard]")).filter((board) => !board.parentElement?.closest("[data-artboard]"));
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
export function sameBoards(source: Document, shown: readonly DesignBoard[]): boolean {
  const written = topBoards(source);
  return written.length > 0 && written.length === shown.length && shown.every((board, index) => {
    const element = parsed(board.html).body.firstElementChild;
    return Boolean(element) && shape(element!) === shape(written[index]!);
  });
}

/** The page's source with its artboards as they are now: changed in place, gone, or added after the one before. */
export function withBoards(source: Document, boards: readonly DesignBoard[]): string {
  const page = source.cloneNode(true) as Document;
  const written = topBoards(page);
  const kept = new Set(boards.map((board) => board.from));
  let before: Element | null = null;
  for (const board of boards) {
    const element = page.importNode(parsed(board.html).body.firstElementChild!, true);
    const old = board.from === null ? null : written[board.from];
    if (old) old.replaceWith(element);
    else if (before) before.after(element);
    else written[0]!.before(element);
    before = element;
  }
  written.forEach((element, index) => { if (!kept.has(index)) element.remove(); });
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
export async function fontRules({ sheets, faces }: Extract<DesignAnswer, { what: "fonts" }>, get: typeof fetch = (...args) => fetch(...args)): Promise<string> {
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
