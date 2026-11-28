import {
  callConnectorTool,
  getConnectorAccounts,
  getPluginState,
  setPluginState,
  type UiPluginConnectorAccountsResult,
} from "../../sdk/index.ts";
import {
  safeNotionExternalUrl,
  type NotionBlock,
  type NotionBlockType,
  type NotionPageContent,
  type NotionPageSummary,
  type NotionRichTextSegment,
  type PinnedNotionSelection,
} from "./notion-types.ts";

export const NOTION_SEARCH_TOOL = "NOTION_SEARCH_NOTION_PAGE";
export const NOTION_FETCH_ROW_TOOL = "NOTION_FETCH_ROW";
export const NOTION_RETRIEVE_PAGE_TOOL = "NOTION_RETRIEVE_PAGE";
export const NOTION_FETCH_BLOCKS_TOOL = "NOTION_FETCH_BLOCK_CONTENTS";

const SELECTION_STATE_KEY = "selection";
const MAX_BLOCKS = 200;
const MAX_PAGES_PER_BLOCK = 6;
const MAX_DEPTH = 3;
const CHILD_CONCURRENCY = 4;

const CONTAINER_TYPES = new Set<string>([
  "bulleted_list_item",
  "numbered_list_item",
  "to_do",
  "toggle",
  "quote",
  "callout",
  "table",
  "column_list",
  "column",
  "synced_block",
]);

const KNOWN_BLOCK_TYPES = new Set<NotionBlockType>([
  "paragraph",
  "heading_1",
  "heading_2",
  "heading_3",
  "bulleted_list_item",
  "numbered_list_item",
  "to_do",
  "toggle",
  "quote",
  "callout",
  "code",
  "divider",
  "bookmark",
  "image",
  "child_page",
  "child_database",
  "table",
  "table_row",
  "column_list",
  "column",
  "synced_block",
]);

export interface NotionConnectorClient {
  accounts(): Promise<UiPluginConnectorAccountsResult>;
  call(tool: string, args: Record<string, unknown>, accountId?: string): Promise<unknown>;
}

const defaultClient: NotionConnectorClient = {
  accounts: () => getConnectorAccounts("notion"),
  call: async (tool, args, accountId) => {
    const res = await callConnectorTool({
      app: "notion",
      tool,
      arguments: args,
      ...(accountId && accountId !== "default" ? { accountId } : {}),
    });
    return res.data;
  },
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function unwrapResponseData(data: unknown): Record<string, unknown> | undefined {
  const top = record(data);
  if (!top) return undefined;
  return record(top.response_data) ?? top;
}

function extractIcon(rawIcon: unknown): string | undefined {
  const icon = record(rawIcon);
  if (!icon) return undefined;
  if (icon.type === "emoji" && typeof icon.emoji === "string" && icon.emoji.trim()) {
    return icon.emoji.trim();
  }
  return undefined;
}

function extractRichText(raw: unknown): NotionRichTextSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: NotionRichTextSegment[] = [];
  for (const entry of raw) {
    const item = record(entry);
    if (!item) continue;
    const text =
      typeof item.plain_text === "string"
        ? item.plain_text
        : typeof record(item.text)?.content === "string"
          ? String(record(item.text)!.content)
          : "";
    if (!text) continue;
    const href = safeNotionExternalUrl(item.href ?? record(record(item.text)?.link)?.url);
    const ann = record(item.annotations);
    out.push({
      text,
      ...(href ? { href } : {}),
      ...(ann?.bold === true ? { bold: true } : {}),
      ...(ann?.italic === true ? { italic: true } : {}),
      ...(ann?.strikethrough === true ? { strikethrough: true } : {}),
      ...(ann?.underline === true ? { underline: true } : {}),
      ...(ann?.code === true ? { code: true } : {}),
    });
  }
  return out;
}

export function extractPageTitle(pageObj: Record<string, unknown>): string {
  const props = record(pageObj.properties);
  if (props) {
    for (const value of Object.values(props)) {
      const prop = record(value);
      if (!prop || prop.type !== "title") continue;
      const text = extractRichText(prop.title)
        .map((seg) => seg.text)
        .join("")
        .trim();
      if (text) return text;
    }
  }
  if (typeof pageObj.title === "string" && pageObj.title.trim()) {
    return pageObj.title.trim();
  }
  const childPage = record(pageObj.child_page);
  if (typeof childPage?.title === "string" && childPage.title.trim()) {
    return childPage.title.trim();
  }
  return "Untitled";
}

