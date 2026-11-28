export interface NotionPageSummary {
  id: string;
  title: string;
  icon?: string;
  url?: string;
  lastEditedTime?: string;
}

export interface NotionRichTextSegment {
  text: string;
  href?: string;
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  code?: boolean;
}

export type NotionBlockType =
  | "paragraph"
  | "heading_1"
  | "heading_2"
  | "heading_3"
  | "bulleted_list_item"
  | "numbered_list_item"
  | "to_do"
  | "toggle"
  | "quote"
  | "callout"
  | "code"
  | "divider"
  | "bookmark"
  | "image"
  | "child_page"
  | "child_database"
  | "table"
  | "table_row"
  | "column_list"
  | "column"
  | "synced_block"
  | "unsupported";

export interface NotionBlock {
  id: string;
  type: NotionBlockType;
  richText: NotionRichTextSegment[];
  checked?: boolean;
  language?: string;
  icon?: string;
  url?: string;
  caption?: NotionRichTextSegment[];
  cells?: NotionRichTextSegment[][];
  children?: NotionBlock[];
}

export interface NotionPageContent {
  id: string;
  title: string;
  icon?: string;
  url?: string;
  lastEditedTime?: string;
  blocks: NotionBlock[];
  truncated?: boolean;
}

export interface PinnedNotionSelection {
  pageId: string;
  accountId?: string;
}

const HYPHENATED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPACT_UUID = /^[0-9a-f]{32}$/i;
const TRAILING_COMPACT_ID = /([0-9a-f]{32})$/i;
const TRAILING_HYPHENATED_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function formatNotionUuid(hex32: string): string {
  const clean = hex32.toLowerCase();
  return `${clean.slice(0, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}-${clean.slice(16, 20)}-${clean.slice(20)}`;
}

export function normalizeNotionPageId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (HYPHENATED_UUID.test(trimmed)) return trimmed.toLowerCase();
  if (COMPACT_UUID.test(trimmed)) return formatNotionUuid(trimmed);

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (!/(^|\.)notion\.(so|site)$/i.test(parsed.hostname)) return null;
    const segments = parsed.pathname.split("/").filter(Boolean);
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i]!;
      const hyphenMatch = TRAILING_HYPHENATED_ID.exec(seg);
      if (hyphenMatch) return hyphenMatch[1]!.toLowerCase();
      const compactMatch = TRAILING_COMPACT_ID.exec(seg);
      if (compactMatch) return formatNotionUuid(compactMatch[1]!);
    }
    const pageParam = parsed.searchParams.get("p");
    if (pageParam && COMPACT_UUID.test(pageParam)) return formatNotionUuid(pageParam);
    return null;
  } catch {
    return null;
  }
}

export function safeNotionExternalUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
