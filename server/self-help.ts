export const DOCS_SITE = "https://docs.openmausbot.com";
export const DOCS_INDEX = `${DOCS_SITE}/llms.txt`;
const REPO = "https://github.com/milind-soni/OpenMausBot";

export const versionDocs = (version: string) => `${REPO}/tree/v${version}/docs`;

/** One docs page as Markdown, at the address the docs site serves it. */
export const docsPageMarkdown = (slug: string) => `${DOCS_SITE}/llms.mdx/docs/${slug}/content.md`;

const GUIDE_ROUTES = "## Where a question goes";

/** Only the guide's table of which docs page answers what. Security invariant: the rest of the guide sends a bot to the
 * data folder's files, and config.json there holds saved keys; about never passes that on. */
export function guideRoutes(guide: string | null): string | null {
  const start = guide?.indexOf(GUIDE_ROUTES) ?? -1;
  if (!guide || start < 0) return null;
  const end = guide.indexOf("\n## ", start + GUIDE_ROUTES.length);
  return guide.slice(start, end < 0 ? undefined : end).trim();
}

const PAGE_NAME = /^[a-z0-9-]+\.md$/;
const ASKING = new Set(["what", "does", "where", "when", "which", "here", "there", "work", "works", "with", "this", "that", "from", "your", "have", "they", "their", "about", "should", "would", "could"]);
const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 3 && !ASKING.has(word));

/** The routes table's page for a topic: the row whose words share the most with it, its first page. */
export function routePage(routes: string | null, topic: string): string | null {
  const wanted = words(topic);
  let best: { page: string; score: number } | null = null;
  for (const line of routes?.split("\n") ?? []) {
    const cells = line.split("|").map((cell) => cell.trim());
    const pages = [...(cells[2] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]!).filter((name) => PAGE_NAME.test(name));
    if (!pages.length) continue;
    const row = new Set(words(`${cells[1]} ${pages.join(" ")}`));
    const score = wanted.filter((word) => row.has(word) || [...row].some((one) => one.startsWith(word) || word.startsWith(one))).length;
    if (score > (best?.score ?? 0)) best = { page: pages[0]!, score };
  }
  return best?.page ?? null;
}

/** What app_settings about returns: this version's page for the topic when there is one, where this version is documented,
 * then which docs page answers what. `page.text` is that page as this install has it; null when it ships without docs. */
export function selfHelpAbout(version: string, guide: string | null, features: readonly string[] = [], page?: { name: string; text: string | null }): string {
  const routes = guideRoutes(guide);
  const found = page ? (page.text
    ? [`This version's page ${page.name}; answer from it:`, "", page.text.trim(), "", "---"]
    : [`The page for this is ${page.name}: ${REPO}/blob/v${version}/docs/${page.name} for this version. Read it before answering.`]) : [];
  return [
    ...found,
    `This is OpenMausBot ${version}.`,
    `Docs for exactly this version: ${versionDocs(version)} (a page: ${REPO}/blob/v${version}/docs/<page>.md). A build newer than the last release is documented on main.`,
    `The docs site, newest release: ${DOCS_INDEX} lists every page; ${docsPageMarkdown("<page>")} is one page as Markdown (a page in a section: <section>/<page>).`,
    "Live values come from app_settings find and get, and engines from list_models; they win over any page.",
    "A setting they do not have is not available to you: say so and name the docs page. Never open config.json or another file in the data folder; they hold saved keys.",
    "Something not working: app_settings doctor.",
    ...(features.length ? ["", "Turned on here:", ...features.map((line) => `- ${line}`)] : []),
    ...(routes ? ["", routes] : []),
  ].join("\n");
}