export function parseSearchPages(data: unknown): NotionPageSummary[] {
  const body = unwrapResponseData(data);
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(body?.results)
      ? (body.results as unknown[])
      : null;
  if (!rawList) {
    throw new Error("NOTION_SEARCH_NOTION_PAGE returned an unexpected response shape.");
  }
  const pages: NotionPageSummary[] = [];
  for (const entry of rawList) {
    const item = record(entry);
    if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
    if (typeof item.object === "string" && item.object !== "page") continue;
    if (item.archived === true || item.in_trash === true) continue;
    const icon = extractIcon(item.icon);
    const url = safeNotionExternalUrl(item.url);
    const lastEditedTime = typeof item.last_edited_time === "string" ? item.last_edited_time : undefined;
    pages.push({
      id: item.id.trim(),
      title: extractPageTitle(item),
      ...(icon ? { icon } : {}),
      ...(url ? { url } : {}),
      ...(lastEditedTime ? { lastEditedTime } : {}),
    });
  }
  return pages;
}

function parseBlock(raw: unknown): { block: NotionBlock; hasChildren: boolean } | null {
  const item = record(raw);
  if (!item || typeof item.id !== "string" || !item.id.trim()) return null;
  const rawType = typeof item.type === "string" ? item.type : "unsupported";
  const type: NotionBlockType = KNOWN_BLOCK_TYPES.has(rawType as NotionBlockType)
    ? (rawType as NotionBlockType)
    : "unsupported";
  const payload = record(item[rawType]);
  const hasChildren = item.has_children === true && CONTAINER_TYPES.has(type);

  if (type === "divider") {
    return { block: { id: item.id, type, richText: [] }, hasChildren: false };
  }

  if (type === "table_row") {
    const rawCells = Array.isArray(payload?.cells) ? payload.cells : [];
    return {
      block: {
        id: item.id,
        type,
        richText: [],
        cells: rawCells.map((cell) => extractRichText(cell)),
      },
      hasChildren: false,
    };
  }

  if (type === "child_page" || type === "child_database") {
    const title = typeof payload?.title === "string" && payload.title.trim() ? payload.title.trim() : "Untitled";
    return {
      block: {
        id: item.id,
        type,
        richText: [{ text: title }],
      },
      hasChildren: false,
    };
  }

  if (type === "image") {
    const imageUrl = safeNotionExternalUrl(
      record(payload?.file)?.url ?? record(payload?.external)?.url ?? payload?.url,
    );
    const caption = extractRichText(payload?.caption);
    return {
      block: {
        id: item.id,
        type,
        richText: [],
        ...(imageUrl ? { url: imageUrl } : {}),
        ...(caption.length > 0 ? { caption } : {}),
      },
      hasChildren: false,
    };
  }

  if (type === "bookmark") {
    const url = safeNotionExternalUrl(payload?.url);
    const caption = extractRichText(payload?.caption);
    return {
      block: {
        id: item.id,
        type,
        richText: caption.length > 0 ? caption : url ? [{ text: url, href: url }] : [],
        ...(url ? { url } : {}),
        ...(caption.length > 0 ? { caption } : {}),
      },
      hasChildren: false,
    };
  }

  const richText = extractRichText(payload?.rich_text);
  const icon = type === "callout" ? extractIcon(payload?.icon) : undefined;
  const language = type === "code" && typeof payload?.language === "string" ? payload.language : undefined;
  const caption = type === "code" ? extractRichText(payload?.caption) : undefined;
  const checked = type === "to_do" ? payload?.checked === true : undefined;

  return {
    block: {
      id: item.id,
      type,
      richText,
      ...(checked !== undefined ? { checked } : {}),
      ...(language ? { language } : {}),
      ...(icon ? { icon } : {}),
      ...(caption && caption.length > 0 ? { caption } : {}),
    },
    hasChildren,
  };
}

