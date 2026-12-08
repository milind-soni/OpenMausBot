import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const GUIDE_ROUTES = "## Where a question goes";

/** The most of a docs page about passes on. */
export const ABOUT_PAGE_CHARS = 6_000;

/** Only the guide's table of which docs page answers what. Security invariant: the rest of the guide sends a bot to the
 * data folder's files, and config.json there holds saved keys; about never passes that on. */
export function guideRoutes(guide: string | null): string | null {
  const start = guide?.indexOf(GUIDE_ROUTES) ?? -1;
  if (!guide || start < 0) return null;
  const end = guide.indexOf("\n## ", start + GUIDE_ROUTES.length);
  return guide.slice(start, end < 0 ? undefined : end).trim();
}

const PAGE_NAME = /^[a-z0-9-]+\.md$/;
const ASKING = new Set(["what", "does", "where", "when", "which", "here", "there", "work", "works", "with", "this", "that", "from", "your", "have", "they", "their", "about", "should", "would", "could", "app"]);
/** The routes table's own short names, kept though most short words are not. */
const SHORT = new Set(["cli", "mcp", "vps"]);
const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => (word.length > 3 || SHORT.has(word)) && !ASKING.has(word));
const sameWord = (a: string, b: string) => a === b || a === `${b}s` || b === `${a}s`;
const hits = (wanted: readonly string[], text: string) => {
  const have = words(text);
  return wanted.filter((word) => have.some((one) => sameWord(one, word))).length;
};

function routeRows(routes: string | null): Array<{ asks: string; pages: string[] }> {
  return (routes?.split("\n") ?? []).map((line) => {
    const cells = line.split("|").map((cell) => cell.trim());
    return { asks: cells[1] ?? "", pages: [...(cells[2] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]!).filter((name) => PAGE_NAME.test(name)) };
  }).filter((row) => row.pages.length);
}

const nameHits = (wanted: readonly string[], page: string) => {
  const parts = page.slice(0, -3).split("-");
  return wanted.filter((word) => parts.some((part) => sameWord(part, word))).length;
};

/** The routes table's page for a topic: the row whose words share the most with it, then that row's page whose name
 * shares the most, its first page on a tie. */
export function routePage(routes: string | null, topic: string): string | null {
  const wanted = words(topic);
  let best: { pages: string[]; score: number } | null = null;
  for (const row of routeRows(routes)) {
    const stems = row.pages.map((name) => name.slice(0, -3));
    const score = hits(wanted, row.asks) + wanted.filter((word) => stems.some((stem) => sameWord(stem, word))).length;
    if (score > (best?.score ?? 0)) best = { pages: row.pages, score };
  }
  if (!best) return null;
  return best.pages.reduce((pick, page) => (nameHits(wanted, page) > nameHits(wanted, pick) ? page : pick));
}

/** Every page routePage can return. */
export const routedPages = (routes: string | null): string[] => [...new Set(routeRows(routes).flatMap((row) => row.pages))];

/** Copies the pages about answers from out of `docsDir` into `into`, for an install without the docs folder; returns
 * their names. */
export function shipAboutDocs(guide: string, docsDir: string, into: string): string[] {
  const pages = routedPages(guideRoutes(guide));
  mkdirSync(into, { recursive: true });
  for (const page of pages) copyFileSync(join(docsDir, page), join(into, page));
  return pages;
}

/** Where this install keeps the pages about reads: docs/ beside the bundled server, or the checkout's docs folder. */
export const aboutDocsDir = (serverDir: string): string | undefined =>
  [join(serverDir, "docs"), join(serverDir, "..", "docs")].find((dir) => existsSync(dir));

const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/;

/** A docs page as about passes it on: a link keeps its words, a bare web address goes, and code stays as written. Line
 * endings become \n first, so a CRLF checkout counts and cuts the same as an LF one. */
