import { t } from "./i18n";
import type { LocaleKey } from "@/locales";

export interface CatalogCard {
  slug: string;
  categories?: string[];
}

export const INLINE_CATEGORY_COUNT = 5;
export const CATEGORY_SECTION_COUNT = 3;
export const CATEGORY_SECTION_SIZE = 4;

/** Categories by how many apps they hold; `keep` ones (an app of OpenMausBot's own lives there) always show inline. */
export function rankCategories(cards: readonly CatalogCard[], inline = INLINE_CATEGORY_COUNT, keep: readonly string[] = []): { inline: string[]; more: string[] } {
  const counts = new Map<string, number>();
  for (const card of cards) for (const category of new Set(card.categories ?? [])) counts.set(category, (counts.get(category) ?? 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
  const kept = keep.filter((name) => ranked.indexOf(name) >= inline);
  const shown = [...ranked.slice(0, Math.max(0, inline - kept.length)), ...kept];
  return { inline: shown, more: ranked.filter((name) => !shown.includes(name)) };
}

/** The catalog's own name for a category a card of OpenMausBot's own asks for by its first word ("marketing" finds
 * "Marketing" or "marketing automation"), or the word itself when the catalog has none. */
export function catalogCategory(cards: readonly CatalogCard[], word: string): string {
  const names = [...new Set(cards.flatMap((card) => card.categories ?? []))];
  const wanted = word.toLowerCase();
  return names.find((name) => name.toLowerCase() === wanted) ?? names.find((name) => name.toLowerCase().startsWith(`${wanted} `)) ?? word;
}

export function inCategory(card: CatalogCard, category: string | null): boolean {
  return category === null || (card.categories ?? []).includes(category);
}

/** A Composio connection the Apps screen lists: an active one, or one whose accounts need attention. */
export function listedConnection(state: { connected?: boolean; accounts?: readonly unknown[] } | undefined): boolean {
  return Boolean(state?.connected || state?.accounts?.length);
}

/** The catalog, plus a card for each connected app it doesn't list, so every connection the header counts has a tile. */
export function withConnectedCards<Card extends CatalogCard>(
  cards: readonly Card[],
  status: Readonly<Record<string, { connected?: boolean; accounts?: readonly unknown[] } | undefined>>,
  cardFor: (slug: string) => Card,
): Card[] {
  const listed = new Set(cards.map((card) => card.slug));
  const missing = Object.keys(status).filter((slug) => !listed.has(slug) && listedConnection(status[slug])).sort();
  return missing.length ? [...cards, ...missing.map(cardFor)] : [...cards];
}

export type CatalogSection<Card> =
  | { kind: "connected"; cards: Card[] }
  | { kind: "category"; category: string; cards: Card[]; more: boolean }
  | { kind: "all"; cards: Card[] };

export function catalogSections<Card extends CatalogCard>(
  cards: readonly Card[],
  isConnected: (slug: string) => boolean,
  categories: readonly string[],
): CatalogSection<Card>[] {
  const sections: CatalogSection<Card>[] = [];
  const connected = cards.filter((card) => isConnected(card.slug));
  if (connected.length) sections.push({ kind: "connected", cards: connected });
  for (const category of categories.slice(0, CATEGORY_SECTION_COUNT)) {
    const open = cards.filter((card) => !isConnected(card.slug) && inCategory(card, category));
    if (open.length) sections.push({ kind: "category", category, cards: open.slice(0, CATEGORY_SECTION_SIZE), more: open.length > CATEGORY_SECTION_SIZE });
  }
  sections.push({ kind: "all", cards: cards.filter((card) => !isConnected(card.slug)) });
  return sections;
}

// Catalog categories and blurbs come in English; the known ones show in the app's language.
const APP_CATEGORY_COPY: Record<string, string> = {
  productivity: "productivity",
  "developer tools": "developerTools",
  communication: "communication",
  files: "files",
  "sales and crm": "salesCrm",
  design: "design",
  marketing: "marketing",
  analytics: "analytics",
  social: "social",
};

const CONNECTOR_COPY: Record<string, string> = {
  "google calendar": "googleCalendar",
  "google sheets": "googleSheets",
  "google docs": "googleDocs",
  notion: "notion",
  github: "github",
  linear: "linear",
  sentry: "sentry",
  jira: "jira",
  slack: "slack",
  gmail: "gmail",
  discord: "discord",
  "google drive": "googleDrive",
  posthog: "posthog",
  "x (twitter)": "xTwitter",
  reddit: "reddit",
  zapier: "zapier",
  hubspot: "hubspot",
  salesforce: "salesforce",
  asana: "asana",
  trello: "trello",
  dropbox: "dropbox",
  airtable: "airtable",
  figma: "figma",
  stripe: "stripe",
};

export function appCategoryLabel(name: string): string {
  const id = APP_CATEGORY_COPY[name.trim().toLowerCase()];
  return id ? t(`apps.category.${id}` as LocaleKey) : name.charAt(0).toUpperCase() + name.slice(1);
}

export function connectorDescription(card: { label: string; blurb: string }): string {
  const id = CONNECTOR_COPY[card.label.trim().toLowerCase()];
  return id ? t(`apps.catalog.${id}.blurb` as LocaleKey) : card.blurb;
}