function parseBlocksPage(data: unknown): {
  blocks: Array<{ block: NotionBlock; hasChildren: boolean }>;
  nextCursor?: string;
} {
  const body = unwrapResponseData(data);
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(body?.results)
      ? (body.results as unknown[])
      : Array.isArray(body?.block_childrens)
        ? (body.block_childrens as unknown[])
        : null;
  if (!rawList) {
    throw new Error("NOTION_FETCH_BLOCK_CONTENTS returned an unexpected response shape.");
  }
  const blocks: Array<{ block: NotionBlock; hasChildren: boolean }> = [];
  for (const entry of rawList) {
    const parsed = parseBlock(entry);
    if (parsed) blocks.push(parsed);
  }
  const hasMore = body?.has_more === true;
  const nextCursor =
    hasMore && typeof body?.next_cursor === "string" && body.next_cursor.trim()
      ? body.next_cursor.trim()
      : undefined;
  return { blocks, nextCursor };
}

export function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const data = (error as { data?: unknown }).data;
  if (data && typeof data === "object" && typeof (data as { code?: unknown }).code === "string") {
    return (data as { code: string }).code;
  }
  return undefined;
}

function isTooLargeError(error: unknown): boolean {
  if (errorCodeOf(error) === "response_too_large") return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /too large|shortened|size limit/i.test(msg);
}

export async function searchNotionPages(
  input: { accountId?: string; query?: string } = {},
  client: NotionConnectorClient = defaultClient,
): Promise<NotionPageSummary[]> {
  const query = input.query?.trim();
  const collected: NotionPageSummary[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pageSize = 10;
  let useFilterValue = true;
  const targetPages = 15;

  for (let requests = 0; requests < 6 && collected.length < targetPages; requests++) {
    const args: Record<string, unknown> = {
      page_size: pageSize,
      ...(query ? { query } : {}),
      ...(useFilterValue ? { filter_value: "page" } : {}),
      ...(cursor ? { start_cursor: cursor } : {}),
    };
    let data: unknown;
    try {
      data = await client.call(NOTION_SEARCH_TOOL, args, input.accountId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (
        useFilterValue &&
        /filter_value/i.test(msg) &&
        /unexpected|extra|unknown|invalid|additional|not permitted/i.test(msg)
      ) {
        useFilterValue = false;
        continue;
      }
      if (isTooLargeError(error) && pageSize > 1) {
        pageSize = Math.max(1, Math.floor(pageSize / 2));
        continue;
      }
      if (collected.length > 0 && isTooLargeError(error)) {
        break;
      }
      throw error;
    }

    const batch = parseSearchPages(data);
    for (const item of batch) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        collected.push(item);
      }
    }
    const body = unwrapResponseData(data);
    const hasMore = body?.has_more === true;
    const nextCursor =
      hasMore && typeof body?.next_cursor === "string" && body.next_cursor.trim()
        ? body.next_cursor.trim()
        : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return collected;
}

async function fetchPageMetadata(
  pageId: string,
  accountId: string | undefined,
  client: NotionConnectorClient,
): Promise<NotionPageSummary> {
  try {
    const data = await client.call(NOTION_FETCH_ROW_TOOL, { page_id: pageId }, accountId);
    const body = unwrapResponseData(data);
    if (body) {
      const icon = extractIcon(body.icon);
      const url = safeNotionExternalUrl(body.url);
      const lastEditedTime = typeof body.last_edited_time === "string" ? body.last_edited_time : undefined;
      return {
        id: typeof body.id === "string" && body.id.trim() ? body.id.trim() : pageId,
        title: extractPageTitle(body),
        ...(icon ? { icon } : {}),
        ...(url ? { url } : {}),
        ...(lastEditedTime ? { lastEditedTime } : {}),
      };
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/tool .* not found|unknown tool|invalid tool/i.test(msg)) {
      const data = await client.call(NOTION_RETRIEVE_PAGE_TOOL, { page_id: pageId }, accountId);
      const body = unwrapResponseData(data);
      if (body) {
        const icon = extractIcon(body.icon);
        const url = safeNotionExternalUrl(body.url);
        const lastEditedTime = typeof body.last_edited_time === "string" ? body.last_edited_time : undefined;
        return {
          id: typeof body.id === "string" && body.id.trim() ? body.id.trim() : pageId,
          title: extractPageTitle(body),
          ...(icon ? { icon } : {}),
          ...(url ? { url } : {}),
          ...(lastEditedTime ? { lastEditedTime } : {}),
        };
      }
    }
    throw error;
  }
  return { id: pageId, title: "Untitled" };
}

async function fetchBlockChildren(
  blockId: string,
  accountId: string | undefined,
  state: { count: number; truncated: boolean },
  depth: number,
  client: NotionConnectorClient,
): Promise<NotionBlock[]> {
  const direct: Array<{ block: NotionBlock; hasChildren: boolean }> = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pageSize = 100;

  for (let page = 0; page < MAX_PAGES_PER_BLOCK;) {
    if (state.count >= MAX_BLOCKS) {
      state.truncated = true;
      break;
    }
    let data: unknown;
    try {
      data = await client.call(
        NOTION_FETCH_BLOCKS_TOOL,
        {
          block_id: blockId,
          page_size: pageSize,
          ...(cursor ? { start_cursor: cursor } : {}),
        },
        accountId,
      );
    } catch (error) {
      if (isTooLargeError(error) && pageSize > 5) {
        pageSize = Math.max(5, Math.floor(pageSize / 2));
        continue;
      }
      throw error;
    }

    const parsed = parseBlocksPage(data);
    const remaining = MAX_BLOCKS - state.count;
    if (parsed.blocks.length > remaining) {
      direct.push(...parsed.blocks.slice(0, remaining));
      state.count += remaining;
      state.truncated = true;
      break;
    }
    direct.push(...parsed.blocks);
    state.count += parsed.blocks.length;
    page++;

    if (!parsed.nextCursor) break;
    if (seenCursors.has(parsed.nextCursor)) break;
    seenCursors.add(parsed.nextCursor);
    cursor = parsed.nextCursor;
  }

  if (depth < MAX_DEPTH && state.count < MAX_BLOCKS) {
    const containers = direct.filter((entry) => entry.hasChildren);
    let index = 0;
    const worker = async () => {
      while (index < containers.length && state.count < MAX_BLOCKS) {
        const item = containers[index++]!;
        const children = await fetchBlockChildren(
          item.block.id,
          accountId,
          state,
          depth + 1,
          client,
        );
        if (children.length > 0) {
          item.block.children = children;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CHILD_CONCURRENCY, containers.length) }, worker));
  } else if (direct.some((entry) => entry.hasChildren)) {
    state.truncated = true;
  }

  return direct.map((entry) => entry.block);
}