export function withoutLinks(text: string): string {
  return text.replace(/\r\n?/g, "\n").split(CODE).map((part, index) => index % 2 ? part : part
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<https?:\/\/[^>\s]*>/g, "")
    .replace(/\bhttps?:\/\/[^\s)>\]]*[^\s)>\].,;:!?]/g, "")).join("");
}

/** The opening of a section too long to pass on whole, cut at its last paragraph break within `room`. */
function sectionStart(section: string, room: number): string {
  const head = section.slice(0, room);
  const cut = head.lastIndexOf("\n\n");
  return (cut > 0 ? head.slice(0, cut) : head).trim();
}

/** The parts of a page that answer a topic, in page order and at most `limit` characters: its opening, then the
 * sections that share the most words with the topic. The best section, when too long, gives its opening instead; a long
 * page opening leaves it room when it shares more words with the topic than the opening's first `limit` characters do. */
export function pageParts(text: string, topic: string, limit = ABOUT_PAGE_CHARS): string {
  const [opening = "", ...sections] = withoutLinks(text).split(/\n(?=## )/);
  const wanted = words(topic);
  const ranked = sections.map((section, index) => ({ section, index, score: hits(wanted, section) }))
    .filter((part) => part.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
  const kept: typeof ranked = [];
  const best = ranked[0];
  const room = best && best.score > hits(wanted, opening.slice(0, limit)) ? limit - 1 - Math.min(best.section.length, limit / 2) : limit;
  // Cut at a paragraph break only to leave a section room: an opening that answers best keeps its first `limit`
  // characters, since a long table row would otherwise go back to the paragraph before the table.
  const head = room < limit && opening.length > room ? sectionStart(opening, room) : opening.slice(0, limit);
  let size = head.length;
  // Each kept section costs its length plus the newline that joins it on.
  for (const part of ranked) {
    if (size + 1 + part.section.length > limit) {
      if (kept.length || limit - size < 200) continue;
      part.section = sectionStart(part.section, limit - size - 1);
    }
    kept.push(part);
    size += 1 + part.section.length;
  }
  if (!kept.length && !ranked.length) return withoutLinks(text).slice(0, limit).trim();
  return [head, ...kept.sort((a, b) => a.index - b.index).map((part) => part.section)].join("\n").trim();
}

/** What app_settings about returns: the parts of this version's page that answer the topic and the Settings entries
 * the app ships for it, then how to answer. Never a link: everything it knows is here. */
export function selfHelpAbout(version: string, guide: string | null, features: readonly string[] = [],
  found: { topic?: string; page?: { name: string; text: string }; unshipped?: string; settings?: readonly string[] } = {}): string {
  const page = found.page && found.topic ? pageParts(found.page.text, found.topic) : found.page && withoutLinks(found.page.text).slice(0, ABOUT_PAGE_CHARS).trim();
  const settings = found.settings ?? [];
  const nothing = Boolean(found.topic?.trim()) && !page && !found.unshipped && !settings.length;
  const routes = guideRoutes(guide);
  return [
    ...(page ? [`From this version's page ${found.page!.name}:`, "", page, ""] : []),
    ...(found.unshipped ? [`The docs page for this is ${found.unshipped}; this install does not ship its docs.`, ""] : []),
    ...(settings.length ? ["In Settings:", ...settings.map((line) => `- ${line}`), ""] : []),
    ...(nothing ? [`Nothing in this version's docs or Settings matches ${JSON.stringify(found.topic)}. Call about once more with the words of a row below; if that finds nothing too, say the app's docs do not cover it.`, ""] : []),
    `This is OpenMausBot ${version}.`,
    "Live values come from app_settings get, and engines from list_models; they win over any page. Never open config.json or another file in the data folder; they hold saved keys.",
    "Something not working: app_settings doctor.",
    ...(features.length ? ["", "Turned on here:", ...features.map((line) => `- ${line}`)] : []),
    ...(routes && (nothing || !found.topic) ? ["", routes] : []),
    "",
    nothing ? "Answer only from what this says." : "Answer from this: it is this version's own documentation, so no web page or helper is needed.",
  ].join("\n");
}