export async function readNotionPage(
  input: { accountId?: string; pageId: string },
  client: NotionConnectorClient = defaultClient,
): Promise<NotionPageContent> {
  const state = { count: 0, truncated: false };
  const [meta, blocks] = await Promise.all([
    fetchPageMetadata(input.pageId, input.accountId, client),
    fetchBlockChildren(input.pageId, input.accountId, state, 0, client),
  ]);
  return {
    ...meta,
    blocks,
    ...(state.truncated ? { truncated: true } : {}),
  };
}

export async function loadPinnedSelection(): Promise<PinnedNotionSelection | null> {
  const raw = await getPluginState(SELECTION_STATE_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as { pageId?: unknown; accountId?: unknown };
  if (typeof entry.pageId !== "string" || !entry.pageId.trim()) return null;
  return {
    pageId: entry.pageId.trim(),
    ...(typeof entry.accountId === "string" && entry.accountId.trim()
      ? { accountId: entry.accountId.trim() }
      : {}),
  };
}

export async function savePinnedSelection(selection: PinnedNotionSelection | null): Promise<void> {
  if (!selection) {
    await setPluginState(SELECTION_STATE_KEY, undefined);
    return;
  }
  await setPluginState(SELECTION_STATE_KEY, {
    pageId: selection.pageId,
    ...(selection.accountId ? { accountId: selection.accountId } : {}),
  });
}

export async function listNotionAccounts(): Promise<UiPluginConnectorAccountsResult> {
  return defaultClient.accounts();
}
